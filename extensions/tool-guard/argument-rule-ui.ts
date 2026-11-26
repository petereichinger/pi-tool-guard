import { compileBashArgumentRule, type BashArgumentCandidate, type BashArgumentChoice } from "./bash-argument-rules.ts";
import type { BashDialogDecision, BashRuleScope } from "./types.ts";

type SelectOption = { blockedKind: "permission" };

type ArgumentRuleUI = {
	select(title: string, options: string[], optionsConfig: SelectOption): Promise<string | undefined>;
	editor(title: string, prefill: string): Promise<string | undefined>;
};

const permission = { blockedKind: "permission" } as const;

export async function editBashArgumentRule(
	ui: ArgumentRuleUI,
	command: string,
	candidates: readonly BashArgumentCandidate[],
	scopes: BashRuleScope[],
): Promise<BashDialogDecision | undefined> {
	const choices = new Map<number, BashArgumentChoice>();
	let scope: BashRuleScope = "session";
	const title = `Save Bash argument rule\n\nCommand: ${command}\n\nArguments not changed here stay exact.`;
	while (true) {
		const rows = candidates.map(({ argumentIndex, value }) => {
			const choice = choices.get(argumentIndex);
			const mode = choice?.kind === "number" ? "Any number" : choice?.pattern ?? "Exact";
			return `Argument ${argumentIndex + 1}: ${value}  [${mode}]`;
		});
		const scopeRow = `Scope: ${scope}`;
		const selected = await ui.select(title, [...rows, scopeRow, "Save & allow", "Cancel"], permission);
		if (!selected || selected === "Cancel") return undefined;
		if (selected === "Save & allow") {
			if (choices.size === 0) return { type: "save", scope, mode: "exact" };
			return { type: "save", scope, mode: "arguments", source: compileBashArgumentRule(command, candidates, choices) };
		}
		if (selected === scopeRow) {
			const nextScope = await ui.select(`Save Bash argument rule scope\n\nCommand: ${command}`, scopes, permission);
			const availableScope = scopes.find((candidate) => candidate === nextScope);
			if (availableScope) scope = availableScope;
			continue;
		}
		const candidate = candidates[rows.indexOf(selected)];
		if (!candidate) return undefined;
		const variableMode = candidate.kind === "number" ? "Any number" : "Path pattern…";
		const mode = await ui.select(`Argument ${candidate.argumentIndex + 1}: ${candidate.value}`, ["Exact", variableMode, "Back"], permission);
		if (mode === "Exact") choices.delete(candidate.argumentIndex);
		if (mode !== variableMode) continue;
		if (candidate.kind === "number") {
			choices.set(candidate.argumentIndex, { kind: "number" });
			continue;
		}
		const previous = choices.get(candidate.argumentIndex);
		let prefill = previous?.kind === "path" ? previous.pattern : "<anypath>";
		let error = "";
		while (true) {
			const pattern = await ui.editor(
				`Edit Bash path pattern\n\nOriginal: ${candidate.value}\n<anypath> matches a relative path, including subfolders.\nExample: docs/<anypath>.md${error ? `\n\n${error}` : ""}`,
				prefill,
			);
			if (pattern === undefined) break;
			const choice = { kind: "path", pattern } as const;
			try {
				compileBashArgumentRule(command, candidates, new Map([[candidate.argumentIndex, choice]]));
				choices.set(candidate.argumentIndex, choice);
				break;
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
				prefill = pattern;
			}
		}
	}
}
