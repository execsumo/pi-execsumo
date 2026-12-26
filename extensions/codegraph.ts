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
}

/**
 * Runs `codegraph <args>` in `cwd`, aborting after `timeoutMs`. Always
 * resolves (never rejects) so callers can distinguish a timeout from a real
 * failure. `init` emits progress we never read, so drop stdout to avoid
 * unbounded buffering.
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

    const finish = (code: number): void => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        code,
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
      });
    });
    child.on("exit", (code) => {
      ac.signal.removeEventListener("abort", onAbort);
      finish(code ?? -1);
    });
  });
}

const CodegraphDir = ".codegraph";
const LockFailureMarker = "could not acquire file lock";

/**
 * Creates the CodeGraph index for `projectPath` if it doesn't exist yet.
 *
 * The MCP server does not self-init: on a fresh project `codegraph_explore`
 * errors and tells the model to run `codegraph init` manually. Once the
 * index exists, the file watcher inside `codegraph serve --mcp` keeps it
 * fresh, so this is the only gate needed. Fire-and-forget — never blocks
 * session start.
 */
async function ensureCodeGraphInit(projectPath: string, ctx?: ExtensionContext): Promise<void> {
  let dirExists = false;
  try {
    const info = await stat(path.join(projectPath, CodegraphDir));
    dirExists = info.isDirectory();
  } catch {
    dirExists = false;
  }
  if (dirExists) return;

  const result = await runCodeGraph(["init", "-i"], projectPath);
  if (result.code === 0) {
    return;
  }
  // A lock failure means another process (e.g. a /reload) is initializing —
  // let it win. Any other failure is most likely a missing CLI.
  if (result.stderr.toLowerCase().includes(LockFailureMarker)) return;
  if (ctx?.hasUI) {
    ctx.ui.notify(
      "CodeGraph unavailable. Ensure the codegraph CLI is installed and on PATH (`npm i -g @colbymchenry/codegraph`).",
      "warning",
    );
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

  // Init-only gate: on every session start and /reload, create the index
  // when missing (the MCP server won't do it itself). Existing indexes are
  // kept fresh by the server's file watcher.
  pi.on("resources_discover", async (event, ctx) => {
    ensureCodeGraphInit(event.cwd, ctx).catch(() => {});
  });

  pi.on("before_agent_start", async (event) => {
    const guidance =
      "Prefer `mcp__codegraph__codegraph_explore` over grep/read for architecture, flow, symbol lookup, impact, and navigation; fall back only if it returns nothing useful (retry with a more specific query first — it may miss literal constants or generated names) or the user asks for literal text matching.";

    return {
      systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${guidance}` : guidance,
    };
  });
}
