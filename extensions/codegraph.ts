import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Records the most recent index action (startup gate or manual command). */
let lastIndexAction: CodeGraphIndexAction | undefined;

/** Max wall-clock time for a startup index/init/sync command before we abort it. */
export const StartupTimeoutMs = 5 * 60_000;
/** Short cap for the cheap --version liveness probe. */
export const VersionProbeTimeoutMs = 10_000;

/** Result of a single CLI invocation: stdout + exit code. */
export interface CodeGraphRunResult {
  stdout: string;
  stderr: string;
  code: number;
  /** True if the command was aborted by the timeout. Distinct from a real failure. */
  timedOut: boolean;
}

/**
 * Runs a codegraph CLI command in the given project.
 *
 * The AbortSignal fires on timeout; the runner MUST kill its child and resolve
 * (never reject) so the caller can distinguish a timeout from a real failure.
 * Injectable for tests.
 */
export type CodeGraphRunner = (
  args: string[],
  cwd: string,
  signal: AbortSignal,
) => Promise<CodeGraphRunResult>;

export const defaultCodeGraphRunner: CodeGraphRunner = (args, cwd, signal) =>
  new Promise((resolve) => {
    // Only `status --json` needs stdout; everything else (init/index/sync)
    // emits progress we never read, so drop stdout to avoid unbounded buffering.
    const captureStdout = args.includes("--json");
    const stdio: ("pipe" | "ignore")[] = ["ignore", captureStdout ? "pipe" : "ignore", "pipe"];
    const child = spawnCodeGraphProcess(args, cwd, stdio);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    if (child.stdout) child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    if (child.stderr) child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const finish = (code: number, timedOut: boolean): void =>
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        code: timedOut ? -1 : code,
        timedOut,
      });

    const onAbort = (): void => {
      if (!child.killed) child.kill();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: String(err),
        code: -1,
        timedOut: signal.aborted,
      });
    });
    child.on("exit", (code) => {
      signal.removeEventListener("abort", onAbort);
      finish(code ?? -1, signal.aborted);
    });
  });

const CodegraphDir = ".codegraph";
const LockFailureMarker = "could not acquire file lock";

interface CodeGraphStatus {
  initialized?: boolean;
  pendingChanges?: {
    added?: number;
    modified?: number;
    removed?: number;
  };
}

function parseStatusJson(stdout: string): CodeGraphStatus | undefined {
  try {
    return JSON.parse(stdout) as CodeGraphStatus;
  } catch {
    return undefined;
  }
}

function pendingChangesTotal(status: CodeGraphStatus | undefined): number {
  const pending = status?.pendingChanges;
  if (!pending) return 0;
  return (pending.added ?? 0) + (pending.modified ?? 0) + (pending.removed ?? 0);
}

function looksLikeLockFailure(result: CodeGraphRunResult): boolean {
  return result.code !== 0 && result.stderr.toLowerCase().includes(LockFailureMarker);
}

/**
 * Ensures the CodeGraph index for `projectPath` is present and fresh.
 *
 * Branches:
 *  - codegraph not on PATH         → unavailable
 *  - .codegraph/ missing           → `codegraph init -i`
 *  - present, status failed (corrupt/unreadable) → `codegraph index -f`
 *  - present, status timed out OR lock busy      → busy (skip; another process owns the index)
 *  - present, drift detected       → `codegraph sync`
 *  - present, clean                → skipped
 *
 * Throws only on a runner exception; the caller (the hook) swallows it. Never
 * blocks the agent — the watcher inside `codegraph serve --mcp` is the live
 * safety net for in-session edits.
 */
export async function ensureCodeGraphIndex(
  projectPath: string,
  runner: CodeGraphRunner = defaultCodeGraphRunner,
): Promise<CodeGraphStartupAction> {
  // Fail-safe: bail out cheaply if the codegraph CLI isn't installed, so we
  // never report a false "initialized" from a spawn ENOENT, and don't waste a
  // long timeout window on every startup in an environment without it.
  const probe = await runWithTimeout(
    runner,
    ["--version"],
    projectPath,
    "version",
    VersionProbeTimeoutMs,
  );
  if (probe.code !== 0) {
    return { action: "unavailable", projectPath };
  }

  const codegraphPath = path.join(projectPath, CodegraphDir);
  let dirExists = false;
  try {
    const info = await stat(codegraphPath);
    dirExists = info.isDirectory();
  } catch {
    dirExists = false;
  }

  if (!dirExists) {
    const initResult = await runWithTimeout(runner, ["init", "-i"], projectPath, "init");
    // init racing another process (e.g. a /reload) loses the lock — let that one win.
    if (looksLikeLockFailure(initResult)) return { action: "busy", projectPath };
    return { action: initResult.code === 0 ? "initialized" : "unavailable", projectPath };
  }

  const statusResult = await runWithTimeout(
    runner,
    ["status", "--json"],
    projectPath,
    "status",
  );

  // A timed-out or lock-busy status does NOT mean corruption: treat it as "another
  // process owns the index right now" and skip. A forced reindex in response to a
  // slow status is the most expensive possible reaction to a transient condition.
  if (statusResult.timedOut || looksLikeLockFailure(statusResult)) {
    return { action: "busy", projectPath };
  }

  const status = parseStatusJson(statusResult.stdout);
  const statusFailed = statusResult.code !== 0 || status === undefined || status.initialized === false;

  if (statusFailed) {
    const rebuild = await runWithTimeout(runner, ["index", "-f", "-q"], projectPath, "index");
    if (looksLikeLockFailure(rebuild)) return { action: "busy", projectPath };
    return { action: "rebuilt", projectPath };
  }

  if (pendingChangesTotal(status) > 0) {
    const sync = await runWithTimeout(runner, ["sync", "-q"], projectPath, "sync");
    if (looksLikeLockFailure(sync)) return { action: "busy", projectPath };
    return { action: "synced", projectPath };
  }

  return { action: "skipped", projectPath };
}

export type CodeGraphStartupAction =
  | { action: "initialized"; projectPath: string }
  | { action: "rebuilt"; projectPath: string }
  | { action: "synced"; projectPath: string }
  | { action: "skipped"; projectPath: string }
  | { action: "unavailable"; projectPath: string }
  | { action: "busy"; projectPath: string };

/**
 * A recorded index action, tagged with whether it came from the startup gate
 * or a manual `/codegraph init` / `/codegraph sync`. The display uses `source`
 * to avoid a manual command silently overwriting the startup record.
 */
export type CodeGraphIndexAction = CodeGraphStartupAction & {
  source: "startup" | "manual";
};

/**
 * Dedups overlapping ensureCodeGraphIndex calls against the same project within
 * one module instance. pi re-imports the extension module on /reload
 * (`createJiti({ moduleCache: false })` in the loader), so this guard only
 * covers a rapid double-fire within a single session — cross-reload overlap is
 * backstopped by codegraph's own .lock file (handled as the `busy` action).
 */
const inFlight = new Map<string, Promise<CodeGraphStartupAction>>();

export function ensureCodeGraphIndexOnce(
  projectPath: string,
  runner: CodeGraphRunner = defaultCodeGraphRunner,
): Promise<CodeGraphStartupAction> {
  const existing = inFlight.get(projectPath);
  if (existing) return existing;
  const p = ensureCodeGraphIndex(projectPath, runner).finally(() => {
    if (inFlight.get(projectPath) === p) inFlight.delete(projectPath);
  });
  inFlight.set(projectPath, p);
  return p;
}

async function runWithTimeout(
  runner: CodeGraphRunner,
  args: string[],
  cwd: string,
  label: string,
  timeoutMs: number = StartupTimeoutMs,
): Promise<CodeGraphRunResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await runner(args, cwd, ac.signal);
  } finally {
    clearTimeout(timer);
  }
}


/**
 * Spawns `codegraph <args>` in `cwd`. Plain spawn — the codegraph CLI is a
 * direct executable on PATH.
 */
function spawnCodeGraphProcess(
  args: string[],
  cwd: string,
  stdio: ("pipe" | "ignore")[] = ["pipe", "pipe", "pipe"],
): ChildProcess {
  return spawn("codegraph", args, { cwd, env: process.env, stdio });
}

function reportStartupAction(result: CodeGraphStartupAction, ctx: ExtensionContext): void {
  lastIndexAction = { ...result, source: "startup" };
  if (!ctx.hasUI) return;
  const ui = ctx.ui;
  switch (result.action) {
    case "initialized":
    case "rebuilt":
    case "synced":
      ui.setStatus("codegraph", `🔍 CodeGraph: ${result.action}`);
      break;
    case "busy":
      ui.setStatus("codegraph", "🔍 CodeGraph: index busy (run `codegraph unlock` if stuck)");
      break;
    case "unavailable":
      // The most actionable signal: warn once that the CLI is missing.
      ui.notify(
        "CodeGraph unavailable. Ensure the codegraph CLI is installed and on PATH (`npm i -g @colbymchenry/codegraph`).",
        "warning",
      );
      break;
    case "skipped":
    default:
      ui.setStatus("codegraph", undefined);
      break;
  }
}

/**
 * `/codegraph init` — runs the auto-managed index gate on demand in `cwd`.
 * Fire-and-forget; notifies the outcome.
 */
export function runManualInit(ctx: ExtensionContext): void {
  const projectPath = ctx.cwd ?? process.cwd();
  const ui = ctx.hasUI ? ctx.ui : undefined;
  // A TUI glitch must never reject this fire-and-forget chain.
  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch {
      /* swallow */
    }
  };

  // Status-bar-only start signal: persists as the in-flight indicator without
  // adding a toast (the completion toast closes the loop). Skipped entirely in
  // headless/print mode, where ctx.hasUI is false.
  if (ui) safe(() => ui.setStatus("codegraph", "🔍 CodeGraph: indexing…"));

  ensureCodeGraphIndexOnce(projectPath)
    .then((result) => {
      lastIndexAction = { ...result, source: "manual" };
      if (!ui) return;
      safe(() => {
        switch (result.action) {
          case "initialized":
          case "rebuilt":
          case "synced":
            ui.setStatus("codegraph", `🔍 CodeGraph: ${result.action}`);
            ui.notify(`CodeGraph: ${result.action} (${projectPath})`, "info");
            break;
          case "busy":
            ui.setStatus("codegraph", "🔍 CodeGraph: index busy (run `codegraph unlock` if stuck)");
            ui.notify(`CodeGraph: busy (${projectPath})`, "info");
            break;
          case "unavailable":
            // Manual init is the explicit path: surface the install hint, not
            // a terse "unavailable". Mirrors reportStartupAction.
            ui.setStatus("codegraph", undefined);
            ui.notify(
              "CodeGraph unavailable; init aborted. Install the codegraph CLI and ensure it's on PATH (`npm i -g @colbymchenry/codegraph`).",
              "warning",
            );
            break;
          default: // skipped — already up to date
            ui.setStatus("codegraph", undefined);
            ui.notify(`CodeGraph: already up to date (${projectPath})`, "info");
        }
      });
    })
    .catch(() => {
      // Never leave a stale "indexing…" status after a silent failure, and
      // never re-throw out of .catch (would be an unhandled rejection).
      if (!ui) return;
      safe(() => {
        ui.setStatus("codegraph", undefined);
        ui.notify("CodeGraph: init failed", "error");
      });
    });
}

export default function codegraphExtension(pi: ExtensionAPI): void {
  // Register CodeGraph's MCP server with Pi's built-in MCP support. The
  // server exposes a single tool, `codegraph_explore`, which Pi surfaces as
  // `mcp__codegraph__codegraph_explore` (direct exposure: declared to the
  // model like a built-in tool). A `mcp.json` entry named "codegraph" takes
  // precedence over this registration.
  pi.registerMcpServer("codegraph", {
    command: "codegraph",
    args: ["serve", "--mcp"],
    exposure: "direct",
    description:
      "CodeGraph structural code intelligence for the current project: symbol search, call paths, impact, and verbatim source grouped by file.",
  });

  // Auto-index is always on: on every session start and /reload, run the
  // gate — create the index when missing, sync drift, rebuild on corruption.
  // Fire-and-forget: never block session start on index maintenance. The
  // watcher inside `codegraph serve --mcp` is the live safety net.
  pi.on("resources_discover", async (event, ctx) => {
    ensureCodeGraphIndexOnce(event.cwd)
      .then((result) => reportStartupAction(result, ctx))
      .catch(() => {});
  });

  // /codegraph init — run the auto-managed index gate NOW in the current
  // project. Fire-and-forget, with a notify of the outcome so the user knows
  // what happened.
  pi.registerCommand("codegraph", {
    description: "CodeGraph: index this folder now. Usage: /codegraph init",
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trim();
      if (trimmed === "" || trimmed.startsWith("i")) {
        return [{ value: "init", label: "init" }];
      }
      return null;
    },
    handler: async (args, ctx) => {
      if (args.trim() === "init") {
        runManualInit(ctx);
        return;
      }
      ctx.ui.notify("Usage: /codegraph init", "info");
    },
  });

  pi.on("before_agent_start", async (event) => {
    const guidance = [
      "CodeGraph is available as the MCP tool mcp__codegraph__codegraph_explore.",
      "For architecture, flow, where-is-symbol, impact, and codebase navigation questions, use mcp__codegraph__codegraph_explore first, before grep/read.",
      "If codegraph_explore returns no exact result, try a more specific query before falling back to grep/read; CodeGraph symbol search may miss literal constants or generated names that still exist in source text.",
      "Only use grep/read after CodeGraph is insufficient or when the user asks for literal text matching.",
    ].join("\n");

    return {
      systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${guidance}` : guidance,
    };
  });
}
