import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	BASH_DECISION_OUTCOMES, BASH_HISTORY_ENTRY_TYPE, BASH_ITEM_DECISIONS, BASH_MANUAL_ACTIONS,
	BASH_RULE_KINDS, type BashDecisionRecord,
} from "./bash-decision-history.ts";

const NOTICE = "Authorization decisions only; these findings do not prove execution, success, or command safety. Full commands may contain secrets. Review before sharing.";

type ObjectValue = Record<string, unknown>;
const SCOPES = ["session", "directory", "repo", "global"] as const;
const ALL_SCOPES = [...SCOPES, "system"] as const;
type HistoryContext = Pick<ExtensionCommandContext, "sessionManager" | "hasUI" | "ui" | "mode">;
export type BashHistoryExportInput = { id?: string; all?: boolean; limit?: number; offset?: number };

function object(value: unknown): value is ObjectValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
	return typeof value === "string" && /^[\w.:/+|=-]{1,512}$/.test(value);
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return values.includes(value as T);
}

function index(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function record(value: unknown): BashDecisionRecord | undefined {
	if (!object(value) || (value.version !== 1 && value.version !== 2) || !object(value.source) ||
		!oneOf(BASH_DECISION_OUTCOMES, value.outcome) || !Array.isArray(value.items) || !Array.isArray(value.actions)) return;
	const command = value.version === 2 ? value.command : undefined;
	if (value.version === 2 && typeof command !== "string") return;
	const source = value.source;
	let safeSource: BashDecisionRecord["source"];
	if (identifier(source.toolCallId) && source.requestId === undefined &&
		(source.parentToolCallId === undefined || identifier(source.parentToolCallId))) {
		safeSource = { toolCallId: source.toolCallId, ...(source.parentToolCallId === undefined ? {} : { parentToolCallId: source.parentToolCallId }) };
	} else if (identifier(source.requestId) && source.toolCallId === undefined && source.parentToolCallId === undefined) {
		safeSource = { requestId: source.requestId };
	} else return;
	const items: BashDecisionRecord["items"] = [];
	for (const item of value.items) {
		if (!object(item) || !index(item.index) || !oneOf(BASH_ITEM_DECISIONS, item.decision)) return;
		let rule: BashDecisionRecord["items"][number]["rule"];
		if (item.rule !== undefined) {
			if (!object(item.rule) || !oneOf(ALL_SCOPES, item.rule.scope) || !oneOf(BASH_RULE_KINDS, item.rule.kind) ||
				(item.rule.id !== undefined && (item.rule.scope !== "system" || !identifier(item.rule.id)))) return;
			rule = { scope: item.rule.scope, kind: item.rule.kind, ...(item.rule.id === undefined ? {} : { id: item.rule.id }) };
		}
		const itemCommand = value.version === 2 ? item.command : undefined;
		if (value.version === 2 && typeof itemCommand !== "string") return;
		const approvalReason = value.version === 2 ? item.approvalReason : undefined;
		items.push({ index: item.index, decision: item.decision, ...(rule ? { rule } : {}),
			...(typeof itemCommand === "string" ? { command: itemCommand } : {}),
			...(typeof approvalReason === "string" ? { approvalReason } : {}) });
	}
	const actions: BashDecisionRecord["actions"] = [];
	for (const action of value.actions) {
		if (!object(action) || !oneOf(BASH_MANUAL_ACTIONS, action.type) || !Array.isArray(action.indexes) ||
			!action.indexes.every(index) ||
			(action.scope !== undefined && !oneOf(SCOPES, action.scope))) return;
		const path = value.version === 2 && typeof action.path === "string" ? action.path : undefined;
		actions.push({ type: action.type, indexes: [...action.indexes], ...(action.scope === undefined ? {} : { scope: action.scope }),
			...(path === undefined ? {} : { path }) });
	}
	return { version: value.version, source: safeSource, outcome: value.outcome, items, actions,
		...(typeof command === "string" ? { command } : {}),
		...(value.version === 1 && value.truncated === true ? { truncated: true } : {}) };
}

function transcriptCommands(branch: readonly unknown[]): Map<string, string | undefined> {
	const commands = new Map<string, string | undefined>();
	for (const entry of branch) {
		if (!object(entry) || entry.type !== "message" || !object(entry.message) ||
			entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
		for (const block of entry.message.content) {
			if (!object(block) || block.type !== "toolCall" || block.name !== "bash" || !identifier(block.id) ||
				!object(block.arguments) || typeof block.arguments.command !== "string") continue;
			// Duplicate transcript IDs are ambiguous and must not select a command.
			commands.set(block.id, commands.has(block.id) ? undefined : block.arguments.command);
		}
	}
	return commands;
}

function confirmExport(ctx: HistoryContext, artifact: string, signal?: AbortSignal): Promise<boolean> {
	const title = "Save Bash history? Full commands may contain secrets.";
	if (ctx.mode !== "tui") return ctx.ui.confirm(title, artifact, { signal });
	return ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
		let offset = 0;
		let maxOffset = 0;
		let height = 1;
		let wrappedWidth = 0;
		let lines: string[] = [];
		const abort = () => done(false);
		signal?.addEventListener("abort", abort, { once: true });
		return {
			render(width) {
				height = Math.max(1, tui.terminal.rows - 5);
				const lineWidth = Math.max(1, width);
				if (lineWidth !== wrappedWidth) {
					lines = artifact.split("\n").flatMap((line) => wrapTextWithAnsi(line, lineWidth));
					wrappedWidth = lineWidth;
				}
				maxOffset = Math.max(0, lines.length - height);
				offset = Math.min(offset, maxOffset);
				return [theme.fg("accent", truncateToWidth(title, width)), ...lines.slice(offset, offset + height),
					truncateToWidth(`${offset + 1}–${Math.min(offset + height, lines.length)}/${lines.length} · ↑↓/PgUp/PgDn scroll · Ctrl+Enter export · Esc cancel`, width)];
			},
			handleInput(data) {
				if (matchesKey(data, "escape")) return done(false);
				if (matchesKey(data, "ctrl+enter")) return done(true);
				const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1
					: matchesKey(data, "pageUp") ? -height : matchesKey(data, "pageDown") ? height : 0;
				if (delta) {
					offset = Math.max(0, Math.min(offset + delta, maxOffset));
					tui.requestRender();
				}
			},
			invalidate() {},
			dispose() { signal?.removeEventListener("abort", abort); },
		};
	});
}

export function buildBashHistoryExport(
	ctx: Pick<ExtensionCommandContext, "sessionManager">,
	input: BashHistoryExportInput,
): string {
	const branch = ctx.sessionManager.getBranch();
	const limit = input.limit ?? null;
	const offset = input.offset ?? 0;
	const records: (BashDecisionRecord & { availability: "command" | "metadata_only" })[] = [];
	let commands: ReturnType<typeof transcriptCommands> | undefined;
	let nextOffset: number | null = null;
	let seen = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "custom" || entry.customType !== BASH_HISTORY_ENTRY_TYPE) continue;
		const metadata = record(entry.data);
		if (!metadata || (input.id === undefined && !input.all && metadata.actions.length === 0)) continue;
		const { source } = metadata;
		if (input.id !== undefined && input.id !== ("toolCallId" in source ? source.toolCallId : source.requestId)) continue;
		if (seen++ < offset) continue;
		if (limit !== null && records.length === limit) {
			nextOffset = offset + records.length;
			break;
		}
		let command = metadata.command;
		if (metadata.version === 1 && "toolCallId" in source && source.parentToolCallId === undefined) {
			commands ??= transcriptCommands(branch);
			command = commands.get(source.toolCallId);
		}
		records.push(command === undefined ? { ...metadata, availability: "metadata_only" }
			: { ...metadata, availability: "command", command });
	}
	// JSON escapes C0 controls but not C1 controls or directional formatting characters.
	return JSON.stringify({ notice: NOTICE, records, offset, limit, nextOffset }, null, 2)
		.replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function parseArgs(args: string): BashHistoryExportInput | undefined {
	const tokens = args.trim() ? args.trim().split(/\s+/) : [];
	const input: BashHistoryExportInput = {};
	const seen = new Set<string>();
	for (let i = 0; i < tokens.length; i++) {
		const option = tokens[i]!;
		if (seen.has(option)) return;
		seen.add(option);
		if (option === "--all") { input.all = true; continue; }
		const value = tokens[++i];
		if (option === "--id") {
			if (!identifier(value)) return;
			input.id = value;
		} else if (option === "--limit" || option === "--offset") {
			if (value === undefined || !/^\d+$/.test(value)) return;
			const number = Number(value);
			if (!Number.isSafeInteger(number) || number < (option === "--limit" ? 1 : 0)) return;
			if (option === "--limit") input.limit = number;
			else input.offset = number;
		} else return;
	}
	return input;
}

export async function exportBashHistory(ctx: ExtensionCommandContext, args: string): Promise<void> {
	if (!ctx.hasUI) return;
	const input = parseArgs(args);
	if (!input) {
		ctx.ui.notify("Usage: /guard export [--all] [--id ID] [--limit N] [--offset N]", "warning");
		return;
	}
	if (ctx.signal?.aborted) return;
	let artifact: string;
	try { artifact = buildBashHistoryExport(ctx, input); }
	catch {
		ctx.ui.notify("Could not read Bash decision history for this session.", "error");
		return;
	}
	if (ctx.signal?.aborted) return;
	let approved = false;
	try { approved = await confirmExport(ctx, artifact, ctx.signal); }
	catch { /* UI failures never authorize a file write. */ }
	if (approved !== true || ctx.signal?.aborted) return;
	const path = join(ctx.cwd, `bash-history-${randomUUID()}.json`);
	try { await writeFile(path, artifact, { encoding: "utf8", flag: "wx", mode: 0o600 }); }
	catch {
		ctx.ui.notify("Could not save Bash history export.", "error");
		return;
	}
	ctx.ui.notify(path, "info");
}
