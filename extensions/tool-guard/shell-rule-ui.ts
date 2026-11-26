import { createBashArgumentPattern, type BashArgumentChoice, type BashLiteralCommand } from "./bash-argument-rules.ts";
import { escapeRegExp } from "./regex.ts";
import { exactRuleSource } from "./rule-utils.ts";
import type { BashDialogDecision, BashRuleScope } from "./types.ts";

const permission = { blockedKind: "permission" } as const;
const fullRegex = "Advanced: Full-command regex…";
const saveBatch = "Allow all pending for this session (exact commands)";

type ShellRuleUI = {
	select(title: string, options: string[], config: typeof permission): Promise<string | undefined>;
	editor(title: string, prefill: string): Promise<string | undefined>;
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function displayRegex(source: string): string {
	return `/${source.replaceAll("\n", "\\n").replaceAll("\r", "\\r")}/`;
}

async function editPattern(ui: ShellRuleUI, title: string, prefill: string, validate: (value: string) => void): Promise<string | undefined> {
	let error: string | undefined;
	while (true) {
		const input = await ui.editor(error ? `${title}\n\n${error}` : title, prefill);
		if (input === undefined) return undefined;
		try {
			validate(input);
			return input;
		} catch (cause) {
			error = errorMessage(cause);
			prefill = input;
		}
	}
}

export async function editShellAllowRule(
	ui: ShellRuleUI,
	shellLabel: string,
	command: string,
	literal: BashLiteralCommand | undefined,
	scopes: BashRuleScope[],
	canSaveBatch: boolean,
): Promise<BashDialogDecision | undefined> {
	const choices = new Map<number, BashArgumentChoice>();
	let scope: BashRuleScope = "session";
	let commandRegex: string | undefined;
	let draftRegex = exactRuleSource(command);
	const heading = `Save ${shellLabel} allow rule\n\nCommand: ${command}`;
	const argumentHint = literal ? `Executable: ${literal.executable} (fixed)`
		: "No editable Bash arguments. You can save the exact command or use a full-command regex.";

	while (true) {
		const rows = commandRegex === undefined ? literal?.arguments.map(({ raw }, index) => {
			const choice = choices.get(index);
			const mode = choice?.kind === "number" ? "Any number"
				: choice?.kind === "path" ? choice.pattern
				: choice?.kind === "regex" ? `Regex: ${displayRegex(choice.source)}` : "Exact";
			return `Argument ${index + 1}: ${raw}  [${mode}]`;
		}) ?? [] : [];
		const scopeRow = `Scope: ${scope}`;
		const regexRow = commandRegex === undefined ? fullRegex : `Full-command regex: ${displayRegex(commandRegex)}`;
		const useExact = literal ? "Use argument rules" : "Use exact command";
		const hint = commandRegex === undefined ? argumentHint : "This regex applies to the complete command text.";
		const selected = await ui.select(`${heading}\n\n${hint}`, [
			...rows,
			...(commandRegex !== undefined ? [regexRow, useExact] : []),
			scopeRow, "Save & allow",
			...(commandRegex === undefined ? [regexRow] : []),
			...(canSaveBatch ? [saveBatch] : []),
			"Cancel",
		], permission);
		if (!selected || selected === "Cancel") return undefined;
		if (selected === saveBatch && canSaveBatch) return { type: "allow-session" };
		if (selected === "Save & allow") {
			if (commandRegex !== undefined) return { type: "save", scope, mode: "regex", source: commandRegex };
			if (!literal || choices.size === 0) return { type: "save", scope, mode: "exact" };
			return { type: "save", scope, mode: "arguments", pattern: createBashArgumentPattern(literal, choices) };
		}
		if (selected === scopeRow) {
			const next = await ui.select(`Save ${shellLabel} allow rule scope\n\nCommand: ${command}`, scopes, permission);
			scope = scopes.find((item) => item === next) ?? scope;
			continue;
		}
		if (selected === useExact) {
			commandRegex = undefined;
			continue;
		}
		if (selected === regexRow) {
			const source = await editPattern(ui, `${shellLabel} full-command regex\n\nCommand: ${command}`, draftRegex, (input) => {
				if (!input.trim()) throw new Error("Enter a regex that matches the current command.");
				if (!new RegExp(input).test(command)) throw new Error("The regex must match the current command.");
			});
			if (source !== undefined) commandRegex = draftRegex = source;
			continue;
		}

		const index = rows.indexOf(selected);
		const argument = literal?.arguments[index];
		if (!literal || !argument) return undefined;
		const mode = await ui.select(`Argument ${index + 1}: ${argument.raw}`, [
			"Exact",
			...(argument.kind === "number" ? ["Any number"] : []),
			...(argument.kind === "path" ? ["Path pattern…"] : []),
			"Custom regex…",
			"Back",
		], permission);
		if (mode === "Exact") choices.delete(index);
		if (mode === "Any number" && argument.kind === "number") choices.set(index, { kind: "number" });
		if (mode !== "Custom regex…" && (mode !== "Path pattern…" || argument.kind !== "path")) continue;

		const previous = choices.get(index);
		const path = mode === "Path pattern…";
		const prefill = path ? (previous?.kind === "path" ? previous.pattern : "<anypath>")
			: (previous?.kind === "regex" ? previous.source : escapeRegExp(argument.value));
		const patternHeading = path ? "Edit Bash path pattern" : `Custom regex · Argument ${index + 1}`;
		const patternHint = path ? "<anypath> matches a relative path, including subfolders. Example: docs/<anypath>.md"
			: "Matches the entire argument value. No ^ or $ needed.";
		const toChoice = (input: string): BashArgumentChoice => path ? { kind: "path", pattern: input } : { kind: "regex", source: input };
		const pattern = await editPattern(ui, `${patternHeading}\n\nOriginal: ${argument.value}\n${patternHint}`, prefill, (input) => {
			createBashArgumentPattern(literal, new Map([[index, toChoice(input)]]));
		});
		if (pattern !== undefined) choices.set(index, toChoice(pattern));
	}
}
