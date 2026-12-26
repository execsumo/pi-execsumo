import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Max wall-clock time for a startup index/init/sync command before we abort it. */
const StartupTimeoutMs = 5 * 60_000;

/** Result of a single CLI invocation: stdout + exit code. */
interface CodeGraphRunResult {
  stdout: string;
  stderr: string;
  code: number;
  /** True if the command was aborted by the timeout. Distinct from a real failure. */
  timedOut: boolean;
}

/**
 * Runs `codegraph <args>` in `cwd`, aborting after `timeoutMs`. Always
 * resolves (never rejects) so callers can distinguish a timeout from a real
 * failure. Only `status --json` needs stdout; other commands emit progress
 * we never read, so drop stdout to avoid unbounded buffering.
 */
function runCodeGraph(args: string[], cwd: string, timeoutMs: number = StartupTimeoutMs): Promise<CodeGraphRunResult> {
  return new Promise((resolve) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const captureStdout = args.includes("--json");
    const stdio: ("pipe" | "ignore")[] = ["ignore", captureStdout ? "pipe" : "ignore", "pipe"];
    const child = spawn("codegraph", args, { cwd, env: process.env, stdio });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    if (child.stdout) child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    if (child.stderr) child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const finish = (code: number, timedOut: boolean): void => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        code: timedOut ? -1 : code,
        timedOut,
      });
    };

    const onAbort = (): void => {
      if (!child.killed) child.kill();
    };
    ac.signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      ac.signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: String(err),
        code: -1,
        timedOut: ac.signal.aborted,
      });
    });
    child.on("exit", (code) => {
      ac.signal.removeEventListener("abort", onAbort);
      finish(code ?? -1, ac.signal.aborted);
    });
  });
}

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

type CodeGraphAction = "initialized" | "rebuilt" | "synced" | "skipped" | "unavailable" | "busy";

/**
 * Ensures the CodeGraph index for `projectPath` is present and fresh.
 *
 * Branches:
 *  - .codegraph/ missing           → `codegraph init -i`
 *  - present, status failed (corrupt/unreadable) → `codegraph index -f`
 *  - present, status timed out OR lock busy      → busy (skip; another process owns the index)
 *  - present, drift detected       → `codegraph sync`
 *  - present, clean                → skipped
 *
 * Never blocks the agent — the watcher inside `codegraph serve --mcp` is the
 * live safety net for in-session edits.
 */
async function ensureCodeGraphIndex(projectPath: string): Promise<CodeGraphAction> {
  const codegraphPath = path.join(projectPath, CodegraphDir);
  let dirExists = false;
  try {
    const info = await stat(codegraphPath);
    dirExists = info.isDirectory();
  } catch {
    dirExists = false;
  }

  if (!dirExists) {
    const initResult = await runCodeGraph(["init", "-i"], projectPath);
    // init racing another process (e.g. a /reload) loses the lock — let that one win.
    if (looksLikeLockFailure(initResult)) return "busy";
    return initResult.code === 0 ? "initialized" : "unavailable";
  }

  const statusResult = await runCodeGraph(["status", "--json"], projectPath);

  // A timed-out or lock-busy status does NOT mean corruption: treat it as "another
  // process owns the index right now" and skip. A forced reindex in response to a
  // slow status is the most expensive possible reaction to a transient condition.
  if (statusResult.timedOut || looksLikeLockFailure(statusResult)) {
    return "busy";
  }

  const status = parseStatusJson(statusResult.stdout);
  const statusFailed = statusResult.code !== 0 || status === undefined || status.initialized === false;

  if (statusFailed) {
    const rebuild = await runCodeGraph(["index", "-f", "-q"], projectPath);
    if (looksLikeLockFailure(rebuild)) return "busy";
    return "rebuilt";
  }

  if (pendingChangesTotal(status) > 0) {
    const sync = await runCodeGraph(["sync", "-q"], projectPath);
    if (looksLikeLockFailure(sync)) return "busy";
    return "synced";
  }

  return "skipped";
}

/**
 * Dedups overlapping ensureCodeGraphIndex calls against the same project within
 * one module instance. pi re-imports the extension module on /reload
 * (`createJiti({ moduleCache: false })` in the loader), so this guard only
 * covers a rapid double-fire within a single session — cross-reload overlap is
 * backstopped by codegraph's own .lock file (handled as the `busy` action).
 */
const inFlight = new Map<string, Promise<CodeGraphAction>>();

function ensureCodeGraphIndexOnce(projectPath: string): Promise<CodeGraphAction> {
  const existing = inFlight.get(projectPath);
  if (existing) return existing;
  const p = ensureCodeGraphIndex(projectPath).finally(() => {
    if (inFlight.get(projectPath) === p) inFlight.delete(projectPath);
  });
  inFlight.set(projectPath, p);
  return p;
}

function reportStartupAction(action: CodeGraphAction, ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui;
  switch (action) {
    case "initialized":
    case "rebuilt":
    case "synced":
      ui.setStatus("codegraph", `🔍 CodeGraph: ${action}`);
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
      .then((action) => reportStartupAction(action, ctx))
      .catch(() => {});
  });

  pi.on("before_agent_start", async (event) => {
    const guidance =
      "Prefer `mcp__codegraph__codegraph_explore` over grep/read for architecture, flow, symbol lookup, impact, and navigation; fall back only if it returns nothing useful (retry with a more specific query first — it may miss literal constants or generated names) or the user asks for literal text matching.";

    return {
      systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${guidance}` : guidance,
    };
  });
}
