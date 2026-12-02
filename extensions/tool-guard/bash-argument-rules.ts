import { listOptionName, suggestArgumentSets, validListMembers, type BashArgumentSet } from "./bash-argument-sets.ts";
import { escapeRegExp, fullMatchRegex } from "./regex.ts";
import { staticShellWord } from "./shell-word.ts";
import { getBashParser } from "./tree-sitter.ts";

export type BashArgument = { raw: string; value: string; kind?: "number" | "path" | "expansion" };
export type BashArgumentCommand = { executable: string; arguments: BashArgument[] };
export type BashArgumentChoice =
	| { kind: "unordered-list"; option: string; form: "separate" | "attached"; format: "csv" | "braces" | "json"; values: string[] }
	| { kind: "number" }
	| { kind: "path"; pattern: string }
	| { kind: "regex" | "expansion-regex"; source: string };
export type BashGroupItem = BashArgumentChoice | { kind: "exact"; raw: string } | { kind: "wildcard" } |
	{ kind: "attached-option"; name: string; source: string };
type GroupBounds = { min?: 0; max?: 1 };
export type BashArgumentGroup = { kind: "group"; items: readonly BashGroupItem[] } & GroupBounds;
export type BashArgumentRepeat = { choice: BashArgumentChoice; min: number; max?: number };
export type BashArgumentPattern = {
	executable: string;
	arguments: ({ kind: "exact"; raw: string } | BashArgumentChoice | BashArgumentGroup)[];
	repeat?: BashArgumentRepeat;
};
type ArgumentMatcher = (argument: BashArgument, candidate?: BashArgumentSet) => boolean;

export type CompiledBashArgumentPattern = {
	pattern: BashArgumentPattern;
	segments: readonly { items: readonly ArgumentMatcher[]; repeated: boolean; optional?: true }[];
	repeatMatches?: (argument: BashArgument) => boolean;
};

const PATH_TEXT = /^[A-Za-z0-9._+@%/-]+$/;
const DECODED_PATH_TEXT = /^[A-Za-z0-9._+@% /-]+$/;

function relativePathSource(allowSpaces: boolean): string {
	const space = allowSpaces ? " " : "";
	const nonDot = `[A-Za-z0-9_+@%${space}-]`;
	const char = `[A-Za-z0-9._+@%${space}-]`;
	const component = `(?:\\.?${nonDot}${char}*|\\.\\.${char}+)`;
	return `${component}(?:/${component})*`;
}
const PLACEHOLDER = "<anypath>";
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;
const LITERAL_NODES = new Set(["word", "number", "string", "raw_string", "concatenation"]);
const DECLARATIONS = new Set(["declare", "typeset", "export", "readonly", "local", "unset", "unsetenv"]);

function isPlainPath(value: string, allowSpaces = false): boolean {
	return (allowSpaces ? DECODED_PATH_TEXT : PATH_TEXT).test(value) && !/^[-+@]/.test(value) &&
		value.split("/").every((component) => component !== "" && component !== "." && component !== "..");
}

function candidateKind(raw: string, value: string): "number" | "path" | undefined {
	if (raw !== value) return undefined;
	if (/^[0-9]+$/.test(value)) return "number";
	if (isPlainPath(value) && (value.includes("/") || /\.[A-Za-z0-9][A-Za-z0-9_+@%-]*$/.test(value))) return "path";
	return undefined;
}

function literalValue(raw: string): string | undefined {
	if (!raw || CONTROL.test(raw)) return undefined;
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < raw.length; index += 1) {
		const character = raw[index];
		if (quote === "'") {
			if (character === "'") quote = undefined;
		} else if (character === "\\") {
			const next = raw[index + 1];
			if (!quote || (next !== undefined && "$`\"\\".includes(next))) index += 1;
		} else if (quote === '"') {
			if (character === '"') quote = undefined;
		} else if (character === "'" || character === '"') quote = character;
		else if (/[ \t~]/.test(character)) return undefined;
	}
	return staticShellWord(raw);
}

function isLiteralNode(node: any): boolean {
	if (!LITERAL_NODES.has(node.type)) return false;
	if (node.type === "string") return node.namedChildren.every((child: any) => child.type === "string_content");
	return node.namedChildren.every(isLiteralNode);
}

function isOpaqueExpansion(raw: string): boolean {
	return raw === "~" || (raw.startsWith("~/") && literalValue(raw.slice(1)) !== undefined) ||
		(/^"\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})"$/.test(raw) && !CONTROL.test(raw));
}

export function bashArgumentCommandFromNode(node: any): BashArgumentCommand | undefined {
	if (node.type !== "command") return undefined;
	const { text, startIndex } = node;
	if (CONTROL.test(text)) return undefined;
	const name = node.childForFieldName("name");
	if (!name || name.namedChildren.length !== 1 || !isLiteralNode(name.namedChildren[0])) return undefined;
	const executable = name.text;
	const executableValue = literalValue(executable);
	if (executableValue === undefined || DECLARATIONS.has(executableValue)) return undefined;
	const args: BashArgument[] = [];
	let previousEnd = name.endIndex;
	for (const child of node.children) {
		if (child.startIndex === name.startIndex && child.endIndex === name.endIndex) continue;
		if (!child.isNamed || !/^[ \t]+$/.test(text.slice(previousEnd - startIndex, child.startIndex - startIndex))) return undefined;
		const raw = child.text;
		const literal = isLiteralNode(child);
		if ((child.type === "string" || literal) && isOpaqueExpansion(raw)) {
			args.push({ raw, value: raw, kind: "expansion" });
		} else {
			const value = literal ? literalValue(raw) : undefined;
			if (value === undefined) return undefined;
			const kind = candidateKind(raw, value);
			args.push(kind ? { raw, value, kind } : { raw, value });
		}
		previousEnd = child.endIndex;
	}
	if (!/^[ \t]*$/.test(text.slice(previousEnd - startIndex))) return undefined;
	return { executable, arguments: args };
}

export function bashArgumentCommandFromRoot(command: string, root: any): BashArgumentCommand | undefined {
	if (root.hasError || root.namedChildCount !== 1) return undefined;
	const node = root.firstNamedChild;
	if (/[^ \t]/.test(command.slice(0, node.startIndex)) || /[^ \t]/.test(command.slice(node.endIndex))) return undefined;
	return bashArgumentCommandFromNode(node);
}

function parseArgumentCommand(parser: any, command: string): BashArgumentCommand | undefined {
	if (CONTROL.test(command)) return undefined;
	let tree: any;
	try {
		tree = parser.parse(command);
		return tree ? bashArgumentCommandFromRoot(command, tree.rootNode) : undefined;
	} catch {
		return undefined;
	} finally {
		tree?.delete?.();
	}
}

export function bashArgumentCommandReader(parser: any, command: string, snapshot?: BashArgumentCommand | null) {
	// Null means the command was checked and has no snapshot.
	return () => {
		if (snapshot === undefined) snapshot = parseArgumentCommand(parser, command) ?? null;
		return snapshot ?? undefined;
	};
}

export async function parseBashArgumentCommand(command: string): Promise<BashArgumentCommand | undefined> {
	const { parser } = await getBashParser();
	return parser ? parseArgumentCommand(parser, command) : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
	const actual = Object.keys(value);
	return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function compileChoice(value: unknown, matchDecodedPath = false): { choice: BashArgumentChoice; matches: ArgumentMatcher } {
	if (!record(value)) throw new Error("Invalid Bash argument choice.");
	if (value.kind === "set") throw new Error("Unsupported legacy Bash argument set.");
	if (value.kind === "unordered-list" && hasKeys(value, ["kind", "option", "form", "format", "values"]) &&
		typeof value.option === "string" && listOptionName.test(value.option) &&
		(value.form === "separate" || value.form === "attached") &&
		(value.format === "csv" || value.format === "braces" || value.format === "json") && validListMembers(value.format, value.values)) {
		const { option, form, format } = value;
		const values: string[] = [...value.values];
		const allowed = new Set(values);
		return { choice: { kind: "unordered-list", option, form, format, values },
			matches: (_argument, candidate) => candidate !== undefined && candidate.values.every((field) => allowed.has(field)) };
	}
	if (value.kind === "number" && hasKeys(value, ["kind"])) {
		const regex = fullMatchRegex("[0-9]+");
		return { choice: { kind: "number" }, matches: (argument) => argument.raw === argument.value && regex.test(argument.value) };
	}
	if (value.kind === "path" && hasKeys(value, ["kind", "pattern"]) && typeof value.pattern === "string") {
		const parts = value.pattern.split(PLACEHOLDER);
		if (parts.length !== 2 || !isPlainPath(parts.join("x"), matchDecodedPath)) {
			throw new Error("A path pattern must contain exactly one <anypath> and form a relative path.");
		}
		const regex = fullMatchRegex(`${escapeRegExp(parts[0])}${relativePathSource(matchDecodedPath)}${escapeRegExp(parts[1])}`);
		return {
			choice: { kind: "path", pattern: value.pattern },
			matches: (argument) => (matchDecodedPath || argument.raw === argument.value) && isPlainPath(argument.value, matchDecodedPath) && regex.test(argument.value),
		};
	}
	if ((value.kind === "regex" || value.kind === "expansion-regex") && hasKeys(value, ["kind", "source"]) && typeof value.source === "string") {
		const kind = value.kind;
		const regex = fullMatchRegex(value.source);
		return {
			choice: { kind, source: value.source },
			matches: (argument) => kind === "expansion-regex"
				? argument.kind === "expansion" && regex.test(argument.raw)
				: argument.kind !== "expansion" && regex.test(argument.value),
		};
	}
	throw new Error("Invalid Bash argument choice.");
}

function compileGroupItem(value: unknown, once: boolean): { item: BashGroupItem; matches: (argument: BashArgument) => boolean } {
	if (record(value) && value.kind === "exact" && hasKeys(value, ["kind", "raw"]) &&
		typeof value.raw === "string" && (literalValue(value.raw) !== undefined || (once && isOpaqueExpansion(value.raw)))) {
		const raw = value.raw;
		return { item: { kind: "exact", raw }, matches: (argument) => argument.raw === raw && (once || argument.kind !== "expansion") };
	}
	if (record(value) && value.kind === "wildcard" && hasKeys(value, ["kind"])) {
		return { item: { kind: "wildcard" }, matches: (argument) => argument.kind !== "expansion" && !argument.value.startsWith("-") };
	}
	if (record(value) && value.kind === "attached-option" && hasKeys(value, ["kind", "name", "source"]) &&
		typeof value.name === "string" && /^--[A-Za-z0-9][A-Za-z0-9-]*$/.test(value.name) && typeof value.source === "string") {
		const { name, source } = value;
		const prefix = `${name}=`;
		const regex = fullMatchRegex(source);
		return {
			item: { kind: "attached-option", name, source },
			matches: (argument) => argument.kind !== "expansion" && argument.value.startsWith(prefix) && regex.test(argument.value.slice(prefix.length)),
		};
	}
	const compiled = compileChoice(value, true);
	if (compiled.choice.kind === "unordered-list") throw new Error("Set arguments require a fixed recognized position.");
	if (compiled.choice.kind === "expansion-regex") throw new Error("Grouped arguments must have known literal values.");
	return {
		item: compiled.choice,
		matches: (argument) => argument.kind !== "expansion" && !argument.value.startsWith("-") && compiled.matches(argument),
	};
}

export function compileBashArgumentPattern(pattern: unknown): CompiledBashArgumentPattern {
	if (!record(pattern) || !(hasKeys(pattern, ["executable", "arguments"]) || hasKeys(pattern, ["executable", "arguments", "repeat"])) || typeof pattern.executable !== "string" ||
		literalValue(pattern.executable) === undefined || DECLARATIONS.has(literalValue(pattern.executable)!) || !Array.isArray(pattern.arguments)) {
		throw new Error("Invalid Bash argument pattern.");
	}
	const entries: BashArgumentPattern["arguments"] = [];
	const segments: CompiledBashArgumentPattern["segments"][number][] = [];
	for (const entry of pattern.arguments) {
		if (record(entry) && entry.kind === "group") {
			if (Object.keys(entry).some((key) => !["kind", "items", "min", "max"].includes(key)) ||
				!Array.isArray(entry.items) || entry.items.length === 0 ||
				(Object.hasOwn(entry, "min") && entry.min !== 0) || (Object.hasOwn(entry, "max") && entry.max !== 1)) {
				throw new Error("Invalid Bash argument group.");
			}
			const items = entry.items.map((item) => compileGroupItem(item, entry.max === 1));
			entries.push({ kind: "group", items: items.map((item) => item.item),
				...(entry.min === 0 ? { min: 0 } : {}), ...(entry.max === 1 ? { max: 1 } : {}) });
			segments.push({ items: items.map((item) => item.matches), repeated: entry.max !== 1,
				...(entry.min === 0 ? { optional: true } : {}) });
			continue;
		}
		if (record(entry) && entry.kind === "exact" && hasKeys(entry, ["kind", "raw"]) && typeof entry.raw === "string" &&
			(literalValue(entry.raw) !== undefined || isOpaqueExpansion(entry.raw))) {
			const raw = entry.raw;
			entries.push({ kind: "exact", raw });
			segments.push({ items: [(argument) => argument.raw === raw], repeated: false });
		} else {
			const compiled = compileChoice(entry);
			entries.push(compiled.choice);
			segments.push({ items: [compiled.matches], repeated: false });
		}
	}
	let repeat: BashArgumentRepeat | undefined;
	let repeatMatches: ((argument: BashArgument) => boolean) | undefined;
	if (Object.hasOwn(pattern, "repeat")) {
		const value = pattern.repeat;
		if (!record(value) || !Object.hasOwn(value, "choice") ||
			Object.keys(value).some((key) => !["choice", "min", "max"].includes(key))) {
			throw new Error("Invalid Bash argument repeat.");
		}
		const min = Object.hasOwn(value, "min") ? value.min : 1;
		const max = value.max;
		if (typeof min !== "number" || !Number.isSafeInteger(min) || min < 0 ||
			(Object.hasOwn(value, "max") && (typeof max !== "number" || !Number.isSafeInteger(max) || max < min))) {
			throw new Error("Invalid Bash argument repeat bounds.");
		}
		const compiled = compileChoice(value.choice);
		if (compiled.choice.kind === "unordered-list") throw new Error("Set arguments require a fixed recognized position.");
		if (compiled.choice.kind === "expansion-regex") throw new Error("Repeated arguments must have known literal values.");
		repeat = { choice: compiled.choice, min, ...(typeof max === "number" ? { max } : {}) };
		repeatMatches = (argument) => argument.kind !== "expansion" && !argument.value.startsWith("-") && compiled.matches(argument);
	}
	if (entries.some((entry) => entry.kind === "unordered-list")) {
		if (repeat || entries.some((entry) => entry.kind !== "unordered-list" &&
			(entry.kind !== "exact" || literalValue(entry.raw) === undefined))) throw new Error("Unordered lists require fixed literal arguments.");
		for (const [index, entry] of entries.entries()) {
			if (entry.kind !== "unordered-list" || entry.form !== "separate") continue;
			const previous = entries[index - 1];
			if (!previous || previous.kind !== "exact" || literalValue(previous.raw) !== entry.option) throw new Error("Unordered list requires its exact preceding option.");
		}
	}
	if (!repeat && !entries.some((entry) => entry.kind !== "exact")) throw new Error("Select at least one argument.");
	return {
		pattern: { executable: pattern.executable, arguments: entries, ...(repeat ? { repeat } : {}) },
		segments,
		...(repeatMatches ? { repeatMatches } : {}),
	};
}

function validateArguments(args: BashArgument[]): void {
	for (const { raw, value, kind } of args) {
		if (typeof raw !== "string" || typeof value !== "string" || (kind === "expansion"
			? !isOpaqueExpansion(raw) || value !== raw
			: literalValue(raw) !== value)) throw new Error("Invalid Bash argument.");
	}
}

export function createBashArgumentPattern(
	command: BashArgumentCommand,
	choices: ReadonlyMap<number, BashArgumentChoice>,
	repeat?: { start: number; choice: BashArgumentChoice; min: number; max?: number },
): BashArgumentPattern {
	if (choices.size === 0 && !repeat) throw new Error("Select at least one argument.");
	const prefixLength = repeat ? repeat.start : command.arguments.length;
	if (!Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > command.arguments.length) {
		throw new Error("Invalid Bash argument repeat start.");
	}
	for (const index of choices.keys()) {
		if (!Number.isInteger(index) || index < 0 || index >= prefixLength) throw new Error("Invalid Bash argument index.");
	}
	validateArguments(command.arguments);
	const compiled = compileBashArgumentPattern({
		executable: command.executable,
		arguments: command.arguments.slice(0, prefixLength).map((argument, index) => choices.has(index) ? choices.get(index) : { kind: "exact", raw: argument.raw }),
		...(repeat ? { repeat: { choice: repeat.choice, min: repeat.min, ...(repeat.max !== undefined ? { max: repeat.max } : {}) } } : {}),
	});
	if (!matchesBashArgumentPattern(compiled, command)) throw new Error("The pattern must match every complete original argument.");
	return compiled.pattern;
}

export function createBashGroupedArgumentPattern(
	command: BashArgumentCommand,
	choices: Map<number, BashArgumentChoice>,
	groups: readonly ({ start: number; end: number; items: readonly BashGroupItem[] } & GroupBounds)[],
): BashArgumentPattern {
	const sorted = [...groups].sort((left, right) => left.start - right.start);
	let end = 0;
	for (const group of sorted) {
		if (!Number.isInteger(group.start) || !Number.isInteger(group.end) || group.start < end ||
			group.start < 0 || group.end <= group.start || group.end > command.arguments.length) {
			throw new Error("Invalid Bash argument group range.");
		}
		end = group.end;
	}
	for (const index of choices.keys()) {
		if (!Number.isInteger(index) || index < 0 || index >= command.arguments.length ||
			sorted.some((group) => index >= group.start && index < group.end)) throw new Error("Invalid Bash argument index.");
	}
	validateArguments(command.arguments);
	const entries: BashArgumentPattern["arguments"] = [];
	let index = 0;
	for (const group of sorted) {
		while (index < group.start) {
			entries.push(choices.get(index) ?? { kind: "exact", raw: command.arguments[index].raw });
			index += 1;
		}
		const { items, min, max } = group;
		const segment = compileBashArgumentPattern({ executable: command.executable, arguments: [{ kind: "group", items,
			...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }] });
		if (!matchesBashArgumentPattern(segment, { executable: command.executable, arguments: command.arguments.slice(group.start, group.end) })) {
			throw new Error("The group must match every complete original argument in its range.");
		}
		entries.push(segment.pattern.arguments[0]);
		index = group.end;
	}
	while (index < command.arguments.length) {
		entries.push(choices.get(index) ?? { kind: "exact", raw: command.arguments[index].raw });
		index += 1;
	}
	const compiled = compileBashArgumentPattern({ executable: command.executable, arguments: entries });
	if (!matchesBashArgumentPattern(compiled, command)) throw new Error("The pattern must match every complete original argument.");
	return compiled.pattern;
}

export function matchesBashArgumentPattern(compiled: CompiledBashArgumentPattern, command: BashArgumentCommand): boolean {
	if (compiled.pattern.executable !== command.executable) return false;
	const args = command.arguments;
	const recognized = compiled.pattern.arguments.some(({ kind }) => kind === "unordered-list") ? suggestArgumentSets(command) : undefined;

	const repeat = compiled.pattern.repeat;
	if (!compiled.pattern.arguments.some(({ kind }) => kind === "group")) {
		const count = args.length - compiled.segments.length;
		if (repeat ? count < repeat.min || (repeat.max !== undefined && count > repeat.max) : count !== 0) return false;
		return compiled.segments.every(({ items }, index) => {
			const entry = compiled.pattern.arguments[index];
			const candidate = recognized?.get(index);
			return (entry.kind !== "unordered-list" || sameListBinding(entry, candidate)) && items[0](args[index], candidate);
		}) &&
			(!repeat || args.slice(compiled.segments.length).every(compiled.repeatMatches!));
	}
	let reachable = new Uint8Array(args.length + 1);
	let next = new Uint8Array(args.length + 1);
	reachable[0] = 1;
	for (const segment of compiled.segments) {
		if (segment.optional) next.set(reachable);
		else next.fill(0);
		const width = segment.items.length;
		for (let start = 0; start + width <= args.length; start += 1) {
			if (!(reachable[start] || (segment.repeated && next[start]))) continue;
			if (segment.items.every((matches, offset) => matches(args[start + offset]))) next[start + width] = 1;
		}
		[reachable, next] = [next, reachable];
	}
	if (!repeat) return reachable[args.length] === 1;
	let suffixStart = args.length;
	while (suffixStart > 0 && compiled.repeatMatches!(args[suffixStart - 1])) suffixStart -= 1;
	for (let start = suffixStart; start <= args.length; start += 1) {
		const count = args.length - start;
		if (reachable[start] && count >= repeat.min && (repeat.max === undefined || count <= repeat.max)) return true;
	}
	return false;
}

export function bindBashArgumentPattern(
	compiled: CompiledBashArgumentPattern,
	command: BashArgumentCommand,
): ({ start: number; end: number } | undefined)[] | undefined {
	if (compiled.pattern.executable !== command.executable) return undefined;
	if (!compiled.pattern.arguments.some(({ kind }) => kind === "group")) {
		return matchesBashArgumentPattern(compiled, command)
			? compiled.segments.map((_, start) => ({ start, end: start + 1 }))
			: undefined;
	}
	const args = command.arguments;
	const units = compiled.segments.map((segment) => {
		const matches = new Uint8Array(args.length + 1);
		for (let start = 0; start + segment.items.length <= args.length; start += 1) {
			if (segment.items.every((match, offset) => match(args[start + offset]))) matches[start] = 1;
		}
		return matches;
	});
	const forward = [new Uint8Array(args.length + 1)];
	forward[0][0] = 1;
	for (const [index, segment] of compiled.segments.entries()) {
		const next = segment.optional ? forward[index].slice() : new Uint8Array(args.length + 1);
		for (let start = 0; start + segment.items.length <= args.length; start += 1) {
			if (units[index][start] && (forward[index][start] || (segment.repeated && next[start]))) {
				next[start + segment.items.length] = 1;
			}
		}
		forward.push(next);
	}
	let suffix = new Uint8Array(args.length + 1);
	const repeat = compiled.pattern.repeat;
	if (repeat) {
		let suffixStart = args.length;
		while (suffixStart > 0 && compiled.repeatMatches!(args[suffixStart - 1])) suffixStart -= 1;
		for (let start = suffixStart; start <= args.length; start += 1) {
			const count = args.length - start;
			if (count >= repeat.min && (repeat.max === undefined || count <= repeat.max)) suffix[start] = 1;
		}
	} else suffix[args.length] = 1;
	if (!suffix.some((allowed, index) => allowed && forward[compiled.segments.length][index])) return undefined;
	const bindings: ({ start: number; end: number } | undefined)[] = new Array(compiled.segments.length);
	for (let index = compiled.segments.length - 1; index >= 0; index -= 1) {
		const segment = compiled.segments[index];
		const previous = new Uint8Array(args.length + 1);
		let firstStart: number | undefined;
		let firstEnd: number | undefined;
		let ambiguous = false;
		for (let start = args.length; start >= 0; start -= 1) {
			const end = start + segment.items.length;
			if ((segment.optional && suffix[start]) ||
				(units[index][start] && (suffix[end] || (segment.repeated && previous[end])))) previous[start] = 1;
			if (forward[index][start] && previous[start]) {
				if (firstStart !== undefined) ambiguous = true;
				firstStart = start;
			}
			if (forward[index + 1][start] && suffix[start]) {
				if (firstEnd !== undefined) ambiguous = true;
				firstEnd = start;
			}
		}
		bindings[index] = ambiguous ? undefined : { start: firstStart!, end: firstEnd! };
		suffix = previous;
	}
	return bindings;
}

function sameListBinding(saved: BashArgumentSet, candidate?: BashArgumentSet): candidate is BashArgumentSet {
	return candidate !== undefined && saved.option === candidate.option && saved.form === candidate.form && saved.format === candidate.format;
}

export function expandBashArgumentSets(
	compiled: CompiledBashArgumentPattern,
	command: BashArgumentCommand,
): { pattern: BashArgumentPattern; additions: { index: number; values: string[] }[] } | undefined {
	const { pattern } = compiled;
	if (pattern.executable !== command.executable || pattern.arguments.length !== command.arguments.length ||
		!pattern.arguments.some(({ kind }) => kind === "unordered-list")) return undefined;
	const recognized = suggestArgumentSets(command);
	const additions: { index: number; values: string[] }[] = [];
	const entries = [...pattern.arguments];
	for (const [index, entry] of pattern.arguments.entries()) {
		if (entry.kind === "exact" && entry.raw === command.arguments[index].raw) continue;
		if (entry.kind !== "unordered-list") return undefined;
		const candidate = recognized.get(index);
		if (!sameListBinding(entry, candidate)) return undefined;
		const approved = new Set(entry.values);
		const values = candidate.values.filter((field) => !approved.has(field));
		if (!values.length) continue;
		additions.push({ index, values });
		entries[index] = { ...entry, values: [...entry.values, ...values] };
	}
	return additions.length ? { pattern: { ...pattern, arguments: entries }, additions } : undefined;
}

export function formatBashArgumentPattern(pattern: BashArgumentPattern): string {
	const validated = compileBashArgumentPattern(pattern).pattern;
	const format = (entry: BashArgumentPattern["arguments"][number] | BashGroupItem): string => {
		if (entry.kind === "group") return `[${entry.items.map(format).join(" ")}]{${entry.min ?? 1},${entry.max ?? ""}}`;
		if (entry.kind === "wildcard") return "<literal wildcard>";
		if (entry.kind === "attached-option") return `${entry.name}=<regex ${JSON.stringify(entry.source)}>`;
		if (entry.kind === "exact") return entry.raw;
		if (entry.kind === "unordered-list") return `<${entry.option} ${entry.form} ${entry.format} ${JSON.stringify(entry.values)}>`;
		if (entry.kind === "number") return "<number>";
		if (entry.kind === "path") return entry.pattern;
		return `<${entry.kind === "expansion-regex" ? "expansion regex" : "regex"} ${JSON.stringify(entry.source)}>`;
	};
	const parts = [validated.executable, ...validated.arguments.map(format)];
	if (validated.repeat) {
		const { choice, min, max } = validated.repeat;
		parts.push(`[${format(choice)}]{${min},${max ?? ""}}`);
	}
	return parts.join(" ");
}
