#!/usr/bin/env bun
import { wantsSupervisor } from "./server/supervisor-gate.js";

const [command, ...args] = process.argv.slice(2);

// Stdio `serve` runs as a thin supervisor around a worker (`serve --worker`) so a running session can
// move to a newer binary after `project-brain update` without `/mcp reconnect`. Decided before the
// preamble below and before anything heavy loads: the supervisor stays small, the worker does the work.
// On by default; BRAIN_MCP_HOT_SWAP=0 runs `serve` in-process. It is affordable because the release
// build compiles with `--splitting`: without it every process parsed the whole app bundle at start,
// and the supervisor alone cost 39 MB of physical memory per session; split, it loads only its chunk.
if (wantsSupervisor(command, args, process.env)) {
  const { runSupervisor, resolveLauncher } = await import("./server/supervisor.js");
  const { VERSION, DATA_DIR } = await import("./constants.js");
  const { join } = await import("node:path");
  const { recordSwap, recordSwapFailure, clearSwapFailure } = await import("./hooks/session-versions.js");
  const cwd = process.cwd();
  process.on("exit", () => clearSwapFailure(DATA_DIR, process.pid));
  const code = await runSupervisor({
    launcher: resolveLauncher(),
    args: ["serve", ...args],
    version: VERSION,
    orphanCheckMs: Number(process.env.BRAIN_ORPHAN_CHECK_MS) || undefined,
    drainDir: join(DATA_DIR, "draining"),
    // Left for the next prompt's notice, which can then say the server is already on the new version.
    onSwapped: async (swap) => {
      clearSwapFailure(DATA_DIR, process.pid);
      await recordSwap(DATA_DIR, { cwd, ...swap, at: Date.now() });
    },
    // Left for the worker's check_health, which then names the failure instead of a pending swap.
    onSwapFailed: async (failure) => {
      await recordSwapFailure(DATA_DIR, process.pid, { ...failure, at: Date.now() });
    },
  });
  process.exit(code);
}

// Update notifier: instant (reads a cached result only, no network) and
// fail-silent. Skipped for hidden/internal commands so the detached background
// refresh never re-triggers itself. Opt out with BRAIN_NO_UPDATE_CHECK=1.
// `--version` is on this list because scripts/install.sh runs it to smoke-test a
// freshly downloaded binary, and the Homebrew formula asserts on its output. It
// has to be a bare, side-effect-free print: no network, no skill writes.
const SKIPS_PREAMBLE = [
  "__update-check",
  "__parse-selftest",
  "__extract-selftest",
  "__store-selftest",
  "--version",
  "-v",
  // Promises to send nothing and write nothing: no update check, skill refresh or config repair.
  "stats",
];

// `setup`, `init` and `update` change real state and ignore flags they do not know, so `setup --help`
// used to apply the saved selection. Asking for help must be side-effect free: it skips the preamble
// below (which refreshes skills and repairs configs) and prints usage before any command runs.
const WANTS_HELP =
  ["setup", "init", "update"].includes(command as string) && (args.includes("--help") || args.includes("-h"));

if (!SKIPS_PREAMBLE.includes(command as string) && !WANTS_HELP) {
  // A checkout run from source (a worktree, a feature branch) must not write its
  // unreleased skills or configs into the owner's global state. See env/install-origin.ts.
  const { mayWriteGlobalState } = await import("./env/install-origin.js");

  try {
    const { notifyIfUpdateAvailable } = await import("./notifier.js");
    notifyIfUpdateAvailable();
  } catch {
    /* fail-silent — never let the notifier break a command */
  }

  // Bring already-installed skills up to this build's content.
  //
  // Deliberately NOT chained onto `update`: someone who upgrades with
  // `brew upgrade`, or by dropping in a binary, never runs `update` at all.
  // Comparing what is on disk against what is in this binary is the only check
  // that works for every install channel. Only refreshes directories setup
  // already created, and only while it can prove they are ours — it never
  // installs. Opt out with BRAIN_NO_SKILL_REFRESH=1; from source, opt in with
  // BRAIN_FORCE_SKILL_REFRESH=1.
  if (mayWriteGlobalState("skill-refresh")) {
    try {
      const { refreshStaleSkills, knownSkillRoots } = await import("./rules/skills.js");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const selectionPath = join(homedir(), ".project-brain", "setup-selection.json");
      const { refreshed, added, retired } = await refreshStaleSkills(knownSkillRoots(), selectionPath);
      if (refreshed.length > 0) {
        console.error(`  project-brain: refreshed ${refreshed.length} skill(s) to match this version`);
      }
      // Reported separately from a refresh: a skill appearing for the first
      // time is news, and the host may need a reload before it is usable.
      if (added.length > 0) {
        console.error(`  project-brain: installed ${added.length} new skill(s) — reload your agent to pick them up`);
      }
      if (retired.length > 0) {
        console.error(`  project-brain: removed ${retired.length} skill(s) now shipped under a new name — reload your agent`);
      }
    } catch {
      /* fail-silent — a skills directory must never break a command */
    }
  }

  if (mayWriteGlobalState("mod-refresh")) {
    try {
      const { refreshInstalledMods } = await import("./setup/claude-tui.js");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const { readFile } = await import("node:fs/promises");
      const settingsPath = process.env.BRAIN_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
      const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
      const { VERSION } = await import("./constants.js");
      const refreshed = await refreshInstalledMods(settings, join(homedir(), ".project-brain"), VERSION);
      if (refreshed.length > 0) {
        console.error(`  project-brain: refreshed ${refreshed.join(", ")} — restart Claude Code to load them`);
      }
    } catch {}
  }

  // Repair host configs still launching the compiled binary through `bun`
  // (written by setup before 0.20.1 — see registrars/repair.ts).
  //
  // This CANNOT live in the MCP server's startup: such a config never launches
  // the server at all, so nothing inside it would ever run. A plain CLI
  // invocation is the only code path that executes in the broken state,
  // because it runs the binary directly and never reads the MCP config.
  //
  // stderr, like the blocks above: `serve` reaches here too, and stdout is the
  // JSON-RPC channel. Opt out with BRAIN_NO_CONFIG_REPAIR=1; from source, opt in
  // with BRAIN_FORCE_SKILL_REFRESH=1.
  if (mayWriteGlobalState("config-repair")) {
    try {
      const { repairAllConfigs } = await import("./registrars/repair.js");
      const repaired = await repairAllConfigs();
      if (repaired.length > 0) {
        console.error(
          `  project-brain: fixed the MCP server entry for ${repaired.join(", ")} — restart to reconnect`
        );
      }
    } catch {
      /* fail-silent — a host config must never break a command */
    }

    try {
      const { refreshHookCommands } = await import("./hooks/refresh-hooks.js");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const userSettings = [process.env.BRAIN_CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json")];
      if (process.env.CLAUDE_CONFIG_DIR) userSettings.push(join(process.env.CLAUDE_CONFIG_DIR, "settings.json"));
      const refreshed = await refreshHookCommands({
        userSettings,
        projectDir: process.cwd(),
      });
      if (refreshed.length > 0) {
        console.error(`  project-brain: updated the hook commands in ${refreshed.join(", ")}`);
      }
    } catch {}
  }
}

function printHelp() {
  console.log(`project-brain — MCP server for codebase knowledge

Usage: project-brain [command]
Env: BRAIN_EMBED_BATCH_SIZE, BRAIN_EMBED_CONCURRENCY, BRAIN_OLLAMA_HOSTS, BRAIN_EMBED_MODEL,
     BRAIN_EMBED_DIM (Matryoshka truncation, e.g. 512 — MRL models only),
     BRAIN_SYNC_WINDOW_FILES (see README "Tuning")

Commands:
  serve              Start MCP server over stdio (default)
  serve --http       Start MCP server over HTTP with bearer auth
  setup              One-time global setup (detect env, register in AI tools)
                       --new [--yes | --with=<ids> --without=<ids>]  offer only the units shipped since your
                         last setup that you have neither enabled nor declined; --yes enables only the
                         unconditionally on-by-default ones; --with/--without answer just the units named
                       --model-routing / --no-model-routing  force the model-routing prompt answer
                       --no-worktree-hook  skip the worktree identity + cleanup hooks
                       --worktree-hook-strict  also block a spawn that never decided about isolation
                       --record-connection-live  brain-record drives YOUR logged-in Chrome via
                         chrome://inspect (full browser control — see brain-record/SKILL.md).
                         Default is a fresh, logged-out profile.
                       --record-cdp-port <n>  CDP port brain-record connects to (default: 9222)
                       --concept-provider <anthropic|ollama|claude-code>  backend for the post-commit
                         module docs (default anthropic; ollama keeps the diffs on this machine)
  browser login      Sign in once on the shared headless browser's dedicated Chrome profile
  init               Initialize project (detect stack, index, install hook)
  sync               Incremental sync (re-index changed files)
  conceptualize      Update conceptual module docs from the latest commit
  reindex            Full re-index (drop + rebuild)
  prune              Reclaim storage from projects whose roots are gone [--dry-run]
  sessions           List running Claude Code sessions (memory, idle time, children) [--json]
                       --prune [--idle <dur>]  close idle ones (default 24h); dry run unless --yes
                       --force-children / --include-unknown  lift the live-child / unknown-activity guards
  status             Everything pending across registered projects, read-only: unpushed commits,
                       uncommitted changes, merged worktrees safe to remove, setup units not enabled,
                       and the installed version against npm latest/next. Prints the fixing command.
                       [--json] [--project <id>]
  worktree           Show this worktree's brain + port identity, create/finish worktrees, or reclaim dead ones
                       status [--json]   identity for project-brain and mcp-port-registry
                       prune [--dry-run] drop indexes of worktrees git no longer lists
                       create <name> [--base <ref>] [--branch <name>] [--skip-index]
                                         new worktree in .claude/worktrees/<name> with its own brain
                       finish [<name|path>] [--yes] [--json]
                                         remove a merged, clean, idle worktree and its branch (dry run without --yes)
                       sweep [--yes] [--branches] [--include-outside] [--json]
                                         finish every worktree under .claude/worktrees; those outside it
                                         are removed only with --include-outside
  context slim       Measure ~/.claude/CLAUDE.md per section (estimated tokens), no changes
                       --apply <section-id>...  move your own sections into on-demand skills
                         (backup first; --description <text> sets the skill description)
                       --revert  restore the latest backup and remove the skills it created
  mcp prune          List MCP servers a project never used (default: this project), no changes
                         (opt-in Jev assist, PROJECT_BRAIN_MCP_PRUNE_JEV=1 or setup: thin-history registered
                          projects send server + tool names, stack and unscoped dependency names to TypeSafe)
                       --all     every project in ~/.claude.json
                       --apply   disable them for that project only (backup first); may ask Jev
                         (with the opt-in, init and session-end maintain also prune, between sessions)
                       --revert  re-enable exactly what --apply disabled
  tool-catalog refresh  Rebuild the MCP tool catalog behind the "Suggested tool" hints
  skill-usage        Count skill invocations in the last 30 days of Claude Code transcripts, no changes
                       --write   save ~/.project-brain/skill-usage.json for the compact skill listing
                       --if-stale  with --write, skip when the file is under a day old
  stats              What project-brain injected, what the Jev gate dropped, MCP cost and pruned servers,
                       per session, estimated tokens (local transcripts only, no changes)
                       [--days N] (default 7) [--all] [--json]
  arch init          Write .project-brain/architecture.json (hexagonal preset) [--force]
  compact            Reclaim storage from old versions + deleted rows now [--project <id>] [--force]
                       refuses while another process has the index open; --force overrides
  maintain           Automatic housekeeping: drop dead worktree indexes, then compact big idle indexes
                       [--quiet] [--background] (run by the default-on SessionEnd hook; see README)
  bench <file.jsonl> Measure retrieval quality (recall@k, MRR) for this index
                       [--project <id>] [--pipeline full|hybrid] (default: hybrid)
  bench mine         Mine ground truth from git history into a queries.jsonl
                       [--out path] (default: .project-brain/bench/queries.jsonl) [--limit N]
                       [--min-survival N] (default: 0.5 — drops gold files whose
                         added lines mostly didn't survive to HEAD, per git blame)
  health             Check system health and staleness
  search "<query>"   Search indexed context (used by hooks); prints compact results
  build-turn --pid <shell pid> [--cores <n>] [--until-exit]
                     Wait for free build cores on this machine (default: all of them), then hold them
                       until cargo finishes compiling or that shell exits (--until-exit: only then)
                       (prefixed to heavy builds by the opt-in hooks:build-turn unit)
  suggest --stdin    Skill/tool suggestion hook (UserPromptSubmit, global; works in any directory)
                       --agent   read a delegation (prompt, description, cwd) and print the skills it needs
                       --context read a prompt and hook-injected context pieces and print which the task needs
  update             Update project-brain to the latest published version, then re-apply your
                       saved setup selection with the new binary (no prompts)
                       --apply-only  skip the install (after brew/npm upgraded it for you)
  profile sync       Keep Claude Code config profiles (CLAUDE_CONFIG_DIR) in step with ~/.claude:
                       settings, MCP servers, shared files and plugins [<dir> | --all] [--quiet]
                       (run by the default-on SessionStart hook; see profile sync --help)

Knowledge bundles (Open Knowledge Format v0.2 — the *why*, not the *what*):
  okf validate [dir]       Check bundle conformance (SPEC §11). Offline.
  okf sync [dir]           Index the bundle's concepts so search_context returns them
  okf audit [dir]          Cross-check the bundle against the code graph:
                             broken anchors, knowledge older than the code it
                             explains, important code nothing documents, and
                             concepts whose code calls across them but whose
                             prose does not
    --symbol <name>        Name the concepts to re-read after <name> changes
    --judge                Ask a model whether each "code-changed" stale finding
                             still holds. Opt-in — costs money or a TypeSafe token.
    --judge-model <m>      jev|claude (default claude) — which model judges
    --judge-compare        Run BOTH judges and print an agreement table plus
                             disagreements, for hand labelling
                             dir defaults to ./okf
  okf candidates [dir]     Mine "fix:" commits and rank them for a possible
                             OKF concept, using Jev when a TypeSafe token is
                             configured (heuristic ranking otherwise)
    --since <rev|date>     Only commits after this rev or date
    --limit <n>            How many ranked candidates to print (default 20)
    --json                 With audit|candidates: print one JSON object

TypeSafe / Jev (opt-in — reranker + "okf audit --judge-model jev"):
  Set TYPESAFE_API_KEY, or run 'project-brain setup' to write the token to
  ~/.project-brain/reranker.json. Used by search reranking and by
  "okf candidates"/"okf audit --judge-model jev" when a token resolves;
  falls back to a heuristic (no network call) when it doesn't.
  Run 'project-brain health' to see whether it is on and where the token
  came from — never the token value itself.

Structural (offline — no Ollama probe, reads the local graph.db directly):
  find <name>              Exact symbol lookup by name
  callers <name>           Every symbol that calls <name>
  callees <name>           Every symbol <name> calls
  impact <name>            Blast radius (transitive callers), [--max-depth N] (default 6, max 20)
  trace <from> <to>        Shortest call path from <from> to <to>, [--max-depth N] (default 8, max 20)
  map                      Token-budgeted repo overview, [--budget N] [--focus a,b,c]
  code "<query>"           Keyword/BM25 code search (no embeddings needed), [--limit N] (default 10, max 50)

Options for serve (stdio):
  BRAIN_MCP_HOT_SWAP=0  Run the server in-process. By default a small supervisor
                        moves the session to a newer binary after an update,
                        without /mcp reconnect.

Options for serve --http:
  --port <n>         HTTP listen port (default: 3000; env: BRAIN_HTTP_PORT)
  BRAIN_HTTP_TOKEN   Required env var — bearer secret for HTTP auth

Options:
  --help, -h     Show this help message
  --version, -v  Print the installed version
`);
}

if (WANTS_HELP) {
  printHelp();
  process.exit(0);
}

switch (command) {
  case undefined:
  case "serve": {
    {
      // So `project-brain status` can say which version each live server runs.
      const { recordServer, forgetServer } = await import("./hooks/session-versions.js");
      const { DATA_DIR, VERSION } = await import("./constants.js");
      void recordServer(DATA_DIR, { pid: process.pid, version: VERSION, cwd: process.cwd(), startedAt: Date.now() }).catch(() => {});
      process.on("exit", () => forgetServer(DATA_DIR, process.pid));
    }
    if (args.includes("--http")) {
      // HTTP transport with bearer-token authentication
      const { parsePort } = await import("./cli-args.js");
      const port = parsePort(args);
      const token = process.env.BRAIN_HTTP_TOKEN ?? "";
      if (!token.trim()) {
        console.error("serve --http requires BRAIN_HTTP_TOKEN to be set");
        process.exit(1);
      }
      const { createHttpServer } = await import("./server-http.js");
      const dbPath = process.env.BRAIN_DATA_DIR || undefined;
      const embedModel = process.env.BRAIN_EMBED_MODEL || undefined;
      const handle = await createHttpServer({ port, token, dbPath, embedModel });
      console.log(`project-brain HTTP server listening on port ${handle.port}`);
      process.on("SIGINT", () => handle.close().then(() => process.exit(0)));
      process.on("SIGTERM", () => handle.close().then(() => process.exit(0)));
      // Keep the process alive — Bun.serve() keeps the event loop open
    } else {
      // Default stdio transport
      const { StdioServerTransport } = await import(
        "@modelcontextprotocol/sdk/server/stdio.js"
      );
      const { createServer } = await import("./server.js");
      const { startWatchElection, createShutdownHandler } = await import(
        "./serve.js"
      );
      const { ORPHAN_CHECK_MS, DATA_DIR } = await import("./constants.js");
      const dbPath = process.env.BRAIN_DATA_DIR || undefined;
      const embedModel = process.env.BRAIN_EMBED_MODEL || undefined;
      const cwd = process.cwd();
      const { server, graph, foreignGraphs } = await createServer({ dbPath, embedModel, projectRoot: cwd });

      // Watch this project — but only if no other server already is. Several
      // MCP hosts open in one repo is ordinary, and each used to run its own
      // watcher over the same root, turning one save into N identical syncs.
      // Losing the election costs nothing: serving never depended on the
      // watcher, and the retry picks the root up if the winner dies.
      const watcher = await startWatchElection(cwd);

      // Graceful shutdown — closes the shared graph connection AND every
      // foreign project graph the structural tools opened along the way.
      const teardown = createShutdownHandler(watcher, undefined, [graph, foreignGraphs]);
      // Under the hot-swap supervisor: the watcher's stop() drains an in-flight sync, which can take
      // minutes, so the supervisor is told (a marker file) to wait for it rather than kill it. The
      // new worker cannot index meanwhile: watch.lock stays ours until that drain has finished.
      const { DRAIN_DIR_ENV, markDraining, clearDraining } = await import("./server/supervisor-drain.js");
      const drainDir = args.includes("--worker") ? process.env[DRAIN_DIR_ENV] : undefined;
      if (drainDir) process.on("exit", () => clearDraining(drainDir, process.pid));
      const shutdown = () => {
        if (drainDir && watcher.watching) markDraining(drainDir, process.pid);
        return teardown();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);

      // A stdio server's lifetime is its client's, and signals alone do not
      // enforce that. A host that crashes or is force-quit sends nothing, the
      // watcher keeps the event loop alive, and the server runs forever.
      // Measured before this existed: 19 live servers on one machine, 6 of them
      // orphaned to init, the oldest up 3 days, each holding ~3 GB and serving
      // nobody. Across several projects and tools that is the whole machine.
      //
      // Watching the PARENT rather than stdin, for two reasons found by testing:
      // the SDK's stdio transport subscribes only to `data` and `error` and
      // never observes EOF, and adding our own stdin listener broke the
      // handshake outright — the server answered nothing, reproduced 3/3 against
      // a real `initialize` while the unmodified build answered 3/3. The
      // transport counts stdin listeners to decide whether to pause the stream,
      // so it is not a stream to share.
      //
      // process.ppid is cached in Bun and never changes on adoption, so polling
      // it is useless; asking whether the ORIGINAL parent still exists is the
      // check that works. Signal 0 performs the permission and existence test
      // without delivering anything.
      //
      // The pid to watch is the CLIENT's, which is not always our parent. The
      // npm install path puts `bin/project-brain` in between: it runs this
      // binary through execFileSync and blocks, so our parent is that shim. If
      // the AI tool dies while the shim sits blocked, a parent check sees a live
      // parent and we leak anyway. The shim hands its own parent down as
      // BRAIN_CLIENT_PID precisely so we watch the tool instead. Fixing this end
      // fixes the pair — once we exit, execFileSync returns and the shim exits.
      const parentPid = Number(process.env.BRAIN_CLIENT_PID) || process.ppid;
      const orphanCheck = setInterval(() => {
        try {
          process.kill(parentPid, 0);
        } catch {
          shutdown();
        }
      }, ORPHAN_CHECK_MS);
      // Never hold the loop open on this timer's account — it exists to end the
      // process, not to keep it running.
      orphanCheck.unref?.();

      const transport = new StdioServerTransport();
      // A worker run by the supervisor also ends when the supervisor's pipe closes; the orphan
      // check above covers the supervisor being killed outright (it watches the supervisor's pid).
      if (args.includes("--worker")) process.stdin.once("end", () => void shutdown());
      await server.connect(transport);
    }
    break;
  }
  case "setup": {
    const { execute } = await import("./commands/setup.js");
    await execute(args);
    break;
  }
  case "init": {
    const { execute } = await import("./commands/init.js");
    await execute(args);
    break;
  }
  // Hook entry points. Not for humans — these are the commands `setup` writes
  // into Claude Code's settings.json.
  case "routing-rules": {
    const { execute } = await import("./hooks/routing-rules.js");
    await execute();
    // An unread stdin must not keep a hook that has already printed its answer alive.
    process.exit(0);
  }
  case "routing-guard": {
    const { execute } = await import("./hooks/routing-guard.js");
    await execute();
    break;
  }
  case "report-contract": {
    const { execute } = await import("./hooks/report-contract.js");
    await execute();
    break;
  }
  case "worktree-hook": {
    const { execute } = await import("./hooks/worktree-hook.js");
    await execute(args);
    break;
  }
  case "worktree-guard": {
    const { execute } = await import("./hooks/worktree-guard.js");
    await execute();
    break;
  }
  case "jev-env": {
    const { execute } = await import("./hooks/jev-env.js");
    await execute();
    break;
  }
  case "arch-guard": {
    const { execute } = await import("./hooks/arch-guard.js");
    await execute();
    break;
  }
  case "style-guard": {
    const { execute } = await import("./hooks/style-guard.js");
    await execute();
    break;
  }
  case "skill-gate": {
    const { execute } = await import("./hooks/skill-gate.js");
    await execute();
    break;
  }
  case "browser": {
    const { execute } = await import("./commands/browser.js");
    await execute(args);
    break;
  }
  case "browser-route": {
    const { execute } = await import("./hooks/browser-route.js");
    await execute();
    break;
  }
  case "commit-check": {
    const { execute } = await import("./hooks/commit-check.js");
    await execute();
    break;
  }
  case "build-turn-hook": {
    const { execute } = await import("./hooks/build-turn.js");
    await execute();
    break;
  }
  case "scoped-tests": {
    const { execute } = await import("./hooks/scoped-tests.js");
    await execute();
    break;
  }
  case "build-turn": {
    const { execute } = await import("./commands/build-turn.js");
    await execute(args);
    break;
  }
  case "arch": {
    const { execute } = await import("./commands/arch.js");
    await execute(args);
    break;
  }
  case "session-title": {
    const { execute } = await import("./hooks/session-title.js");
    await execute(args);
    break;
  }
  case "sync": {
    const { execute } = await import("./commands/sync.js");
    await execute(args);
    break;
  }
  case "watch-sync": {
    const { execute } = await import("./commands/watch-sync.js");
    await execute(args);
    break;
  }
  case "conceptualize": {
    const { execute } = await import("./commands/conceptualize.js");
    await execute(args);
    break;
  }
  case "bench": {
    if (args[0] === "mine") {
      const { execute } = await import("./commands/bench-mine.js");
      await execute(args.slice(1));
      break;
    }

    const { benchCommand } = await import("./commands/bench.js");
    const { resolveProjectId, findProjectRoot } = await import("./commands/resolve-project.js");
    const queriesPath = args.find((a) => !a.startsWith("-"));
    if (!queriesPath) {
      console.error("usage: project-brain bench <queries.jsonl> [--project <id>] [--pipeline full|hybrid]");
      process.exit(1);
    }
    const flagIdx = args.indexOf("--project");
    const root = findProjectRoot();
    const project =
      flagIdx >= 0 ? args[flagIdx + 1]! : root ? await resolveProjectId(root) : null;
    if (!project) {
      console.error("bench: not inside an indexed project — pass --project <id>");
      process.exit(1);
    }
    const pipelineIdx = args.indexOf("--pipeline");
    const pipeline = pipelineIdx >= 0 ? args[pipelineIdx + 1] : undefined;
    if (pipeline !== undefined && pipeline !== "full" && pipeline !== "hybrid") {
      console.error(`bench: --pipeline must be "full" or "hybrid", got "${pipeline}"`);
      process.exit(1);
    }
    await benchCommand({ project, queriesPath, pipeline });
    break;
  }

  case "compact": {
    const { compactCommand, COMPACT_USAGE } = await import("./commands/compact.js");
    if (args.includes("--help") || args.includes("-h")) {
      console.log(COMPACT_USAGE);
      break;
    }
    const { resolveProjectId, findProjectRoot } = await import("./commands/resolve-project.js");
    const flagIdx = args.indexOf("--project");
    const root = findProjectRoot();
    const project = flagIdx >= 0 ? args[flagIdx + 1]! : root ? await resolveProjectId(root) : null;
    if (!project) {
      console.error("compact: not inside an indexed project — pass --project <id>");
      process.exit(1);
    }
    await compactCommand(project, undefined, { force: args.includes("--force") });
    break;
  }

  case "maintain": {
    const { maintainCommand } = await import("./commands/maintain.js");
    await maintainCommand(args);
    break;
  }

  case "prune": {
    const { pruneCommand } = await import("./commands/prune.js");
    await pruneCommand({ dryRun: args.includes("--dry-run") });
    break;
  }

  case "tool-catalog": {
    const { execute } = await import("./commands/tool-catalog.js");
    await execute(args);
    break;
  }

  case "profile": {
    const { profileCommand } = await import("./commands/profile.js");
    await profileCommand(args);
    break;
  }

  case "sessions": {
    const { execute } = await import("./commands/sessions.js");
    process.exit(await execute(args));
    break;
  }

  case "status": {
    const { execute } = await import("./commands/status.js");
    await execute(args);
    // A setup unit that outran its inspection budget is still running; the report is already printed.
    process.exit();
    break;
  }

  case "worktree": {
    const { execute } = await import("./commands/worktree.js");
    await execute(args);
    break;
  }

  case "reindex": {
    const { execute } = await import("./commands/reindex.js");
    await execute(args);
    break;
  }
  case "health": {
    const { execute } = await import("./commands/health.js");
    await execute(args);
    break;
  }
  case "search": {
    const { execute } = await import("./commands/search.js");
    await execute(args);
    // search.ts's internal 4000ms race only decides what execute()'s own
    // promise resolves to — it does NOT cancel the losing side or kill the
    // process. Without forcing exit here, a slow/hung Ollama call left
    // running in the background keeps this process alive well past the
    // race (observed: 10s+ in createEmbeddingClient alone), defeating the
    // whole point of the hook's "must never hang a prompt" guarantee.
    process.exit(0);
    break;
  }
  case "suggest": {
    const { execute } = await import("./commands/suggest.js");
    await execute(args);
    // Same reason as `search`: the self-timeout does not cancel a hung Ollama/Jev call.
    process.exit(0);
    break;
  }
  case "lane-verify": {
    const [host, fallbackHost, model] = args;
    if (!host || !fallbackHost || !model) {
      console.error("usage: project-brain lane-verify <interactive-host> <default-host> <model>");
      process.exit(1);
    }
    const { verifyAndRecord } = await import("./embeddings/lane.js");
    const verdict = await verifyAndRecord({ host, fallbackHost, model });
    console.log(JSON.stringify(verdict));
    process.exit(0);
    break;
  }
  case "skill-usage": {
    const { execute } = await import("./commands/skill-usage.js");
    await execute(args);
    break;
  }
  case "stats": {
    const { execute } = await import("./commands/stats.js");
    await execute(args);
    break;
  }
  case "update": {
    const { execute } = await import("./commands/update.js");
    await execute(args);
    break;
  }
  case "find": {
    const { execute } = await import("./commands/find.js");
    await execute(args);
    break;
  }
  case "callers": {
    const { execute } = await import("./commands/callers.js");
    await execute(args);
    break;
  }
  case "callees": {
    const { execute } = await import("./commands/callees.js");
    await execute(args);
    break;
  }
  case "impact": {
    const { execute } = await import("./commands/impact.js");
    await execute(args);
    break;
  }
  case "trace": {
    const { execute } = await import("./commands/trace.js");
    await execute(args);
    break;
  }
  case "map": {
    const { execute } = await import("./commands/map.js");
    await execute(args);
    break;
  }
  case "code": {
    const { execute } = await import("./commands/code.js");
    await execute(args);
    break;
  }
  case "okf": {
    const { execute } = await import("./commands/okf.js");
    await execute(args);
    break;
  }
  case "context": {
    const { execute } = await import("./commands/context.js");
    process.exit(await execute(args));
    break;
  }
  case "mcp": {
    const { execute } = await import("./commands/mcp.js");
    process.exit(await execute(args));
    break;
  }
  case "__parse-selftest": {
    // Hidden build-smoke hook (not in --help). Ollama-free: proves the
    // cross-compiled binary loaded the embedded WASM grammar + produced
    // symbols. Used by .github/workflows/release.yml. See parse-selftest.ts.
    const { execute } = await import("./commands/parse-selftest.js");
    await execute(args);
    break;
  }
  case "__extract-selftest": {
    // Hidden build-smoke hook (not in --help). Ollama-free: proves the
    // cross-compiled binary bundles + can run unpdf/mammoth/exceljs and
    // extract pdf/docx/xlsx content. Used by .github/workflows/release.yml.
    // See extract-selftest.ts.
    const { execute } = await import("./commands/extract-selftest.js");
    await execute(args);
    break;
  }
  case "__store-selftest": {
    const { execute } = await import("./commands/store-selftest.js");
    await execute();
    break;
  }
  case "__update-check": {
    // Hidden command run detached by the update notifier to refresh its cache
    // (latest published version) for the next invocation. Fail-silent.
    const { execute } = await import("./commands/update-check.js");
    await execute();
    break;
  }
  case "--version":
  case "-v": {
    const { VERSION } = await import("./constants.js");
    console.log(`project-brain ${VERSION}`);
    process.exit(0);
    break;
  }
  case "--help":
  case "-h":
    printHelp();
    process.exit(0);
    break;
  default:
    console.error(`Unknown command: ${command}`);
    console.error(
      "Usage: project-brain [setup|init|arch|sync|conceptualize|reindex|health|search|update|serve|find|callers|callees|impact|trace|map|code|okf|context|mcp]"
    );
    process.exit(1);
}
