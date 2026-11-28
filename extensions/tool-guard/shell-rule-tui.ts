import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createBashArgumentPattern, createBashGroupedArgumentPattern,
	type BashArgumentChoice, type BashArgumentCommand, type BashArgumentPattern, type BashGroupItem,
} from "./bash-argument-rules.ts";
import { canMakeFlagOptional, directoryValueSource, isPathOption, pathShapeSource, suggestedGroups, urlShapeSource, type Group } from "./bash-argument-groups.ts";
import { suggestArgumentSets } from "./bash-argument-sets.ts";
import { recognizeGhGraphqlRequest } from "./gh-graphql-rule.ts";
import { escapeRegExp, fullMatchRegex } from "./regex.ts";
import { exactRuleSource, scopeLabels, updateRuleLabel } from "./rule-utils.ts";
import { createShellRuleUpdateDraft } from "./shell-rule-update.ts";
import type { BashDialogDecision, BashRuleScope, BashSetUpdate } from "./types.ts";

type Rule = BashDialogDecision | undefined;
type Row = { label: string; select?: () => void; match?: { mode: string; exact: boolean }; group?: Group; argument?: number };
type Menu = { title?: string; detail?: string; rows: () => Row[]; selected: number };
type Field = { label: string; input: Input };
type Form = { title: string; hint: string; fields: Field[]; selected: number; validate: () => string | void; apply: () => void };
type GroupEntry = Extract<Entry, { kind: "group" }>;
type GroupDraft = Omit<GroupEntry, "kind"> & { label: string };
const groupMode = (label: string, min?: 0) => min === 0 ? `Optional · ${label}` : label;
type Entry = BashArgumentPattern["arguments"][number];

const groupPresets = {
	path: { action: "Match paths", label: "Any path", source: pathShapeSource },
	number: { action: "Match numbers", label: "Any number", source: "[0-9]+" },
	url: { action: "Match URLs", label: "Any URL", source: urlShapeSource },
	options: undefined,
	operands: undefined,
};

function groupPreset(parsed: BashArgumentCommand, group: Group) {
	if (group.option && isPathOption(parsed, group)) {
		const regex = fullMatchRegex(directoryValueSource);
		const values = parsed.arguments.slice(group.start, group.end).filter((_, index) => index % 2 === 1);
		if (values.every(({ value }) => regex.test(value))) {
			return { action: "Match paths", label: `${group.option.name} <path>`, source: directoryValueSource };
		}
	}
	return groupPresets[group.kind];
}

function groupItems(command: BashArgumentCommand, group: Group, choice: { kind: "regex"; source: string } | { kind: "wildcard" }): BashGroupItem[] {
	const { option } = group;
	if (option?.style === "attached") return [{ kind: "attached-option", name: option.name, source: choice.kind === "regex" ? choice.source : "[\\s\\S]*" }];
	if (option?.style === "separate") return [{ kind: "exact", raw: command.arguments[group.start]!.raw }, choice];
	return [choice];
}

const literalControls = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g,
	(char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);

function choiceLabel(choice: BashArgumentChoice | undefined): string {
	if (!choice) return "Exact";
	if (choice.kind === "number") return "Any number";
	if (choice.kind === "set") return "Approved set";
	if (choice.kind === "path") return choice.pattern;
	return `${choice.kind === "expansion-regex" ? "Shell spelling" : "Regex"}: /${choice.source}/`;
}

function groupFromEntry(range: { start: number; end: number }, entry: Extract<Entry, { kind: "group" }>): Group {
	const item = entry.items.at(-1)!;
	const flag = entry.items[0];
	if (item.kind === "attached-option") return { ...range, kind: "options", option: { style: "attached", name: item.name } };
	if (entry.items.length === 2 && flag.kind === "exact" && flag.raw.startsWith("-")) {
		return { ...range, kind: "options", option: { style: "separate", name: flag.raw } };
	}
	if (item.kind === "path" || item.kind === "number") return { ...range, kind: item.kind };
	if (item.kind === "regex") {
		const kind = (["path", "number", "url"] as const).find((type) => groupPresets[type].source === item.source);
		if (kind) return { ...range, kind };
	}
	return { ...range, kind: "operands" };
}

function entryLabel(entry?: Entry): string {
	if (!entry) return "Unchanged";
	if (entry.kind === "exact") return "Exact";
	if (entry.kind !== "group") return choiceLabel(entry);
	const item = entry.items.at(-1)!;
	const first = entry.items[0];
	if (item.kind === "wildcard") return "Wildcard";
	if (item.kind === "attached-option") return `${item.name}=/${item.source}/`;
	if (item.kind === "exact") return entry.max === 1 ? "Exact list" : "Repeated exact";
	if (item.kind === "regex") {
		const preset = Object.values(groupPresets).find((value) => value?.source === item.source);
		if (preset) return preset.label;
		if (item.source === directoryValueSource && first.kind === "exact") return `${first.raw} <path>`;
	}
	return choiceLabel(item);
}

export function editShellAllowRuleTui(
	ui: Pick<ExtensionContext["ui"], "custom">,
	shellLabel: string,
	command: string,
	parsed: BashArgumentCommand | undefined,
	scopes: BashRuleScope[],
	canSaveBatch: boolean,
	setUpdate?: BashSetUpdate,
): Promise<Rule> {
	return ui.custom<Rule>((tui, theme, keys, done) => {
		let scopeIndex = setUpdate ? Math.max(0, scopes.indexOf(setUpdate.scope)) : 0;
		const args = parsed?.arguments ?? [];
		const updateDraft = setUpdate && parsed ? createShellRuleUpdateDraft(setUpdate, parsed) : undefined;
		const graphql = setUpdate ? undefined : recognizeGhGraphqlRequest(parsed);
		let anyPrNumber = false;
		const detectedGroups = graphql ? [] : suggestedGroups(parsed);
		const setChoices = parsed && !setUpdate ? suggestArgumentSets(parsed) : new Map();
		const choices = new Map<number, BashArgumentChoice>(setChoices);
		const isSetPair = (index: number) => setChoices.has(index) || setChoices.has(index + 1);
		let groups = (setUpdate ? [] : detectedGroups).filter(({ start, end }) => !args.slice(start, end).some((_, offset) => isSetPair(start + offset)));
		const groupDrafts = new Map<Group, GroupDraft>();
		if (parsed) for (const group of groups) {
			const preset = groupPreset(parsed, group);
			if (!preset) continue;
			const items = groupItems(parsed, group, { kind: "regex", source: preset.source });
			groupDrafts.set(group, { label: preset.label, items });
		}
		let regex: string | undefined;
		let form: Form | undefined;
		let focused = false;
		const menus: Menu[] = [{ rows: mainRows, selected: 0 }];
		const menu = () => menus[menus.length - 1]!;
		const push = (title: string, rows: () => Row[], detail?: string) => menus.push({ title, detail, rows, selected: 0 });
		const back = () => { menus.pop(); };
		const main = () => { menus.length = 1; };
		const inArguments = () => menus.length === 1 && regex === undefined;
		const hasSaveShortcut = () => !form && inArguments() && (updateDraft ? updateDraft.ready() : args.length > 0);
		const row = (label: string, select: () => void): Row => ({ label, select });
		const currentScope = () => scopes[scopeIndex] ?? "session";
		const fixedPrefix = () => args[1]?.raw === "--" ? groups.find((group) => group.pathspecs && group.start === 2) : undefined;
		const overlaps = (a: Group, b: Group) => a.start < b.end && b.start < a.end;

		function save(): void {
			const scope = currentScope();
			if (updateDraft) done(updateDraft.decision(scope));
			else if (regex !== undefined) done({ type: "save", scope, mode: "regex", source: regex });
			else if (graphql) done({ type: "save", scope, mode: "graphql", pattern: { ...graphql, number: anyPrNumber ? null : graphql.number } });
			else if (parsed && (choices.size || groupDrafts.size)) {
				const pattern = groupDrafts.size
					? createBashGroupedArgumentPattern(parsed, choices, [...groupDrafts].map(([{ start, end }, { items, min, max }]) => ({ start, end, items, min, max })))
					: createBashArgumentPattern(parsed, choices);
				done({ type: "save", scope, mode: "arguments", pattern });
			} else done({ type: "save", scope, mode: "exact" });
		}

		function argumentRow(index: number, onChange?: () => void): Row {
			const choice = choices.get(index);
			const label = choice?.kind === "set" ? `${args[index - 1]!.raw} ${args[index]!.raw}` : args[index]!.raw;
			return { ...row(label, () => editArgument(index, onChange)), argument: index, match: { mode: choiceLabel(choice), exact: !choice } };
		}

		function groupPreview({ start, end }: Group): string {
			return args.slice(start, end).map(({ raw }) => raw).join(" ");
		}

		function mainRows(): Row[] {
			if (setUpdate && updateDraft) {
				const affected = new Map(setUpdate.additions.map((addition) => [addition.index, addition]));
				const bindings = updateDraft.byArgument();
				const rows: Row[] = [];
				for (let index = 0; index < args.length; index++) {
					const binding = bindings.get(index);
					if (bindings.get(index + 1)?.entry.kind === "set") continue;
					const entry = binding?.entry;
					const addition = affected.get(index);
					const isSet = entry?.kind === "set" || addition !== undefined;
					const label = args.slice(isSet ? index - 1 : index, binding?.end ?? index + 1).map(({ raw }) => raw).join(" ");
					let select: (() => void) | undefined;
					if (addition) select = () => push(label, () => [row("Back", back)], `Add: ${addition.values.join(", ")}`);
					else if (binding?.editable) {
						const argIndex = index;
						const replace = (entries: readonly Entry[]) => updateDraft.replace(binding.index, entries);
						const validate = (entries: readonly Entry[]) => updateDraft.validate(binding.index, entries);
						if (entry?.kind === "group") {
							const active = detectedGroups.find(({ start, end }) => start === binding.start && end === binding.end)
								?? groupFromEntry(binding, entry);
							select = () => editGroup(active, { entry, replace, validate });
						} else {
							const entries = (choice?: BashArgumentChoice): Entry[] => [choice ?? { kind: "exact", raw: args[argIndex]!.raw }];
							select = () => editArgument(argIndex, undefined, {
								previous: entry?.kind === "exact" ? undefined : entry,
								mismatch: setUpdate.mismatch?.index === argIndex && !updateDraft.ready(),
								replace: (choice) => replace(entries(choice)), validate: (choice) => validate(entries(choice)),
							});
						}
					}
					rows.push({ label, select, argument: index, match: { mode: isSet ? "Approved set" : groupMode(entryLabel(entry), entry?.kind === "group" ? entry.min : undefined), exact: !isSet && (!entry || entry.kind === "exact") } });
					if (binding) index = binding.end - 1;
				}
				const action = updateRuleLabel(setUpdate.scope, currentScope());
				rows.push(updateDraft.ready() ? row(`${action}  [Ctrl+Enter]`, save) : { label: `${action} (resolve mismatch first)` });
				return rows;
			}
			const rows: Row[] = [];
			if (regex !== undefined) rows.push(row(`Full-command regex: /${regex}/`, editRegex));
			else if (graphql) {
				const exact = { mode: "Exact", exact: true };
				rows.push(
					{ label: `Host: ${graphql.host}`, match: exact },
					{ label: `Repository: ${graphql.owner}/${graphql.repo}`, match: exact },
					{ ...row(`Query: ${graphql.query}`, () => push("Fixed GraphQL query", () => [row("Back", back)], graphql.query)), match: exact },
					{ ...row(`PR variable: number=${graphql.number} (Int)`, () => push("Match PR number", () => [
						row("Exact", () => { anyPrNumber = false; back(); }),
						row("Any number", () => { anyPrNumber = true; back(); }),
						row("Back", back),
					])), match: anyPrNumber ? { mode: "Any number", exact: false } : exact },
				);
			} else {
				const fixed = fixedPrefix();
				const groupsByStart = new Map(groups.map((group) => [group.start, group]));
				for (let i = 0; i < args.length; i++) {
					if (choices.get(i + 1)?.kind === "set" && !choices.has(i)) continue;
					const active = groupsByStart.get(i);
					if (!active && fixed && i < fixed.start && !choices.has(i)) continue;
					if (active) {
						const modified = args.slice(active.start, active.end).some((_, j) => choices.has(active.start + j));
						const draft = groupDrafts.get(active);
						const mode = groupMode(draft?.label ?? (modified ? "Edited list" : "Exact list"), draft?.min);
						rows.push({ ...row(groupPreview(active), () => editGroup(active)), group: active, match: { mode, exact: !draft && !modified } });
						i = active.end - 1;
					} else rows.push(argumentRow(i));
				}
			}
			rows.push(row(`${graphql || choices.size || groupDrafts.size || regex !== undefined ? "Save & allow" : "Save exact command"} · ${scopeLabels[currentScope()]}${hasSaveShortcut() ? "  [Ctrl+Enter]" : ""}`, save));
			rows.push(row("Advanced…", advanced));
			return rows;
		}

		if (setUpdate) {
			const rows = mainRows();
			menus[0]!.selected = setUpdate.mismatch ? Math.max(0, rows.findIndex(({ argument }) => argument === setUpdate.mismatch!.index)) : rows.length - 1;
		}

		function openForm(
			title: string, hint: string, values: [label: string, prefill: string][],
			validate: (values: string[]) => string | void, apply: (values: string[]) => void,
		): void {
			const fields = values.map(([label, prefill]) => {
				const input = new Input({ prompt: `> ${label}: ` });
				input.setValue(literalControls(prefill));
				return { label, input };
			});
			const read = () => fields.map(({ input }) => input.getValue());
			form = { title, hint, fields, selected: 0, validate: () => validate(read()), apply: () => apply(read()) };
		}

		function advanced(): void {
			push("Advanced", () => [
				row("Full-command regex…", editRegex),
				...(regex !== undefined ? [row(parsed ? "Use argument rules" : "Use exact command", () => { regex = undefined; main(); })] : []),
				...(!graphql && regex === undefined && (args.length >= 2 || groups.length) ? [row("Change argument groups…", changeGroups)] : []),
				...(regex === undefined && fixedPrefix() ? [row("Edit fixed prefix…", () => {
					push("Command prefix", () => [...args.slice(0, fixedPrefix()!.start).map((_, i) => argumentRow(i)), row("Back", back)]);
				})] : []),
				...(canSaveBatch ? [row("Allow all pending for this session (exact commands)", () => done({ type: "allow-session" }))] : []),
				row("Back", back),
			]);
		}

		function editRegex(): void {
			openForm("Full-command regex", "Matches the complete command text.", [["Regex", regex ?? exactRuleSource(command)]], ([source]) => {
				if (!source?.trim() || !new RegExp(source).test(command)) throw new Error("The regex must match the current command.");
			}, ([source]) => { regex = source; main(); });
		}

		const canStartGroup = (index: number) => index + 1 < args.length && !isSetPair(index) && !isSetPair(index + 1);

		function changeGroups(): void {
			push("Change argument groups", () => [
				...(args.some((_, index) => canStartGroup(index)) ? [row("Group arguments…", chooseGroup)] : []),
				...[...groups].sort((a, b) => a.start - b.start).map((group) => row(`Ungroup ${groupPreview(group)}`, () => {
					groupDrafts.delete(group);
					groups = groups.filter((other) => other !== group);
					menus[0]!.selected = Math.max(0, mainRows().findIndex(({ argument }) => argument === group.start));
					main();
				})),
				row("Back", back),
			]);
		}

		function chooseGroup(): void {
			const boundaryRow = (index: number, select: () => void) => row(args[index]!.raw, select);
			push("First argument in group", () => [
				...args.flatMap((_, start) => canStartGroup(start) ? [boundaryRow(start, () => {
					const boundary = args.findIndex((_, index) => index > start && isSetPair(index));
					push("Last argument in group", () => [
						...args.slice(start + 1, boundary < 0 ? undefined : boundary).map((_, offset) => {
							const last = start + 1 + offset;
							return boundaryRow(last, () => {
								const next: Group = { start, end: last + 1, kind: "operands" };
								groups = groups.filter((group) => {
									if (!overlaps(group, next)) return true;
									groupDrafts.delete(group);
									return false;
								});
								groups.push(next);
								menus[0]!.selected = mainRows().findIndex(({ group }) => group === next);
								main();
							});
						}), row("Back", back),
					]);
				})] : []), row("Back", back),
			]);
		}

		function editArgument(index: number, onChange?: () => void, update?: {
			previous?: BashArgumentChoice; mismatch?: boolean; replace(choice?: BashArgumentChoice): void; validate(choice: BashArgumentChoice): void;
		}): void {
			const arg = args[index]!;
			const set = setChoices.get(index);
			const change = (choice?: BashArgumentChoice) => {
				if (update) update.replace(choice);
				else {
					onChange?.();
					if (choice?.kind === "set") choices.delete(index - 1);
					if (choice && choices.get(index + 1)?.kind === "set") choices.delete(index + 1);
					if (choice) choices.set(index, choice);
					else choices.delete(index);
				}
				back();
			};
			push(arg.raw, () => [
				row(update?.mismatch ? `Replace exact value with ${arg.raw}` : "Exact", () => change()),
				...(set ? [row("Approved set (any order)", () => change(set))] : []),
				...(arg.kind === "number" ? [row("Any number", () => change({ kind: "number" }))] : []),
				...(arg.kind === "path" ? [row("Path pattern…", () => edit("path"))] : []),
				...(!update && !onChange && !isSetPair(index) && canMakeFlagOptional(parsed!, index) ? [row("Make flag optional", () => {
						const group: Group = { start: index, end: index + 1, kind: "operands" };
						choices.delete(index);
						groups.push(group);
						groupDrafts.set(group, { label: "Exact list", items: [{ kind: "exact", raw: arg.raw }], min: 0, max: 1 });
						main();
					})] : []),
				row("Custom regex…", () => edit(arg.kind === "expansion" ? "expansion-regex" : "regex")),
				row("Back", back),
			]);
			function edit(kind: "path" | "regex" | "expansion-regex"): void {
				const previous = update ? update.previous : choices.get(index);
				const prefill = kind === "path" ? (previous?.kind === "path" ? previous.pattern : "<anypath>")
					: (previous?.kind === kind ? previous.source : escapeRegExp(arg.value));
				const choice = (value: string): BashArgumentChoice => kind === "path" ? { kind, pattern: value } : { kind, source: value };
				openForm(`Edit argument: ${arg.raw}`, kind === "path" ? "<anypath> matches a plain relative path."
					: kind === "expansion-regex" ? "Matches the complete shell spelling, not the expanded value."
					: "Matches the complete argument value.", [["Pattern", prefill]], ([value]) => {
					if (update) update.validate(choice(value!));
					else createBashArgumentPattern(parsed!, new Map([[index, choice(value!)]]));
				}, ([value]) => change(choice(value!)));
			}
		}

		function editGroup(active: Group, update?: { entry: GroupEntry; replace(entries: readonly Entry[]): void; validate(entries: readonly Entry[]): void }): void {
			const argsInGroup = args.slice(active.start, active.end);
			const option = active.option;
			const valueArgs = option?.style === "separate" ? argsInGroup.filter((_, i) => i % 2 === 1) : argsInGroup;
			const values = valueArgs.map(({ value }) => option?.style === "attached" ? value.slice(option.name.length + 1) : value);
			const canMatch = valueArgs.every(({ kind, value }) => kind !== "expansion" && (option?.style === "attached" || !value.startsWith("-")));
			const clearChoices = () => argsInGroup.forEach((_, i) => choices.delete(active.start + i));
			const makeItems = (choice: { kind: "regex"; source: string } | { kind: "wildcard" }) => groupItems(parsed!, active, choice);
			const draft = update?.entry ?? groupDrafts.get(active);
			const exact = () => argsInGroup.map(({ raw }) => ({ kind: "exact", raw } as const));
			const entry = (items: readonly BashGroupItem[], min = draft?.min, max = draft?.max): GroupEntry => ({
				kind: "group", items, ...(min === 0 ? { min } : {}), ...(max === 1 ? { max } : {}),
			});
			const matchingEntry = (items: BashGroupItem[]) => {
				const group = entry(items);
				if (!update && draft?.items.every(({ kind }) => kind === "exact")) delete group.max;
				return group;
			};
			const validate = (items: BashGroupItem[]) => {
				const group = matchingEntry(items);
				createBashGroupedArgumentPattern(parsed!, new Map(), [{ ...active, ...group }]);
				update?.validate([group]);
			};
			const saveGroup = (label: string, group: GroupEntry) => {
				if (update) update.replace([group]);
				else {
					clearChoices();
					groupDrafts.set(active, { label, items: group.items, min: group.min, max: group.max });
				}
				main();
			};
			const apply = (label: string, items: BashGroupItem[]) => {
				validate(items);
				saveGroup(label, matchingEntry(items));
			};
			const toggleOptional = () => {
				const label = update ? entryLabel(update.entry) : groupDrafts.get(active)?.label ?? "Exact list";
				if (draft?.min === 0) {
					const { min, ...required } = entry(draft.items);
					saveGroup(label, required);
				} else saveGroup(label, entry(draft?.items ?? exact(), 0, draft ? draft.max : 1));
			};
			const preset = groupPreset(parsed!, active);
			const patternTitle = active.option ? "Match option values" : "Match by pattern";
			const typeMatch = () => {
				if (preset) {
					apply(preset.label, makeItems({ kind: "regex", source: preset.source }));
					return;
				}
				editValuePattern();
			};
			function editValuePattern(): void {
				const previous = draft?.items.at(-1);
				const prefill = previous?.kind === "regex" || (previous?.kind === "attached-option" && previous.source !== "[\\s\\S]*")
					? previous.source : [...new Set(values.map(escapeRegExp))].join("|");
				openForm(patternTitle, "Matches each complete value. The group controls how often it can occur.", [["Regex", prefill]],
					([source]) => {
						validate(makeItems({ kind: "regex", source: source! }));
						return `Matches all ${values.length} current items`;
					},
					([source]) => apply(`Regex: /${source}/`, makeItems({ kind: "regex", source: source! })));
			}
			const editPathPattern = () => {
				const previous = draft?.items[0];
				const items = (pattern: string): BashGroupItem[] => [{ kind: "path", pattern }];
				openForm("Path pattern", "Use docs/<anypath> to match relative paths under docs/, including subfolders.",
					[["Pattern", previous?.kind === "path" ? previous.pattern : "<anypath>"]],
					([pattern]) => {
						validate(items(pattern!));
						return `Matches all ${values.length} current paths`;
					},
					([pattern]) => apply(pattern!, items(pattern!)));
			};
			push(groupPreview(active), () => [
				...(canMatch ? [row(preset?.action ?? `${patternTitle}…`, typeMatch), ...(preset && option ? [row(`${patternTitle}…`, editValuePattern)] : [])] : []),
				...(canMatch && active.kind === "path" ? [row("Path pattern…", editPathPattern)] : []),
				...(!update ? [row("Edit individually…", () => {
					const useIndividualRules = () => { groupDrafts.delete(active); };
					push("Edit grouped arguments", () => [...argsInGroup.map((_, i) => argumentRow(active.start + i, useIndividualRules)), row("Back", back)]);
				})] : []),
				row("Keep exact list", () => {
					if (draft?.min === 0) { saveGroup("Exact list", entry(exact(), 0, 1)); return; }
					if (update) update.replace(exact());
					else { clearChoices(); groupDrafts.delete(active); }
					main();
				}),
				...(canMatch ? [row("Wildcard (.*)", () => apply("Wildcard", makeItems({ kind: "wildcard" })))] : []),
				...(draft || !argsInGroup.some((_, index) => choices.has(active.start + index))
					? [row(draft?.min === 0 ? "Make group required" : "Make group optional", toggleOptional)] : []),
				row("Back", back),
			]);
		}

		function changeScope(step: number): void {
			if (scopes.length) scopeIndex = (scopeIndex + step + scopes.length) % scopes.length;
		}

		function validation(active: Form): { ok: boolean; text?: string } {
			try { return { ok: true, text: active.validate() || undefined }; }
			catch (error) { return { ok: false, text: error instanceof Error ? error.message : String(error) }; }
		}

		return {
			get focused() { return focused; },
			set focused(value: boolean) { focused = value; },
			invalidate() { form?.fields.forEach(({ input }) => input.invalidate()); },
			render(width) {
				const fit = (text: string) => truncateToWidth(text, width);
				const muted = (text: string) => theme.fg("muted", literalControls(text));
				const accent = (text: string) => theme.fg("accent", literalControls(text));
				const lines = [accent(`Save ${shellLabel} allow rule · Scope: ${scopeLabels[currentScope()]}`), muted(command)];
				if (form) {
					lines.push(accent(form.title), muted(form.hint));
					form.fields.forEach(({ label, input }, i) => {
						input.focused = focused && i === form!.selected;
						lines.push(i === form!.selected ? input.render(width)[0]! : `  ${label}: ${literalControls(input.getValue())}`);
					});
					const check = validation(form);
					if (check.text) lines.push(theme.fg(check.ok ? "success" : "error", literalControls(check.text)));
					lines.push(muted(`${form.fields.length > 1 ? "↑/↓ field · " : ""}Enter apply · Esc back`));
				} else {
					const current = menu();
					const rows = current.rows();
					current.selected = Math.min(current.selected, rows.length - 1);
					if (current.title) lines.push(accent(current.title));
					if (current.detail && width > 0) lines.push(...wrapTextWithAnsi(current.detail, width).map((part) => theme.fg("success", part)));
					const notes = new Map<number, { text: string; warning?: boolean }>(inArguments() ? setUpdate?.additions.map(({ index, values }) => [index, { text: `Add: ${values.join(", ")}` }]) : undefined);
					if (inArguments() && setUpdate?.mismatch && !updateDraft?.ready()) {
						notes.set(setUpdate.mismatch.index, { text: `Saved: ${setUpdate.mismatch.previous}`, warning: true });
					}
					if (inArguments() && updateDraft?.changed() && width > 0) {
						lines.push(...wrapTextWithAnsi("Edited conditions apply to all approved values.", width).map(muted));
					}
					if (inArguments() && setUpdate && setUpdate.scope !== currentScope() && width > 0) {
						lines.push(...wrapTextWithAnsi("Moves the entire rule, including previously approved values.", width).map(muted));
					}
					const start = Math.max(0, Math.min(current.selected - 4, rows.length - 9));
					const noteWidth = Math.min(Math.floor(width / 3), Math.max(0, ...[...notes.values()].map(({ text }) => visibleWidth(text))));
					const valueSpace = width - (noteWidth ? noteWidth + 2 : 0) - 4;
					const modeWidth = Math.min(Math.max(3, Math.floor(valueSpace / 2)), rows.reduce((max, { match }) =>
						match ? Math.max(max, visibleWidth(literalControls(match.mode)) + 2) : max, 0));
					const valueWidth = Math.max(0, Math.min(valueSpace - modeWidth, rows.reduce((max, { label, match }) =>
						match ? Math.max(max, visibleWidth(literalControls(label))) : max, 0)));
					rows.slice(start, start + 9).forEach(({ label, match, argument }, i) => {
						const selected = i + start === current.selected;
						if (!match) {
							lines.push(selected ? accent(`> ${label}`) : `  ${literalControls(label)}`);
							return;
						}
						const mode = `[${truncateToWidth(literalControls(match.mode), modeWidth - 2)}]`;
						const gap = " ".repeat(modeWidth - visibleWidth(mode) + 2);
						const note = argument === undefined ? undefined : notes.get(argument);
						const noteColor = note?.warning ? "warning" : "success";
						const value = literalControls(label);
						const shown = note && valueWidth > 0 ? truncateToWidth(value, valueWidth) : value;
						const tail = note && noteWidth > 0 && valueWidth > 0 ? " ".repeat(valueWidth - visibleWidth(shown) + 2) + theme.fg(noteColor, truncateToWidth(note.text, noteWidth)) : "";
						lines.push((selected ? accent("> ") : "  ") + theme.fg(match.exact ? "dim" : "accent", mode) + gap +
							(selected ? theme.fg("accent", shown) : shown) + tail);
						if (selected && note && (!tail || visibleWidth(note.text) > noteWidth) && width > 4) {
							lines.push(...wrapTextWithAnsi(note.text, width - 4).map((part) => `    ${theme.fg(noteColor, part)}`));
						}
					});
					if (rows.length > 9) lines.push(muted(`${current.selected + 1}/${rows.length}`));
					lines.push(muted("↑/↓ move · Enter select · Tab/Shift+Tab scope · Esc back"));
				}
				return lines.map(fit);
			},
			handleInput(data) {
				if (matchesKey(data, "ctrl+enter")) {
					if (hasSaveShortcut()) save();
					return;
				}
				const nextScope = matchesKey(data, "tab");
				const previousScope = matchesKey(data, "shift+tab");
				const up = keys.matches(data, "tui.select.up");
				const down = keys.matches(data, "tui.select.down");
				const confirm = keys.matches(data, "tui.select.confirm");
				const cancel = keys.matches(data, "tui.select.cancel");
				if (form) {
					if (nextScope || previousScope) return;
					if (cancel) form = undefined;
					else if (confirm) {
						if (validation(form).ok) { const apply = form.apply; form = undefined; apply(); }
					} else if (up || down) {
						form.selected = (form.selected + (down ? 1 : -1) + form.fields.length) % form.fields.length;
					} else {
						const input = form.fields[form.selected]!.input;
						input.handleInput(data);
						const value = input.getValue();
						const plain = literalControls(value);
						if (plain !== value) input.setValue(plain);
					}
				} else if (nextScope || previousScope) changeScope(nextScope ? 1 : -1);
				else if (cancel) { if (menus.length > 1) back(); else done(undefined); }
				else if (up || down || confirm) {
					const current = menu();
					const rows = current.rows();
					const index = Math.min(current.selected, rows.length - 1);
					if (confirm) rows[index]!.select?.();
					else current.selected = (index + (down ? 1 : -1) + rows.length) % rows.length;
				} else return;
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "permission", message: "Review shell allow rule" } });
}
