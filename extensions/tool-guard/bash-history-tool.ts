import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	BASH_DECISION_OUTCOMES, BASH_HISTORY_ENTRY_TYPE, BASH_ITEM_DECISIONS, BASH_MANUAL_ACTIONS,
	BASH_RULE_KINDS, MAX_DECISION_ACTIONS, MAX_DECISION_ITEMS, type BashDecisionRecord,
} from "./bash-decision-history.ts";
import { describeBashForReview } from "./bash-review-shape.ts";
import type { PermissionRequestRunner } from "./permission-queue.ts";

const NOTICE = "Authorization decisions only; these findings do not prove execution, success, or command safety.";
const MAX_LIMIT = 50;
const MAX_EXPORT_LIMIT = 10;
const MAX_ARTIFACT_LENGTH = 32_768;

type ObjectValue = Record<string, unknown>;
type Review = (command: string) => Promise<unknown | undefined>;
const SCOPES = ["session", "directory", "repo", "global"] as const;
const ALL_SCOPES = [...SCOPES, "system"] as const;
type HistoryContext = Pick<ExtensionContext, "sessionManager" | "hasUI" | "ui" | "mode">;
export type BashHistoryInput = { id?: string; manualOnly?: boolean; limit?: number; offset?: number; export?: boolean };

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
	if (!object(value) || value.version !== 1 || !object(value.source) || !oneOf(BASH_DECISION_OUTCOMES, value.outcome) ||
		!Array.isArray(value.items) || value.items.length > MAX_DECISION_ITEMS ||
		!Array.isArray(value.actions) || value.actions.length > MAX_DECISION_ACTIONS) return;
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
		items.push({ index: item.index, decision: item.decision, ...(rule ? { rule } : {}) });
	}
	const actions: BashDecisionRecord["actions"] = [];
	for (const action of value.actions) {
		if (!object(action) || !oneOf(BASH_MANUAL_ACTIONS, action.type) || !Array.isArray(action.indexes) ||
			action.indexes.length > MAX_DECISION_ITEMS || !action.indexes.every(index) ||
			(action.scope !== undefined && !oneOf(SCOPES, action.scope))) return;
		actions.push({ type: action.type, indexes: [...action.indexes], ...(action.scope === undefined ? {} : { scope: action.scope }) });
	}
	return { version: 1, source: safeSource, outcome: value.outcome, items, actions, ...(value.truncated === true ? { truncated: true } : {}) };
}

function bounded(value: number | undefined, fallback: number, maximum: number, minimum: number): number {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(maximum, Math.max(minimum, Math.trunc(value))) : fallback;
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
	const title = "Export Bash authorization review to the model?";
	if (ctx.mode !== "interactive") return ctx.ui.confirm(title, artifact, { signal });
	return ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
		let offset = 0;
		let maxOffset = 0;
		let height = 1;
		const abort = () => done(false);
		signal?.addEventListener("abort", abort, { once: true });
		return {
			render(width) {
				height = Math.max(1, tui.terminal.rows - 5);
				const lines = artifact.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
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

export async function queryBashHistory(
	ctx: HistoryContext,
	input: BashHistoryInput,
	describe: Review = describeBashForReview,
	signal?: AbortSignal,
	runPermissionRequest: PermissionRequestRunner = (request) => request(),
): Promise<string> {
	const branch = ctx.sessionManager.getBranch();
	const limit = bounded(input.limit, input.export ? 5 : 20, input.export ? MAX_EXPORT_LIMIT : MAX_LIMIT, 1);
	const offset = bounded(input.offset, 0, Number.MAX_SAFE_INTEGER, 0);
	const selected: BashDecisionRecord[] = [];
	let seen = 0;
	let length = 0;
	let nextOffset: number | null = null;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "custom" || entry.customType !== BASH_HISTORY_ENTRY_TYPE) continue;
		const safe = record(entry.data);
		if (!safe || (input.manualOnly && safe.actions.length === 0)) continue;
		if (input.id !== undefined && input.id !== ("toolCallId" in safe.source ? safe.source.toolCallId : safe.source.requestId)) continue;
		if (seen++ < offset) continue;
		const size = JSON.stringify(safe).length + 1;
		if (selected.length === limit || length + size > MAX_ARTIFACT_LENGTH - 512) {
			if (!selected.length) return JSON.stringify({ notice: NOTICE, history: "record_too_large", nextOffset: offset + 1 });
			nextOffset = offset + selected.length;
			break;
		}
		length += size;
		selected.push(safe);
	}
	const page = { notice: NOTICE, records: selected, offset, limit, nextOffset };
	if (!input.export) return JSON.stringify(page);
	if (!ctx.hasUI) return JSON.stringify({ notice: NOTICE, export: "unavailable_without_ui" });
	if (signal?.aborted) return JSON.stringify({ notice: NOTICE, export: "cancelled" });
	const commands = transcriptCommands(branch);
	const records = [];
	for (const metadata of selected) {
		let review: unknown;
		const source = metadata.source;
		if ("toolCallId" in source && source.parentToolCallId === undefined) {
			const command = commands.get(source.toolCallId);
			if (command !== undefined) {
				try { review = await describe(command); } catch { /* Failed descriptions remain metadata-only. */ }
			}
		}
		records.push({ ...metadata, ...(review === undefined ? { availability: "metadata_only" } : { availability: "review", review }) });
	}
	let artifact: string;
	try { artifact = JSON.stringify({ ...page, records }, null, 2); }
	catch { return JSON.stringify({ notice: NOTICE, export: "unavailable" }); }
	if (artifact.length > MAX_ARTIFACT_LENGTH) return JSON.stringify({ notice: NOTICE, export: "too_large", hint: "Reduce limit or filter by id." });
	if (signal?.aborted) return JSON.stringify({ notice: NOTICE, export: "cancelled" });
	let approved = false;
	try { approved = await runPermissionRequest(() => signal?.aborted ? Promise.resolve(false) : confirmExport(ctx, artifact, signal)); }
	catch { /* UI failures never authorize disclosure. */ }
	if (!approved || signal?.aborted) return JSON.stringify({ notice: NOTICE, export: "declined" });
	return artifact;
}

export function registerBashHistoryTool(pi: ExtensionAPI, runPermissionRequest?: PermissionRequestRunner): void {
	pi.registerTool({
		name: "bash_decision_history",
		label: "Bash decision history",
		description: "Read current-branch Bash authorization metadata, newest first. id matches exactly a toolCallId or requestId. manualOnly selects records with user actions. Export includes only structured reviews of matching transcript-linked top-level Bash calls, never raw commands, and requires user preview and confirmation. Findings concern authorization only, not execution or safety.",
		promptSnippet: "Review Bash authorization decisions in the current session branch; export a redacted review only at the user's request.",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: Type.Object({
			id: Type.Optional(Type.String({ maxLength: 512 })),
			manualOnly: Type.Optional(Type.Boolean()),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: "Default 20; export default 5 and capped at 10." })),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			export: Type.Optional(Type.Boolean()),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return { content: [{ type: "text", text: await queryBashHistory(ctx, params, undefined, signal, runPermissionRequest) }], details: {} };
		},
	});
}
