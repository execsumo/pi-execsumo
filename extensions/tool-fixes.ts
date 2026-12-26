/**
 * tool-fixes: small, generic improvements to Pi's four built-in tools, derived
 * from the Harness Leaderboard trajectory findings behind oppi
 * (https://github.com/huggingface/oppi, Apache-2.0).
 *
 * Takes: a 300s default bash timeout, diffs in edit results, a "wrote N lines"
 * summary, common argument aliases, and loud missing-argument errors. (Pi 1.11
 * already names image files in read results, so read only gets aliases.)
 * Deliberately not taken: oppi's process-group handling that keeps
 * background jobs alive on timeout, its head/tail output truncation, and its
 * system-prompt replacement (only two sentences are appended here, via
 * before_agent_start).
 *
 * Each tool spreads the native definition and overrides only `execute` /
 * `prepareArguments`, so renderers, prompt metadata, and result shapes stay
 * Pi's own.
 */
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEFAULT_TIMEOUT_S = 300;
const MAX_TIMEOUT_S = 24 * 3600;
const EDIT_SNIPPET_CHARS = 3_000;

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

/** Run the base tool's own prepareArguments (edit has one; the others don't) after aliasing. */
function finishPrepare(base: { prepareArguments?: (args: unknown) => unknown }, args: unknown): unknown {
	return base.prepareArguments ? base.prepareArguments(args) : args;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

function bashTool(cwd: string) {
	const base = createBashToolDefinition(cwd);
	return {
		...base,
		description:
			`Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Stopped after ${DEFAULT_TIMEOUT_S}s unless a timeout is given.`,
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to execute" }),
			timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S})` })),
		}),
		prepareArguments: (args: unknown) => {
			const out = alias(args, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			}) as Record<string, unknown> | undefined;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(...args: Parameters<NonNullable<typeof base.execute>>) {
			const [id, params, signal, onUpdate, ctx] = args;
			const requested = (params as { timeout?: number }).timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(
					`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`,
				);
			}
			const timeout = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			return base.execute(id, { ...(params as object), timeout }, signal, onUpdate, ctx);
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			finishPrepare(
				base,
				requireArgs(
					"read",
					alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }),
					{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
					["path"],
				),
			),
	};
}

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, {
				old_string: "oldText",
				new_string: "newText",
				old_str: "oldText",
				new_str: "newText",
				old: "oldText",
				new: "newText",
			}) as Record<string, any>;
			if (Array.isArray(out?.edits)) {
				out.edits = out.edits.map((e: unknown) =>
					alias(e, {
						old_string: "oldText",
						new_string: "newText",
						old_str: "oldText",
						new_str: "newText",
						old: "oldText",
						new: "newText",
					}),
				);
			}
			return finishPrepare(
				base,
				requireArgs("edit", out, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]),
			);
		},
		async execute(...args: Parameters<NonNullable<typeof base.execute>>) {
			const [id, params, signal, onUpdate, ctx] = args;
			const result: any = await base.execute(id, params, signal, onUpdate, ctx);
			const diff: string = result.details?.diff ?? "";
			if (!diff) return result;
			const snippet = diff.length > EDIT_SNIPPET_CHARS
				? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]`
				: diff;
			const n = (params as { edits?: unknown[] }).edits?.length ?? 1;
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Edited ${(params as { path: string }).path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):\n${snippet}`,
					},
				],
			};
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			finishPrepare(
				base,
				requireArgs(
					"write",
					alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }),
					{ path: "string", content: "string" },
					["path", "content"],
				),
			),
		async execute(...args: Parameters<NonNullable<typeof base.execute>>) {
			const [id, params, signal, onUpdate, ctx] = args;
			const result: any = await base.execute(id, params, signal, onUpdate, ctx);
			const content: string = (params as { content?: string }).content ?? "";
			const lines = countLines(content);
			return {
				...result,
				content: [
					{
						type: "text",
						text: `Wrote ${(params as { path: string }).path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).`,
					},
				],
			};
		},
	};
}

export default function toolFixes(pi: ExtensionAPI): void {
	const cwd = process.cwd();
	pi.registerTool(bashTool(cwd) as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);

	pi.on("before_agent_start", (event: any) => {
		const guidance =
			"No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary. Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.";
		return {
			systemPrompt: event.systemPrompt ? `${event.systemPrompt}\n\n${guidance}` : guidance,
		};
	});
}
