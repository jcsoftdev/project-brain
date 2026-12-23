import { describe, it, expect } from "bun:test";
import { handleSyncProject } from "../../src/tools/sync-project.js";

describe("sync_project", () => {
  it("errors without projectRoot", async () => {
    const r = await handleSyncProject({ project: "p" }, {} as any, undefined);
    expect(r.isError).toBe(true);
    expect((r.structuredContent as any).code).toBe("PROJECT_ROOT_UNAVAILABLE");
  });

  it("refuses another project instead of writing this repo's files into its index", async () => {
    let ran = false;
    const deps = { projectRoot: "/tmp/x", projectId: "my-app", declaredProjectId: "my-app", store: {}, embeddings: {}, graph: {} } as any;
    let syncedAs = "";
    const run = (async (opts: any) => { ran = true; syncedAs = opts.projectId; return {}; }) as any;

    const refused = await handleSyncProject({ project: "other" }, deps, undefined, run);
    expect((refused.structuredContent as any).code).toBe("PROJECT_MISMATCH");
    expect(ran).toBe(false);

    expect((await handleSyncProject({ project: "my_app" }, deps, undefined, run)).isError).toBeUndefined();
    expect(syncedAs).toBe("my-app");

    ran = false;
    const undeclared = await handleSyncProject({ project: "my-app" }, { ...deps, declaredProjectId: undefined }, undefined, run);
    expect((undeclared.structuredContent as any).code).toBe("PROJECT_NOT_INITIALIZED");
    expect(ran).toBe(false);
  });

  it("runs an injected runSync and forwards progress when a token exists", async () => {
    const notifications: any[] = [];
    const extra = {
      _meta: { progressToken: "tok-1" },
      sendNotification: async (n: any) => { notifications.push(n); },
    } as any;
    const fakeRunSync = async (opts: any) => {
      opts.onProgress?.({ phase: "embedding", current: 3, total: 10 });
      return { ingested: 2, skipped: 1, deleted: 0, scanned: 3, embedFailed: 0 };
    };
    const deps = { projectRoot: "/tmp/x", store: {}, embeddings: {}, graph: {}, embeddingsFor: async () => ({}) } as any;
    const r = await handleSyncProject({ project: "p" }, deps, extra, fakeRunSync as any);
    expect((r.structuredContent as any).ingested).toBe(2);
    expect(notifications.length).toBe(1);
    expect(notifications[0].method).toBe("notifications/progress");
    expect(notifications[0].params).toMatchObject({ progressToken: "tok-1", progress: 3, total: 10 });
  });

  it("sends no notifications without a progressToken", async () => {
    const notifications: any[] = [];
    const extra = { sendNotification: async (n: any) => { notifications.push(n); } } as any;
    const fakeRunSync = async (opts: any) => { opts.onProgress?.({ phase: "reading", current: 1, total: 2 }); return { ingested: 0, skipped: 2, deleted: 0, scanned: 2, embedFailed: 0 }; };
    const deps = { projectRoot: "/tmp/x", store: {}, embeddings: {}, graph: {}, embeddingsFor: async () => ({}) } as any;
    await handleSyncProject({ project: "p" }, deps, extra, fakeRunSync as any);
    expect(notifications.length).toBe(0);
  });

  it("passes deps.graph (identity) and changedFiles: [] into runSync (memory-safety passthrough)", async () => {
    let receivedOpts: any = null;
    const extra = { sendNotification: async () => {} } as any;
    const fakeRunSync = async (opts: any) => {
      receivedOpts = opts;
      return { ingested: 0, skipped: 0, deleted: 0, scanned: 0, embedFailed: 0 };
    };
    const deps = { projectRoot: "/tmp/x", store: {}, embeddings: {}, graph: {}, embeddingsFor: async () => ({}) } as any;
    await handleSyncProject({ project: "p" }, deps, extra, fakeRunSync as any);
    expect(receivedOpts.graph).toBe(deps.graph);
    expect(receivedOpts.changedFiles).toEqual([]);
  });

  it("does not crash when sendNotification rejects (client disconnect mid-sync)", async () => {
    const extra = {
      _meta: { progressToken: "tok-1" },
      sendNotification: async () => { throw new Error("client disconnected"); },
    } as any;
    const fakeRunSync = async (opts: any) => {
      opts.onProgress?.({ phase: "embedding", current: 3, total: 10 });
      return { ingested: 2, skipped: 1, deleted: 0, scanned: 3, embedFailed: 0 };
    };
    const deps = { projectRoot: "/tmp/x", store: {}, embeddings: {}, graph: {}, embeddingsFor: async () => ({}) } as any;
    const r = await handleSyncProject({ project: "p" }, deps, extra, fakeRunSync as any);
    expect((r.structuredContent as any).ingested).toBe(2);
  });
});
