import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { suggestBashMigration } from "./bash-migration-advisor.ts";
import { proposeExactLegacyRule } from "./bash-rule-migration.ts";
import { literalControls } from "./rule-editor-tui.ts";
import type { LegacyBashRule, StoredBashRule } from "./types.ts";

type Proposal = { automatic: StoredBashRule | undefined; replacement: StoredBashRule | undefined; changedExamples: string[]; ai: boolean; reviewed: boolean };
type ReviewAction = { type: "rule"; index: number } | { type: "apply" };
type ReviewCursor = { index: number; detail: boolean };
const json = (value: unknown) => JSON.stringify(value, null, 2);
const ruleName = (rule: LegacyBashRule) => `${rule.list === "allow" ? "Allow" : "Deny"} #${rule.index + 1}`;

function review(ctx: ExtensionCommandContext, scope: string, legacy: LegacyBashRule[], proposals: Proposal[], cursor: ReviewCursor) {
	return ctx.ui.custom<ReviewAction | undefined>((tui, theme, keys, done) => {
		let scroll = 0;
		let maxScroll = 0;
		return {
			invalidate() {},
			render(width) {
				if (width < 1) return [];
				const size = Math.max(1, Math.min(16, tui.terminal.rows - 6));
				const lines = [theme.fg("accent", `Bash migration · ${scope}`)];
				const rule = legacy[cursor.index];
				const proposal = proposals[cursor.index];
				if (cursor.detail && rule && proposal) {
					const body = [ruleName(rule), "Before (inactive legacy rule):", json(rule.entry),
						proposal.replacement === undefined ? "After: REMOVE rule" : `After:\n${json(proposal.replacement)}`,
						...(proposal.replacement === undefined ? [] : proposal.ai
							? ["AI proposal: equivalence is not guaranteed. Matching may widen or narrow.",
								"AI-reported changed examples (not an equivalence proof):", ...proposal.changedExamples]
							: ["Exact invocation matches the executable and arguments, not quote spelling or literal 2>&1."]),
					].flatMap((line) => line.split("\n").flatMap((part) => wrapTextWithAnsi(literalControls(part), width)));
					maxScroll = Math.max(0, body.length - size);
					scroll = Math.min(scroll, maxScroll);
					lines.push(...body.slice(scroll, scroll + size));
					lines.push(theme.fg("dim", "Enter Rule actions · ↑/↓ Scroll · Esc Back"));
				} else {
					lines.push("Review every rule before applying this scope. Cancel writes nothing.");
					const rows = legacy.map((entry, index) => {
						const draft = proposals[index]!;
						return `${ruleName(entry)} · ${draft.replacement === undefined ? "REMOVE" : "Replace"} · ${draft.reviewed ? "Reviewed" : "Review required"}`;
					});
					rows.push(`Apply ${scope} migration${proposals.every((draft) => draft.reviewed) ? "" : " (review all rules first)"}`);
					const start = Math.max(0, Math.min(cursor.index - Math.floor(size / 2), rows.length - size));
					lines.push(...rows.slice(start, start + size).map((label, index) => `${start + index === cursor.index ? "> " : "  "}${label}`));
					lines.push(theme.fg("dim", "↑/↓ Select · Enter Review / Apply · Esc Cancel"));
				}
				return lines.map((line) => truncateToWidth(line, width));
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) {
					if (!cursor.detail) return done(undefined);
					cursor.detail = false;
				} else if (keys.matches(data, "tui.select.confirm")) {
					if (cursor.index === legacy.length) {
						if (proposals.every((proposal) => proposal.reviewed)) return done({ type: "apply" });
					} else if (cursor.detail) return done({ type: "rule", index: cursor.index });
					else {
						cursor.detail = true;
						proposals[cursor.index]!.reviewed = true;
						scroll = 0;
					}
				} else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
					const direction = keys.matches(data, "tui.select.up") ? -1 : 1;
					if (cursor.detail) scroll = Math.max(0, Math.min(scroll + direction, maxScroll));
					else cursor.index = Math.max(0, Math.min(cursor.index + direction, legacy.length));
				} else return;
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "question", message: `Review ${scope} Bash migration` } });
}

export async function reviewBashMigration(
	ctx: ExtensionCommandContext,
	scope: string,
	legacy: LegacyBashRule[],
	apply: (replacements: (StoredBashRule | undefined)[]) => void | Promise<void>,
): Promise<void> {
	if (!legacy.length || !ctx.hasUI) return;
	const proposals = await Promise.all(legacy.map(async (rule): Promise<Proposal> => {
		const automatic = await proposeExactLegacyRule(rule);
		return { automatic, replacement: automatic, changedExamples: [], ai: false, reviewed: false };
	}));
	const cursor: ReviewCursor = { index: 0, detail: false };
	while (true) {
		const action = await review(ctx, scope, legacy, proposals, cursor);
		if (!action) return;
		if (action.type === "apply") {
			const removedDenies = legacy.filter((rule, index) => rule.list === "deny" && proposals[index]!.replacement === undefined);
			if (removedDenies.length && !await ctx.ui.confirm("Remove legacy Bash denies?", [
				`${scope}: ${removedDenies.length} deny rule(s) will be removed. Removing a deny may let a matching allow take effect.`,
				...removedDenies.map((rule) => `${ruleName(rule)}: ${json(rule.entry)}`),
			].map(literalControls).join("\n"))) continue;
			if (!await ctx.ui.confirm(`Apply ${scope} Bash migration?`, "Apply all reviewed replacements and removals in this scope only?")) continue;
			await apply(proposals.map((proposal) => proposal.replacement));
			ctx.ui.notify(`Applied ${scope} Bash migration.`, "info");
			return;
		}
		const rule = legacy[action.index]!;
		const proposal = proposals[action.index]!;
		const choice = await ctx.ui.select(`${scope} · ${ruleName(rule)}`, [
			"Suggest with AI (send this rule to the current model)", "Remove rule", "Restore automatic proposal", "Back",
		]);
		if (choice === "Suggest with AI (send this rule to the current model)") {
			try {
				const suggestion = await suggestBashMigration(ctx, rule.source, rule.list);
				if (!suggestion) continue;
				proposal.replacement = suggestion.entry;
				proposal.changedExamples = suggestion.changedExamples;
				proposal.ai = true;
			} catch (error) {
				ctx.ui.notify(literalControls(`Could not suggest migration: ${error instanceof Error ? error.message : String(error)}`), "error");
				continue;
			}
		} else if (choice === "Remove rule") {
			proposal.replacement = undefined;
			proposal.changedExamples = [];
			proposal.ai = false;
		} else if (choice === "Restore automatic proposal") {
			proposal.replacement = proposal.automatic;
			proposal.changedExamples = [];
			proposal.ai = false;
		} else continue;
		proposal.reviewed = false;
		cursor.detail = false;
	}
}
