import { escapeRegExp, fullMatchRegex } from "./regex.ts";
import { staticShellWord } from "./shell-word.ts";
import { getBashParser } from "./tree-sitter.ts";

export type BashArgument = { raw: string; value: string; kind?: "number" | "path" | "expansion" };
export type BashArgumentCommand = { executable: string; arguments: BashArgument[] };
export type BashArgumentChoice =
	| { kind: "number" }
	| { kind: "path"; pattern: string }
	| { kind: "regex" | "expansion-regex"; source: string };
export type BashArgumentPattern = {
	executable: string;
	arguments: ({ kind: "exact"; raw: string } | BashArgumentChoice)[];
};
export type CompiledBashArgumentPattern = {
	pattern: BashArgumentPattern;
	matches: readonly ((argument: BashArgument) => boolean)[];
};

const NON_DOT = "[A-Za-z0-9_+@%-]";
const PATH_CHARACTER = "[A-Za-z0-9._+@%-]";
const PATH_TEXT = /^[A-Za-z0-9._+@%/-]+$/;
const COMPONENT = `(?:\\.?${NON_DOT}${PATH_CHARACTER}*|\\.\\.${PATH_CHARACTER}+)`;
const RELATIVE_PATH = `${COMPONENT}(?:/${COMPONENT})*`;
const PLACEHOLDER = "<anypath>";
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;
const LITERAL_NODES = new Set(["word", "number", "string", "raw_string", "concatenation"]);
const DECLARATIONS = new Set(["declare", "typeset", "export", "readonly", "local", "unset", "unsetenv"]);

function isPlainPath(value: string): boolean {
	return PATH_TEXT.test(value) && !/^[-+@]/.test(value) &&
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

function isQuotedParameter(raw: string): boolean {
	return /^"\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})"$/.test(raw) && !CONTROL.test(raw);
}

export async function parseBashArgumentCommand(command: string): Promise<BashArgumentCommand | undefined> {
	if (CONTROL.test(command)) return undefined;
	const { parser } = await getBashParser();
	if (!parser) return undefined;
	let tree: any;
	try {
		tree = parser.parse(command);
		if (!tree) return undefined;
		const root = tree.rootNode;
		if (root.hasError || root.namedChildren.length !== 1) return undefined;
		const simple = root.namedChildren[0];
		if (simple.type !== "command" || !/^[ \t]*$/.test(command.slice(0, simple.startIndex)) ||
			!/^[ \t]*$/.test(command.slice(simple.endIndex))) return undefined;
		const name = simple.childForFieldName("name");
		if (!name || name.namedChildren.length !== 1 || !isLiteralNode(name.namedChildren[0])) return undefined;
		const executable = name.text;
		const executableValue = literalValue(executable);
		if (executableValue === undefined || DECLARATIONS.has(executableValue)) return undefined;
		const args: BashArgument[] = [];
		let previousEnd = name.endIndex;
		for (const child of simple.children) {
			if (child.startIndex === name.startIndex && child.endIndex === name.endIndex) continue;
			if (!child.isNamed || !/^[ \t]+$/.test(command.slice(previousEnd, child.startIndex))) return undefined;
			const raw = child.text;
			if (child.type === "string" && isQuotedParameter(raw)) {
				args.push({ raw, value: raw, kind: "expansion" });
			} else {
				if (!isLiteralNode(child)) return undefined;
				const value = literalValue(raw);
				if (value === undefined) return undefined;
				const kind = candidateKind(raw, value);
				args.push(kind ? { raw, value, kind } : { raw, value });
			}
			previousEnd = child.endIndex;
		}
		if (!/^[ \t]*$/.test(command.slice(previousEnd, simple.endIndex))) return undefined;
		return { executable, arguments: args };
	} catch {
		return undefined;
	} finally {
		// Native nodes cannot outlive the tree that owns them.
		tree?.delete?.();
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: string[]): boolean {
	const actual = Object.keys(value);
	return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function compileChoice(value: unknown): { choice: BashArgumentChoice; matches: (argument: BashArgument) => boolean } {
	if (!record(value)) throw new Error("Invalid Bash argument choice.");
	if (value.kind === "number" && hasKeys(value, ["kind"])) {
		const regex = fullMatchRegex("[0-9]+");
		return { choice: { kind: "number" }, matches: (argument) => argument.raw === argument.value && regex.test(argument.value) };
	}
	if (value.kind === "path" && hasKeys(value, ["kind", "pattern"]) && typeof value.pattern === "string") {
		const parts = value.pattern.split(PLACEHOLDER);
		if (parts.length !== 2 || parts.some((part) => part !== "" && !PATH_TEXT.test(part)) || !isPlainPath(parts.join("x"))) {
			throw new Error("A path pattern must contain exactly one <anypath> and plain relative path characters.");
		}
		const regex = fullMatchRegex(`${escapeRegExp(parts[0])}${RELATIVE_PATH}${escapeRegExp(parts[1])}`);
		return {
			choice: { kind: "path", pattern: value.pattern },
			matches: (argument) => argument.raw === argument.value && isPlainPath(argument.value) && regex.test(argument.value),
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

export function compileBashArgumentPattern(pattern: unknown): CompiledBashArgumentPattern {
	if (!record(pattern) || !hasKeys(pattern, ["executable", "arguments"]) || typeof pattern.executable !== "string" ||
		literalValue(pattern.executable) === undefined || DECLARATIONS.has(literalValue(pattern.executable)!) || !Array.isArray(pattern.arguments)) {
		throw new Error("Invalid Bash argument pattern.");
	}
	const entries: BashArgumentPattern["arguments"] = [];
	const matchers: ((argument: BashArgument) => boolean)[] = [];
	for (const entry of pattern.arguments) {
		if (record(entry) && entry.kind === "exact" && hasKeys(entry, ["kind", "raw"]) && typeof entry.raw === "string" &&
			(literalValue(entry.raw) !== undefined || isQuotedParameter(entry.raw))) {
			const raw = entry.raw;
			entries.push({ kind: "exact", raw });
			matchers.push((argument) => argument.raw === raw);
		} else {
			const compiled = compileChoice(entry);
			entries.push(compiled.choice);
			matchers.push(compiled.matches);
		}
	}
	if (!entries.some((entry) => entry.kind !== "exact")) throw new Error("Select at least one argument.");
	return { pattern: { executable: pattern.executable, arguments: entries }, matches: matchers };
}

export function createBashArgumentPattern(
	command: BashArgumentCommand,
	choices: ReadonlyMap<number, BashArgumentChoice>,
): BashArgumentPattern {
	if (choices.size === 0) throw new Error("Select at least one argument.");
	for (const index of choices.keys()) {
		if (!Number.isInteger(index) || index < 0 || index >= command.arguments.length) throw new Error("Invalid Bash argument index.");
	}
	for (const argument of command.arguments) {
		if (typeof argument.raw !== "string" || typeof argument.value !== "string" || (argument.kind === "expansion"
			? !isQuotedParameter(argument.raw) || argument.value !== argument.raw
			: literalValue(argument.raw) !== argument.value)) {
			throw new Error("Invalid Bash argument.");
		}
	}
	const compiled = compileBashArgumentPattern({
		executable: command.executable,
		arguments: command.arguments.map((argument, index) => choices.has(index) ? choices.get(index) : { kind: "exact", raw: argument.raw }),
	});
	if (!matchesBashArgumentPattern(compiled, command)) throw new Error("The pattern must match every complete original argument.");
	return compiled.pattern;
}

export function matchesBashArgumentPattern(compiled: CompiledBashArgumentPattern, command: BashArgumentCommand): boolean {
	return compiled.pattern.executable === command.executable && compiled.matches.length === command.arguments.length &&
		compiled.matches.every((matches, index) => matches(command.arguments[index]));
}

export function formatBashArgumentPattern(pattern: BashArgumentPattern): string {
	const validated = compileBashArgumentPattern(pattern).pattern;
	return [validated.executable, ...validated.arguments.map((entry) => {
		if (entry.kind === "exact") return entry.raw;
		if (entry.kind === "number") return "<number>";
		if (entry.kind === "path") return entry.pattern;
		return `<${entry.kind === "expansion-regex" ? "expansion regex" : "regex"} ${JSON.stringify(entry.source)}>`;
	})].join(" ");
}
