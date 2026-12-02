import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { literalControls } from "./rule-editor-tui.ts";
import { formatDisplayedBashCommand, scopeLabels } from "./rule-utils.ts";
import type { BashAnalysisEvaluation } from "./types.ts";

const title = "Allow bash command?";
const blocked = { kind: "permission", message: title } as const;
const permission = { blockedKind: "permission" } as const;
const actions = {
	session: "Allow for this session",
	save: "Save allow rule…",
	once: "Allow once",
	deny: "Deny",
} as const;
type Action = keyof typeof actions;
type Row = {
	command: string;
	splitter?: string;
	original?: string;
	status: string;
	color: "success" | "warning" | "error";
};
type UI = ExtensionContext["ui"];

function approvalRows(evaluation: BashAnalysisEvaluation): Row[] {
	const pending = new Set(evaluation.pendingDangerous.map((item) => item.index));
	return evaluation.commands.map((item) => {
		const { command, splitter } = item;
		const original = item.originalCommand !== undefined && item.originalCommand !== command ? item.originalCommand : undefined;
		const display = { command, splitter, original };
		if (item.ruleDecision?.type === "deny") return { ...display, status: `Denied: ${item.reason}`, color: "error" };
		if (pending.has(item.index)) return { ...display, status: `Approval required: ${item.reason}`, color: "warning" };
		const scope = item.ruleDecision?.rule.scope ?? item.directoryAllowScope;
		const label = scope === "workspace" ? "Workspace" : scope === "system" ? "System" : scope && scopeLabels[scope];
		return { ...display, status: label ? `Allowed · ${label}` : item.allowedOnce ? "Allowed once" : "Allowed", color: "success" };
	});
}

const clip = (text: string, width: number, pad = false) => truncateToWidth(text, width, width < 6 ? "…" : "(...)", pad);
const literalLines = (text: string) => text.split("\n").map(literalControls).join("\n");
const graphemes = new Intl.Segmenter();

// Word wrapping can drop whitespace at wrap points, even inside shell arguments.
function wrapLiteral(line: string, width: number): string[] {
	if (visibleWidth(line) <= width) return [line];
	const wrapped: string[] = [];
	let start = 0;
	let used = 0;
	for (const { index, segment } of graphemes.segment(line)) {
		const cells = visibleWidth(segment);
		if (used && used + cells > width) {
			wrapped.push(line.slice(start, index));
			start = index;
			used = 0;
		}
		used += cells;
	}
	wrapped.push(line.slice(start));
	return wrapped;
}

function detail(row: Row, index: number, count: number) {
	return [
		`Inspect command · ${index + 1} of ${count}`,
		"",
		"Command",
		literalLines(formatDisplayedBashCommand(row)),
		...(row.original === undefined ? [] : ["", "Original shell text", literalLines(row.original)]),
		"",
		"Status / Reason",
		literalLines(row.status),
	].join("\n");
}

function table(rows: Row[], target: number) {
	const previews = rows.map(({ command, splitter, status }) => ({
		command: literalControls(command),
		splitter: splitter === "\n" ? "\\n" : literalControls(splitter ?? ""),
		status: literalControls(status),
	}));
	const preferred = previews.reduce((max, row) => Math.max(max, visibleWidth(row.command)), "Command".length);
	const preferredSplitter = previews.reduce((max, row) => Math.max(max, visibleWidth(row.splitter)), 0);
	return (width: number, start: number, size: number, selected?: number, theme?: UI["theme"]) => {
		if (!rows.length) return [clip("No executable commands detected", width)];
		const splitterWidth = Math.min(preferredSplitter, Math.max(2, Math.floor(width / 8)));
		const splitterCell = (text: string) => splitterWidth ? `${clip(text, splitterWidth, true)} ` : "";
		const available = width - 5 - (splitterWidth ? splitterWidth + 1 : 0);
		const commandWidth = Math.max(1, Math.min(preferred, Math.floor(available * 0.53)));
		const reasonWidth = available - commandWidth;
		const heading = `   ${splitterCell("")}${clip("Command", commandWidth, true)}  ${clip("Status / Reason", reasonWidth)}`;
		return [theme?.fg("muted", heading) ?? heading, ...previews.slice(start, start + size).map((preview, offset) => {
			const index = start + offset;
			const marker = `${index === selected ? "▶" : " "}${index === target ? "*" : " "} `;
			const command = clip(preview.command, commandWidth, true);
			const status = clip(reasonWidth < 45 ? preview.status.replace(/^Approval required: /, "Pending: ") : preview.status, reasonWidth);
			return `${marker}${splitterCell(preview.splitter)}${theme?.fg("mdCode", command) ?? command}  ${theme?.fg(rows[index]!.color, status) ?? status}`;
		})].map((line) => clip(line, width));
	};
}

function inspectTui(ui: UI, row: Row, index: number, count: number) {
	const [heading, , ...body] = detail(row, index, count).split("\n");
	return ui.custom<void>((tui, theme, keys, done) => {
		let scroll = 0;
		let page = 1;
		let maxScroll = 0;
		let wrappedWidth = 0;
		let wrapped: string[] = [];
		return {
			capturesViewportInput: true,
			invalidate() { wrappedWidth = 0; },
			render(width) {
				if (width < 1) return [];
				const framed = width >= 8;
				const inner = framed ? width - 4 : width;
				if (wrappedWidth !== inner) {
					wrappedWidth = inner;
					wrapped = body.flatMap((line) => wrapLiteral(line, inner));
				}
				page = Math.max(1, Math.min(wrapped.length, tui.terminal.rows - (framed ? 6 : 4)));
				maxScroll = wrapped.length - page;
				scroll = Math.min(scroll, maxScroll);
				const lines = [
					theme.fg("accent", heading!),
					...wrapped.slice(scroll, scroll + page),
					theme.fg("muted", maxScroll ? `${scroll + 1}–${scroll + page}/${wrapped.length} · Esc Back · ↑↓ Scroll · PgUp/PgDn Page` : "Esc Back to approval"),
				];
				const fit = lines.map((line) => clip(line, inner, framed));
				if (!framed) return fit;
				const border = (text: string) => theme.fg("border", text);
				const rule = "─".repeat(width - 2);
				return [border(`┌${rule}┐`), ...fit.map((line) => `${border("│")} ${line} ${border("│")}`), border(`└${rule}┘`)];
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done();
				const step = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1
					: matchesKey(data, "pageUp") ? -page : matchesKey(data, "pageDown") ? page : 0;
				if (!step) return;
				scroll = Math.max(0, Math.min(maxScroll, scroll + step));
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: { width: "85%", maxHeight: "100%" }, blocked });
}

export async function selectBashApproval(
	ctx: Pick<ExtensionContext, "ui" | "mode">,
	evaluation: BashAnalysisEvaluation,
	targetIndex: number,
	canSave: boolean,
	notices: string[],
): Promise<Action | undefined> {
	const rows = approvalRows(evaluation);
	const target = evaluation.commands.findIndex((item) => item.index === targetIndex);
	const choices: Action[] = canSave ? ["session"] : ["once"];
	if (ctx.mode === "tui") choices.push("save");
	if (canSave) choices.push("once");
	choices.push("deny");
	const renderTable = table(rows, target);
	if (ctx.mode === "tui") {
		return ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => {
			let selected = Math.max(0, target);
			let action = 0;
			let inspecting = false;
			return {
				invalidate() {},
				render(width) {
					if (width < 1) return [];
					const size = Math.max(1, Math.min(10, tui.terminal.rows - choices.length - notices.length - 9));
					const start = Math.max(0, Math.min(selected - Math.floor(size / 2), rows.length - size));
					return [
						theme.fg("accent", title),
						...renderTable(width, start, size, selected, theme),
						...(rows.length ? [theme.fg("muted", `${selected + 1}/${rows.length} · ←→ Browse · i Inspect${target >= 0 ? ` · * Approval target: ${target + 1}` : ""}`)] : []),
						...notices.map((line) => theme.fg("muted", line)),
						"",
						...choices.map((choice, index) => index === action ? theme.fg("accent", `→ ${actions[choice]}`) : `  ${actions[choice]}`),
						theme.fg("muted", "↑↓ Choose action · Enter Select · Esc Cancel"),
					].map((line) => clip(line, width));
				},
				handleInput(data) {
					if (inspecting) return;
					if (matchesKey(data, "i") && rows[selected]) {
						inspecting = true;
						void inspectTui(ctx.ui, rows[selected]!, selected, rows.length).then(() => {
							inspecting = false;
						}, () => done(undefined));
						return;
					}
					if (matchesKey(data, "left")) selected = Math.max(0, selected - 1);
					else if (matchesKey(data, "right")) selected = Math.max(0, Math.min(rows.length - 1, selected + 1));
					else if (keys.matches(data, "tui.select.up") || data === "k") action = Math.max(0, action - 1);
					else if (keys.matches(data, "tui.select.down") || data === "j") action = Math.min(choices.length - 1, action + 1);
					else if (keys.matches(data, "tui.select.confirm") || data === "\n") return done(choices[action]);
					else if (keys.matches(data, "tui.select.cancel")) return done(undefined);
					else if (keys.matches(data, "app.tools.expand")) ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded());
					else return;
					tui.requestRender();
				},
			};
		}, { blocked });
	}

	const inspect = "Inspect command…";
	const back = "Back to approval";
	const labels = choices.map((action) => actions[action]);
	const prompt = stripTerminalSequences([title, "", ...renderTable(120, 0, rows.length), "", ...notices].join("\n"));
	while (true) {
		const choice = await ctx.ui.select(prompt, rows.length ? [...labels, inspect] : labels, permission);
		if (choice !== inspect) return choices.find((action) => actions[action] === choice);
		const items = rows.map((row, index) => `${index + 1}. ${stripTerminalSequences(clip(literalControls(formatDisplayedBashCommand(row)), 75))}`);
		const selection = rows.length === 1 ? items[0] : await ctx.ui.select("Inspect which command?", [...items, back], permission);
		const index = selection === undefined ? -1 : items.indexOf(selection);
		const row = rows[index];
		if (row) await ctx.ui.select(detail(row, index, rows.length), [back], permission);
	}
}
