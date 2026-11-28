import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey } from "@earendil-works/pi-tui";
import { scopeLabels } from "./rule-utils.ts";
import type { BashRuleScope } from "./types.ts";

type Theme = ExtensionContext["ui"]["theme"];
const scopeOrder = ["global", "directory", "repo", "session"] as const;

export function literalControls(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (char) => {
		const code = char.charCodeAt(0);
		return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16)}`;
	});
}

export function renderRuleChoices<T>(theme: Theme, values: readonly T[], selected: T, label: (value: T) => string, available: readonly T[] = values): string {
	return values.map((value) => theme.fg(value === selected ? "accent" : available.includes(value) ? "text" : "dim", `[${label(value)}]`)).join(" ");
}

export function createRuleScopeControl(scopes: readonly BashRuleScope[], initial: BashRuleScope = "session") {
	const allowed = scopeOrder.filter((scope) => scopes.includes(scope));
	if (!allowed.length) allowed.push("session");
	let index = Math.max(0, allowed.indexOf(initial));
	return {
		current: () => allowed[index]!,
		handleInput(data: string): boolean {
			const backward = matchesKey(data, "shift+tab");
			if (!backward && !matchesKey(data, "tab")) return false;
			index = (index + (backward ? -1 : 1) + allowed.length) % allowed.length;
			return true;
		},
		render(theme: Theme): string {
			return `  Scope   ${renderRuleChoices(theme, scopeOrder, allowed[index]!, (scope) => scopeLabels[scope], allowed)}`;
		},
	};
}

export function createRuleField(label: string, prefill: string): Input {
	const input = new Input({ prompt: `> ${label}: ` });
	input.setValue(literalControls(prefill));
	return input;
}

export function handleRuleFieldInput(input: Input, data: string): void {
	input.handleInput(data);
	const value = input.getValue();
	const plain = literalControls(value);
	if (value !== plain) input.setValue(plain);
}
