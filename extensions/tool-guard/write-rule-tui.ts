import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { createRuleField, createRuleScopeControl, handleRuleFieldInput, literalControls, renderRuleChoices } from "./rule-editor-tui.ts";
import type { BashRuleScope, StoredWritePathRule } from "./types.ts";
import { compileWritePathRule, exactWriteGlob, exactWriteRegex, matchesWritePathRule } from "./write-path-rules.ts";

type Decision = { scope: BashRuleScope; rule: StoredWritePathRule } | undefined;
type MatchMode = "glob" | "regex";

export async function editWriteAllowRuleTui(
	ui: Pick<ExtensionContext["ui"], "custom">,
	targetReal: string,
	scopes: BashRuleScope[],
	sessionNote?: string,
): Promise<Decision> {
	if (!scopes.length) return undefined;
	return ui.custom<Decision>((tui, theme, keys, done) => {
		const scope = createRuleScopeControl(scopes, "session");
		const drafts = { glob: createRuleField("Pattern", exactWriteGlob(targetReal)), regex: createRuleField("Pattern", exactWriteRegex(targetReal)) };
		let mode: MatchMode = "glob";
		let selected = 0;
		let focused = false;
		const input = () => drafts[mode];
		const syncFocus = () => {
			for (const name of ["glob", "regex"] as const) drafts[name].focused = focused && selected === 1 && mode === name;
		};
		function validation(): { rule?: StoredWritePathRule; error?: string } {
			try {
				const pattern = input().getValue();
				if (!pattern.trim()) return { error: "Enter a pattern." };
				const rule: StoredWritePathRule = { kind: mode, pattern };
				const compiled = compileWritePathRule(rule, scope.current());
				if (!matchesWritePathRule(compiled, targetReal)) return { error: "The pattern must match the requested path." };
				return { rule };
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) };
			}
		}
		function save(): void {
			const { rule } = validation();
			if (rule) done({ scope: scope.current(), rule });
		}
		return {
			get focused() { return focused; },
			set focused(value: boolean) { focused = value; syncFocus(); },
			invalidate() { drafts.glob.invalidate(); drafts.regex.invalidate(); },
			render(width) {
				syncFocus();
				const check = validation();
				const match = renderRuleChoices<MatchMode>(theme, ["glob", "regex"], mode, (value) => value === "glob" ? "Glob" : "Regex");
				const lines = [
					theme.fg("accent", "Save write allow rule"),
					theme.fg("muted", literalControls(targetReal)),
					"",
					scope.render(theme),
					...(sessionNote && scope.current() === "session" ? [theme.fg("muted", sessionNote)] : []),
					"",
					`${selected === 0 ? "> " : "  "}Match ${match}`,
					...(selected === 1 ? input().render(Math.max(1, width)) : [`  Pattern: ${literalControls(input().getValue())}`]),
					check.error ? theme.fg("error", literalControls(check.error)) : theme.fg("success", "Matches the requested path."),
					"",
					theme.fg(check.rule ? selected === 2 ? "accent" : "text" : "muted", `${selected === 2 ? "> " : "  "}Save & allow`),
					theme.fg(selected === 3 ? "accent" : "text", `${selected === 3 ? "> " : "  "}Cancel`),
					"",
					theme.fg("muted", "↑/↓ move · ←/→ match type · Tab/Shift+Tab scope · Enter select · Esc back"),
				];
				return lines.map((line) => truncateToWidth(line, Math.max(0, width)));
			},
			handleInput(data) {
				if (scope.handleInput(data)) {
					tui.requestRender();
					return;
				}
				if (keys.matches(data, "tui.select.cancel")) {
					done(undefined);
					return;
				}
				if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
					selected = (selected + (keys.matches(data, "tui.select.down") ? 1 : -1) + 4) % 4;
				} else if (selected === 0 && (matchesKey(data, "left") || matchesKey(data, "right"))) {
					mode = mode === "glob" ? "regex" : "glob";
				} else if (keys.matches(data, "tui.select.confirm")) {
					if (selected === 2) save();
					else if (selected === 3) done(undefined);
					else selected++;
				} else if (selected === 1) handleRuleFieldInput(input(), data);
				else return;
				syncFocus();
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "permission", message: "Review write allow rule" } });
}
