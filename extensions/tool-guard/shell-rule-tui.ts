import { type Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createBashArgumentPattern, createBashGroupedArgumentPattern,
	type BashArgumentChoice, type BashArgumentCommand, type BashArgumentPattern, type BashGroupItem,
} from "./bash-argument-rules.ts";
import { canMakeFlagOptional, directoryValueSource, isPathOption, pathShapeSource, suggestedGroups, urlShapeSource, type Group } from "./bash-argument-groups.ts";
import { formatListMembers, suggestArgumentSets } from "./bash-argument-sets.ts";
import { recognizeGhGraphqlRequest } from "./gh-graphql-rule.ts";
import { escapeRegExp, fullMatchRegex } from "./regex.ts";
import { scopeLabels } from "./rule-utils.ts";
import { createRuleField, createRuleScopeControl, handleRuleFieldInput, literalControls } from "./rule-editor-tui.ts";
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

function choiceLabel(choice: BashArgumentChoice | undefined): string {
	if (!choice) return "Exact";
	if (choice.kind === "number") return "Any number";
	if (choice.kind === "unordered-list") return "Unordered list";
	if (choice.kind === "path") return choice.pattern;
	return `${choice.kind === "expansion-regex" ? "Shell spelling" : "Regex"}: /${choice.source}/`;
}

export function editShellAllowRuleTui(
	ui: Pick<ExtensionContext["ui"], "custom">,
	command: string,
	parsed: BashArgumentCommand | undefined,
	scopes: BashRuleScope[],
	canSaveBatch: boolean,
	setUpdate?: BashSetUpdate,
	sessionNote?: string,
): Promise<Rule> {
	return ui.custom<Rule>((tui, theme, keys, done) => {
		const scopeControl = createRuleScopeControl(scopes, setUpdate?.scope ?? scopes[0]);
		const args = parsed?.arguments ?? [];
		const graphql = setUpdate ? undefined : recognizeGhGraphqlRequest(parsed);
		let anyPrNumber = false;
		const detectedGroups = graphql ? [] : suggestedGroups(parsed);
		const setChoices = parsed && !setUpdate ? suggestArgumentSets(parsed) : undefined;
		const choices = new Map<number, BashArgumentChoice>();
		const hasLists = () => [...choices.values()].some((value) => value.kind === "unordered-list");
		let groups = setUpdate ? [] : detectedGroups;
		const groupDrafts = new Map<Group, GroupDraft>();
		if (parsed) for (const group of groups) {
			const preset = groupPreset(parsed, group);
			if (!preset) continue;
			const items = groupItems(parsed, group, { kind: "regex", source: preset.source });
			groupDrafts.set(group, { label: preset.label, items });
		}
		let form: Form | undefined;
		let focused = false;
		const menus: Menu[] = [{ rows: mainRows, selected: 0 }];
		const menu = () => menus[menus.length - 1]!;
		const push = (title: string, rows: () => Row[], detail?: string) => menus.push({ title, detail, rows, selected: 0 });
		const back = () => { menus.pop(); };
		const main = () => { menus.length = 1; };
		const inArguments = () => menus.length === 1;
		const hasSaveShortcut = () => !form && inArguments() && (setUpdate !== undefined || args.length > 0);
		const row = (label: string, select: () => void): Row => ({ label, select });
		const currentScope = scopeControl.current;
		const fixedPrefix = () => !hasLists() && args[1]?.raw === "--" ? groups.find((group) => group.pathspecs && group.start === 2) : undefined;
		const overlaps = (a: Group, b: Group) => a.start < b.end && b.start < a.end;

		function save(): void {
			const scope = currentScope();
			if (setUpdate) done({ type: "expand-set-rule" });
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
			const label = args[index]!.raw;
			return { ...row(label, () => editArgument(index, onChange)), argument: index, match: { mode: choiceLabel(choice), exact: !choice } };
		}

		function groupPreview({ start, end }: Group): string {
			return args.slice(start, end).map(({ raw }) => raw).join(" ");
		}

		function mainRows(): Row[] {
			if (setUpdate) {
				return [
					...setUpdate.additions.map(({ index, argument }) => ({
						label: args[index]?.value.startsWith(`${argument}=`) ? args[index].raw : `${argument} ${args[index]?.raw ?? ""}`, argument: index,
						match: { mode: "Unordered list", exact: false },
					})),
					row(`Update rule · ${scopeLabels[setUpdate.scope]}  [Ctrl+Enter]`, save),
				];
			}
			const rows: Row[] = [];
			if (graphql) {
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
				const groupsByStart = new Map((hasLists() ? [] : groups).map((group) => [group.start, group]));
				for (let i = 0; i < args.length; i++) {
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
			rows.push(row(`${graphql || choices.size || groupDrafts.size ? "Save & allow" : "Save exact command"} · ${scopeLabels[currentScope()]}${hasSaveShortcut() ? "  [Ctrl+Enter]" : ""}`, save));
			rows.push(row("Advanced…", advanced));
			return rows;
		}

		if (setUpdate) menus[0]!.selected = mainRows().length - 1;

		function openForm(
			title: string, hint: string, values: [label: string, prefill: string][],
			validate: (values: string[]) => string | void, apply: (values: string[]) => void,
		): void {
			const fields = values.map(([label, prefill]) => ({ label, input: createRuleField(label, prefill) }));
			const read = () => fields.map(({ input }) => input.getValue());
			form = { title, hint, fields, selected: 0, validate: () => validate(read()), apply: () => apply(read()) };
		}

		function advanced(): void {
			push("Advanced", () => [
				...(!graphql && !hasLists() && (args.length >= 2 || groups.length) ? [row("Change argument groups…", changeGroups)] : []),
				...(fixedPrefix() ? [row("Edit fixed prefix…", () => {
					push("Command prefix", () => [...args.slice(0, fixedPrefix()!.start).map((_, i) => argumentRow(i)), row("Back", back)]);
				})] : []),
				...(canSaveBatch ? [row("Allow all pending for this session (exact commands)", () => done({ type: "allow-session" }))] : []),
				row("Back", back),
			]);
		}

		const canStartGroup = (index: number) => index + 1 < args.length;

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
					push("Last argument in group", () => [
						...args.slice(start + 1).map((_, offset) => {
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

		function editArgument(index: number, onChange?: () => void): void {
			const arg = args[index]!;
			const hasList = hasLists();
			const hasOther = [...groupDrafts.keys()].some((group) => !onChange || index < group.start || index >= group.end) || [...choices.values()].some((value) => value.kind !== "unordered-list");
			const set = hasOther ? undefined : setChoices?.get(index);
			const change = (choice?: BashArgumentChoice) => {
				onChange?.();
				if (choice) choices.set(index, choice);
				else choices.delete(index);
				if (hasList !== hasLists()) {
					main();
					menus[0]!.selected = Math.max(0, mainRows().findIndex(({ argument, group }) => argument === index ||
						(group && group.start <= index && index < group.end)));
				} else back();
			};
			push(arg.raw, () => [
				row("Exact", () => change()),
				...(set ? [row("Match as unordered list", () => change(set))] : []),
				...(!hasList && arg.kind === "number" ? [row("Any number", () => change({ kind: "number" }))] : []),
				...(!hasList && arg.kind === "path" ? [row("Path pattern…", () => edit("path"))] : []),
				...(!hasList && !onChange && canMakeFlagOptional(parsed!, index) ? [row("Make flag optional", () => {
					const group: Group = { start: index, end: index + 1, kind: "operands" };
					choices.delete(index); groups.push(group);
					groupDrafts.set(group, { label: "Exact list", items: [{ kind: "exact", raw: arg.raw }], min: 0, max: 1 });
					main();
				})] : []),
				...(!hasList ? [row("Custom regex…", () => edit(arg.kind === "expansion" ? "expansion-regex" : "regex"))] : []),
				row("Back", back),
			]);
			function edit(kind: "path" | "regex" | "expansion-regex"): void {
				const previous = choices.get(index);
				const prefill = kind === "path" ? (previous?.kind === "path" ? previous.pattern : "<anypath>")
					: (previous?.kind === kind ? previous.source : escapeRegExp(arg.value));
				const choice = (value: string): BashArgumentChoice => kind === "path" ? { kind, pattern: value } : { kind, source: value };
				openForm(`Edit argument: ${arg.raw}`, kind === "path" ? "<anypath> matches a plain relative path."
					: kind === "expansion-regex" ? "Matches the complete shell spelling, not the expanded value."
					: "Matches the complete argument value.", [["Pattern", prefill]], ([value]) => {
					createBashArgumentPattern(parsed!, new Map([[index, choice(value!)]]));
				}, ([value]) => change(choice(value!)));
			}
		}

		function editGroup(active: Group): void {
			const argsInGroup = args.slice(active.start, active.end);
			const option = active.option;
			const valueArgs = option?.style === "separate" ? argsInGroup.filter((_, i) => i % 2 === 1) : argsInGroup;
			const values = valueArgs.map(({ value }) => option?.style === "attached" ? value.slice(option.name.length + 1) : value);
			const canMatch = valueArgs.every(({ kind, value }) => kind !== "expansion" && (option?.style === "attached" || !value.startsWith("-")));
			const clearChoices = () => argsInGroup.forEach((_, i) => choices.delete(active.start + i));
			const makeItems = (choice: { kind: "regex"; source: string } | { kind: "wildcard" }) => groupItems(parsed!, active, choice);
			const draft = groupDrafts.get(active);
			const exact = () => argsInGroup.map(({ raw }) => ({ kind: "exact", raw } as const));
			const entry = (items: readonly BashGroupItem[], min = draft?.min, max = draft?.max): GroupEntry => ({
				kind: "group", items, ...(min === 0 ? { min } : {}), ...(max === 1 ? { max } : {}),
			});
			const matchingEntry = (items: BashGroupItem[]) => {
				const group = entry(items);
				if (draft?.items.every(({ kind }) => kind === "exact")) delete group.max;
				return group;
			};
			const validate = (items: BashGroupItem[]) => {
				const group = matchingEntry(items);
				createBashGroupedArgumentPattern(parsed!, new Map(), [{ ...active, ...group }]);
			};
			const saveGroup = (label: string, group: GroupEntry) => {
				clearChoices();
				groupDrafts.set(active, { label, items: group.items, min: group.min, max: group.max });
				main();
			};
			const apply = (label: string, items: BashGroupItem[]) => {
				validate(items);
				saveGroup(label, matchingEntry(items));
			};
			const toggleOptional = () => {
				const label = groupDrafts.get(active)?.label ?? "Exact list";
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
				...[row("Edit individually…", () => {
					const useIndividualRules = () => { groupDrafts.delete(active); };
					push("Edit grouped arguments", () => [...argsInGroup.map((_, i) => argumentRow(active.start + i, useIndividualRules)), row("Back", back)]);
				})],
				row("Keep exact list", () => {
					if (draft?.min === 0) { saveGroup("Exact list", entry(exact(), 0, 1)); return; }
					clearChoices(); groupDrafts.delete(active);
					main();
				}),
				...(canMatch ? [row("Wildcard (.*)", () => apply("Wildcard", makeItems({ kind: "wildcard" })))] : []),
				...(draft || !argsInGroup.some((_, index) => choices.has(active.start + index))
					? [row(draft?.min === 0 ? "Make group required" : "Make group optional", toggleOptional)] : []),
				row("Back", back),
			]);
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
				const lines = [accent("Save Bash allow rule"), muted(command), setUpdate ? muted(`Scope: ${scopeLabels[setUpdate.scope]}`) : scopeControl.render(theme)];
				if (sessionNote && (setUpdate?.scope ?? currentScope()) === "session") lines.push(muted(sessionNote));
				if (form) {
					lines.push(accent(form.title), muted(form.hint));
					form.fields.forEach(({ label, input }, i) => {
						input.focused = focused && i === form!.selected;
						lines.push(i === form!.selected ? input.render(width)[0]! : `  ${label}: ${literalControls(input.getValue())}`);
					});
					const check = validation(form);
					if (check.text) lines.push(theme.fg(check.ok ? "success" : "error", literalControls(check.text)));
					lines.push(muted(`${form.fields.length > 1 ? "↑/↓ field · " : ""}Enter apply · Tab/Shift+Tab scope · Esc back`));
				} else {
					const current = menu();
					const rows = current.rows();
					current.selected = Math.min(current.selected, rows.length - 1);
					if (current.title) lines.push(accent(current.title));
					if (current.detail && width > 0) lines.push(...wrapTextWithAnsi(current.detail, width).map((part) => theme.fg("success", part)));
					const notes = new Map(inArguments() ? setUpdate?.additions.map(({ index, values }) => [index, literalControls(`Add: ${formatListMembers(values)}`)] as const) : undefined);

					const start = Math.max(0, Math.min(current.selected - 4, rows.length - 9));
					const noteWidth = Math.min(Math.floor(width / 3), Math.max(0, ...[...notes.values()].map((note) => visibleWidth(note))));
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
						const value = literalControls(label);
						const shown = note && valueWidth > 0 ? truncateToWidth(value, valueWidth) : value;
						const tail = note && noteWidth > 0 && valueWidth > 0 ? " ".repeat(valueWidth - visibleWidth(shown) + 2) + theme.fg("success", truncateToWidth(note, noteWidth)) : "";
						lines.push((selected ? accent("> ") : "  ") + theme.fg(match.exact ? "dim" : "accent", mode) + gap +
							(selected ? theme.fg("accent", shown) : shown) + tail);
						if (selected && note && (!tail || visibleWidth(note) > noteWidth) && width > 4) {
							lines.push(...wrapTextWithAnsi(note, width - 4).map((part) => `    ${theme.fg("success", part)}`));
						}
					});
					if (rows.length > 9) lines.push(muted(`${current.selected + 1}/${rows.length}`));
					lines.push(muted(setUpdate ? "↑/↓ move · Enter update · Esc back" : "↑/↓ move · Enter select · Tab/Shift+Tab scope · Esc back"));
				}
				return lines.map(fit);
			},
			handleInput(data) {
				if (matchesKey(data, "ctrl+enter")) {
					if (hasSaveShortcut()) save();
					return;
				}
				if (!setUpdate && scopeControl.handleInput(data)) {
					tui.requestRender();
					return;
				}
				const up = keys.matches(data, "tui.select.up");
				const down = keys.matches(data, "tui.select.down");
				const confirm = keys.matches(data, "tui.select.confirm");
				const cancel = keys.matches(data, "tui.select.cancel");
				if (form) {
					if (cancel) form = undefined;
					else if (confirm) {
						if (validation(form).ok) { const apply = form.apply; form = undefined; apply(); }
					} else if (up || down) {
						form.selected = (form.selected + (down ? 1 : -1) + form.fields.length) % form.fields.length;
					} else handleRuleFieldInput(form.fields[form.selected]!.input, data);
				} else if (cancel) { if (menus.length > 1) back(); else done(undefined); }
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
