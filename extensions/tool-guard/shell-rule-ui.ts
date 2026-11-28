import { createBashArgumentPattern, createBashGroupedArgumentPattern, type BashArgument, type BashArgumentChoice, type BashArgumentCommand, type BashArgumentPattern } from "./bash-argument-rules.ts";
import { canMakeFlagOptional } from "./bash-argument-groups.ts";
import { suggestArgumentSets } from "./bash-argument-sets.ts";
import { recognizeGhGraphqlRequest } from "./gh-graphql-rule.ts";
import { escapeRegExp } from "./regex.ts";
import { exactRuleSource, updateRuleLabel } from "./rule-utils.ts";
import { createShellRuleUpdateDraft } from "./shell-rule-update.ts";
import type { BashDialogDecision, BashRuleScope, BashSetUpdate } from "./types.ts";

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

function argumentLabel(choice?: BashArgumentChoice): string {
	if (choice?.kind === "number") return "Any number";
	if (choice?.kind === "set") return "Approved set";
	if (choice?.kind === "path") return choice.pattern;
	if (choice?.kind === "regex") return `Regex: ${displayRegex(choice.source)}`;
	if (choice?.kind === "expansion-regex") return `Expansion regex: ${displayRegex(choice.source)}`;
	return "Exact";
}

async function editArgument(
	ui: ShellRuleUI, argument: BashArgument, index: number, previous: BashArgumentChoice | undefined,
	set: BashArgumentChoice | undefined, validate: (choice: BashArgumentChoice) => void, replaceExact = false, optionalFlag = false,
): Promise<BashArgumentChoice | "optional-flag" | null | undefined> {
	const exact = replaceExact ? `Replace exact value with ${argument.raw}` : "Exact";
	const mode = await ui.select(`Argument ${index + 1}: ${argument.raw}`, [
		exact, ...(set ? ["Approved set (any order)"] : []), ...(optionalFlag ? ["Make flag optional"] : []),
		...(argument.kind === "number" ? ["Any number"] : []),
		...(argument.kind === "path" ? ["Path pattern…"] : []), "Custom regex…", "Back",
	], permission);
	if (mode === exact) return null;
	if (mode === "Make flag optional" && optionalFlag) return "optional-flag";
	if (mode === "Approved set (any order)") return set;
	if (mode === "Any number" && argument.kind === "number") return { kind: "number" };
	if (mode !== "Custom regex…" && (mode !== "Path pattern…" || argument.kind !== "path")) return undefined;
	const path = mode === "Path pattern…";
	const regexKind = argument.kind === "expansion" ? "expansion-regex" : "regex";
	const prefill = path ? (previous?.kind === "path" ? previous.pattern : "<anypath>")
		: (previous?.kind === regexKind ? previous.source : escapeRegExp(argument.value));
	const heading = path ? "Edit Bash path pattern" : `Custom regex · Argument ${index + 1}`;
	const hint = path ? "<anypath> matches a relative path, including subfolders. Example: docs/<anypath>.md"
		: regexKind === "expansion-regex" ? "Matches the complete shell spelling, including quotes, not the expanded value. No ^ or $ needed."
		: "Matches the entire argument value. No ^ or $ needed.";
	const toChoice = (input: string): BashArgumentChoice => path ? { kind: "path", pattern: input } : { kind: regexKind, source: input };
	const pattern = await editPattern(ui, `${heading}\n\nOriginal: ${argument.value}\n${hint}`, prefill, (input) => validate(toChoice(input)));
	return pattern === undefined ? undefined : toChoice(pattern);
}

export async function editShellAllowRule(
	ui: ShellRuleUI,
	shellLabel: string,
	command: string,
	parsed: BashArgumentCommand | undefined,
	scopes: BashRuleScope[],
	canSaveBatch: boolean,
	setUpdate?: BashSetUpdate,
): Promise<BashDialogDecision | undefined> {
	if (setUpdate && parsed) {
		const draft = createShellRuleUpdateDraft(setUpdate, parsed);
		type Entry = BashArgumentPattern["arguments"][number];
		let scope = setUpdate.scope;
		const additions = setUpdate.additions.map(({ argument, values }) => `${argument}: add ${values.join(", ")}`);
		while (true) {
			const action = updateRuleLabel(setUpdate.scope, scope);
			const scopeRow = `Scope: ${scope}`;
			const title = [`Save ${shellLabel} allow rule`, "", `Command: ${command}`, "", ...additions,
				...(setUpdate.scope === scope ? [] : ["", "Moves the entire rule, including previously approved values."]),
				...(draft.changed() ? ["Edited conditions apply to all approved values."] : []),
				...(setUpdate.mismatch && !draft.ready() ? [`PR number: ${setUpdate.mismatch.previous} → ${setUpdate.mismatch.current}. Resolve the mismatch before updating.`] : []),
			].join("\n");
			const rows = new Map([...draft.byArgument()].filter(([, binding]) => binding.editable).map(([index, binding]) => {
				const { entry, end } = binding;
				const label = entry.kind === "group" ? `Group ${index + 1}: ${parsed.arguments.slice(index, end).map(({ raw }) => raw).join(" ")}${entry.min === 0 ? "  [Optional]" : ""}` :
					`Argument ${index + 1}: ${parsed.arguments[index]!.raw}  [${argumentLabel(entry.kind === "exact" ? undefined : entry)}]`;
				return [label, binding] as const;
			}));
			const selected = await ui.select(title, [...(draft.ready() ? [action] : []), ...rows.keys(), scopeRow, "Cancel"], permission);
			if (draft.ready() && selected === action) return draft.decision(scope);
			if (selected === scopeRow) {
				const next = await ui.select(`Save ${shellLabel} allow rule scope`, scopes, permission);
				scope = scopes.find((candidate) => candidate === next) ?? scope;
				continue;
			}
			const binding = selected ? rows.get(selected) : undefined;
			if (!binding) return undefined;
			const { entry, index, start, end } = binding;
			const args = parsed.arguments.slice(start, end);
			if (entry.kind !== "group") {
				const replacement = (choice: BashArgumentChoice | null): Entry[] => [choice ?? { kind: "exact", raw: args[0]!.raw }];
				const choice = await editArgument(ui, args[0]!, start, entry.kind === "exact" ? undefined : entry, undefined,
					(value) => draft.validate(index, replacement(value)), setUpdate.mismatch?.index === start && !draft.ready());
				if (choice !== undefined && choice !== "optional-flag") draft.replace(index, replacement(choice));
				continue;
			}
			const last = entry.items.at(-1)!;
			const first = entry.items[0];
			const canEditValue = last.kind !== "exact" && (entry.items.length === 1 || (entry.items.length === 2 && first.kind === "exact" && first.raw.startsWith("-")));
			const optionalMode = entry.min === 0 ? "Make group required" : "Make group optional";
			const mode = await ui.select(selected!, ["Keep exact list", ...(canEditValue ? ["Custom value regex…"] : []), optionalMode, "Back"], permission);
			if (mode === optionalMode) {
				const { min, ...base } = entry;
				draft.replace(index, [min === 0 ? base : { ...base, min: 0 }]);
			}
			if (mode === "Keep exact list") {
				const items = args.map(({ raw }) => ({ kind: "exact", raw } as const));
				draft.replace(index, entry.min === 0 ? [{ kind: "group", items, min: 0, max: 1 }] : items);
			}
			if (mode === "Custom value regex…" && canEditValue) {
				const replacement = (source: string): Entry[] => [{ ...entry, items: [...entry.items.slice(0, -1),
					last.kind === "attached-option" ? { ...last, source } : { kind: "regex", source }] }];
				const values = (entry.items.length === 2 ? args.filter((_, i) => i % 2 === 1) : args).map(({ value }) =>
					last.kind === "attached-option" ? value.slice(last.name.length + 1) : value);
				const prefill = last.kind === "regex" || last.kind === "attached-option" ? last.source : [...new Set(values.map(escapeRegExp))].join("|");
				const source = await editPattern(ui, "Matches each complete group value", prefill, (value) => draft.validate(index, replacement(value)));
				if (source !== undefined) draft.replace(index, replacement(source));
			}
		}
	}
	const graphql = recognizeGhGraphqlRequest(parsed);
	let anyPrNumber = false;
	const sets = parsed ? suggestArgumentSets(parsed) : new Map();
	const choices = new Map<number, BashArgumentChoice>(sets);
	const optionalFlags = new Set<number>();
	const setChoice = (index: number, choice: BashArgumentChoice) => {
		if (choice.kind === "set") choices.delete(index - 1);
		if (choices.get(index + 1)?.kind === "set") choices.delete(index + 1);
		choices.set(index, choice);
	};
	let scope: BashRuleScope = "session";
	let commandRegex: string | undefined;
	let draftRegex = exactRuleSource(command);
	const heading = `Save ${shellLabel} allow rule\n\nCommand: ${command}`;
	const argumentHint = parsed ? `Executable: ${parsed.executable} (fixed)`
		: "No editable Bash arguments. You can save the exact command or use a full-command regex.";

	while (true) {
		const numberRow = graphql && `PR variable: number=${graphql.number} (Int)  [${anyPrNumber ? "Any number" : "Exact"}]`;
		const rows = commandRegex !== undefined ? [] : graphql ? [
			`Host: ${graphql.host}  [Exact]`, `Repository: ${graphql.owner}/${graphql.repo}  [Exact]`,
			`Query: ${graphql.query}  [Exact]`, numberRow!,
		] : (parsed?.arguments.map(({ raw }, index) =>
			`Argument ${index + 1}: ${raw}  [${optionalFlags.has(index) ? "Optional · Exact" : argumentLabel(choices.get(index))}]`) ?? []);
		const scopeRow = `Scope: ${scope}`;
		const regexRow = commandRegex === undefined ? fullRegex : `Full-command regex: ${displayRegex(commandRegex)}`;
		const useExact = parsed ? "Use argument rules" : "Use exact command";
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
			if (graphql) return { type: "save", scope, mode: "graphql", pattern: { ...graphql, number: anyPrNumber ? null : graphql.number } };
			if (parsed && optionalFlags.size) {
				const groups = [...optionalFlags].map((start) => ({ start, end: start + 1, min: 0, max: 1,
					items: [{ kind: "exact", raw: parsed.arguments[start].raw }] } as const));
				return { type: "save", scope, mode: "arguments", pattern: createBashGroupedArgumentPattern(parsed, choices, groups) };
			}
			if (!parsed || choices.size === 0) return { type: "save", scope, mode: "exact" };
			return { type: "save", scope, mode: "arguments", pattern: createBashArgumentPattern(parsed, choices) };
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

		if (graphql) {
			if (selected === numberRow) {
				const mode = await ui.select(numberRow, ["Exact", "Any number", "Back"], permission);
				if (mode === "Exact" || mode === "Any number") anyPrNumber = mode === "Any number";
			}
			continue;
		}
		const index = rows.indexOf(selected);
		const argument = parsed?.arguments[index];
		if (!parsed || !argument) return undefined;
		const choice = await editArgument(ui, argument, index, choices.get(index), sets.get(index),
			(value) => { createBashArgumentPattern(parsed, new Map([[index, value]])); }, false,
			!sets.has(index) && !sets.has(index + 1) && canMakeFlagOptional(parsed, index));
		if (choice !== undefined) optionalFlags.delete(index);
		if (choice === null || choice === "optional-flag") choices.delete(index);
		if (choice === "optional-flag") optionalFlags.add(index);
		else if (choice) setChoice(index, choice);
	}
}
