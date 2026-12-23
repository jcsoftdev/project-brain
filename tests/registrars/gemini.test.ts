import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { GeminiRegistrar } from "../../src/registrars/gemini.js";
import { repairAllConfigs } from "../../src/registrars/repair.js";

describe("GeminiRegistrar", () => {
  let registrar: GeminiRegistrar;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "gemini-reg-"));
    registrar = new GeminiRegistrar(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("has name 'Gemini CLI'", () => {
    expect(registrar.name).toBe("Gemini CLI");
  });

  it("isInstalled returns boolean based on Bun.which", async () => {
    const result = await registrar.isInstalled();
    expect(typeof result).toBe("boolean");
  });

  it("register creates settings.json with mcpServers entry", async () => {
    await registrar.register("/usr/local/bin/project-brain");

    const configPath = join(tempDir, "settings.json");
    const config = JSON.parse(await Bun.file(configPath).text());

    expect(config.mcpServers).toBeDefined();
    expect(config.mcpServers["project-brain"]).toBeDefined();
    // An installed project-brain is a compiled binary — spawn it directly.
    expect(config.mcpServers["project-brain"].command).toBe(
      "/usr/local/bin/project-brain"
    );
    expect(config.mcpServers["project-brain"].args).toEqual([]);
  });

  it("registers without the transport key Gemini's strict schema rejects", async () => {
    const configPath = join(tempDir, "settings.json");
    await Bun.write(
      configPath,
      JSON.stringify({ mcpServers: { "project-brain": { command: "/old", args: [], transport: "stdio", env: { A: "1" } } } })
    );

    await registrar.register("/usr/local/bin/project-brain");

    const config = JSON.parse(await Bun.file(configPath).text());
    expect(config.mcpServers["project-brain"]).toEqual({
      command: "/usr/local/bin/project-brain",
      args: [],
      env: { A: "1" },
    });
  });

  it("an entry written with transport loses it on the repair pass, and nothing else changes", async () => {
    const configPath = join(tempDir, "settings.json");
    const other = { command: "foo", transport: "stdio" };
    const entry = { command: "/usr/local/bin/project-brain", args: [], env: { A: "1" } };
    await Bun.write(
      configPath,
      JSON.stringify({ theme: "dark", mcpServers: { other, "project-brain": { ...entry, transport: "stdio" } } })
    );
    await chmod(configPath, 0o600);

    expect(await repairAllConfigs([registrar])).toEqual(["Gemini CLI"]);
    expect(JSON.parse(await Bun.file(configPath).text())).toEqual({
      theme: "dark",
      mcpServers: { other, "project-brain": entry },
    });
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);

    const repaired = await Bun.file(configPath).text();
    expect(await repairAllConfigs([registrar])).toEqual([]);
    expect(await Bun.file(configPath).text()).toBe(repaired);
  });

  it("register preserves existing JSON keys", async () => {
    const configPath = join(tempDir, "settings.json");
    await Bun.write(
      configPath,
      JSON.stringify({
        mcpServers: { existing: { command: "foo" } },
        otherSetting: true,
      })
    );

    await registrar.register("/usr/local/bin/project-brain");

    const config = JSON.parse(await Bun.file(configPath).text());
    expect(config.otherSetting).toBe(true);
    expect(config.mcpServers.existing).toBeDefined();
    expect(config.mcpServers["project-brain"]).toBeDefined();
  });

  it("writeRules writes to GEMINI.md using section markers", async () => {
    await registrar.writeRules("Use project-brain for context.");

    const rulesPath = join(tempDir, "GEMINI.md");
    const content = await Bun.file(rulesPath).text();

    expect(content).toContain("<!-- project-brain:start -->");
    expect(content).toContain("Use project-brain for context.");
    expect(content).toContain("<!-- project-brain:end -->");
  });
});
