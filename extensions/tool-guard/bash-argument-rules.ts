import { escapeRegExp } from "./rule-utils.ts";
import { staticShellWord } from "./shell-word.ts";
import { getBashParser } from "./tree-sitter.ts";

export type BashArgumentCandidate = {
	argumentIndex: number;
	start: number;
	end: number;
	value: string;
	kind: "number" | "path";
};

export type BashArgumentChoice = { kind: "number" } | { kind: "path"; pattern: string };

const NON_DOT = "[A-Za-z0-9_+@%-]";
const PATH_CHARACTER = "[A-Za-z0-9._+@%-]";
const PATH_TEXT = /^[A-Za-z0-9._+@%/-]+$/;
const ARGUMENT_END = "(?=[ \\t]|(?![\\s\\S]))";
const COMPONENT = `(?:\\.?${NON_DOT}${PATH_CHARACTER}*|\\.\\.${PATH_CHARACTER}+)`;
const RELATIVE_PATH = `${COMPONENT}(?:/${COMPONENT})*`;
const PATH_GUARD = `(?![-+@/])(?=${RELATIVE_PATH}${ARGUMENT_END})`;
const PLACEHOLDER = "<anypath>";
let bashParser: any;

function isPlainPath(value: string): boolean {
	return PATH_TEXT.test(value) && !/^[-+@]/.test(value) &&
		value.split("/").every((component) => component !== "" && component !== "." && component !== "..");
}

function candidateKind(value: string): BashArgumentCandidate["kind"] | undefined {
	if (/^[0-9]+$/.test(value)) return "number";
	if (isPlainPath(value) && (value.includes("/") || /\.[A-Za-z0-9][A-Za-z0-9_+@%-]*$/.test(value))) return "path";
	return undefined;
}

function collectCandidates(command: string): BashArgumentCandidate[] {
	if (!bashParser || /[\x00-\x08\x0a-\x1f\x7f]/.test(command)) return [];
	const tree = bashParser.parse(command);
	if (!tree) return [];
	try {
		const root = tree.rootNode;
		if (root.hasError || root.namedChildren.length !== 1) return [];
		const simple = root.namedChildren[0];
		if (simple.type !== "command" || !/^[ \t]*$/.test(command.slice(0, simple.startIndex)) ||
			!/^[ \t]*$/.test(command.slice(simple.endIndex))) return [];
		const name = simple.childForFieldName("name");
		if (!name || staticShellWord(name.text) === undefined) return [];
		const args: any[] = [];
		let previousEnd = name.endIndex;
		for (const child of simple.children) {
			if (child.startIndex === name.startIndex && child.endIndex === name.endIndex) continue;
			if (!child.isNamed || !["word", "number", "string", "raw_string", "concatenation"].includes(child.type) ||
				staticShellWord(child.text) === undefined || !/^[ \t]+$/.test(command.slice(previousEnd, child.startIndex))) return [];
			args.push(child);
			previousEnd = child.endIndex;
		}
		if (!/^[ \t]*$/.test(command.slice(previousEnd, simple.endIndex))) return [];
		const result: BashArgumentCandidate[] = [];
		for (const [argumentIndex, argument] of args.entries()) {
			if (!["word", "number"].includes(argument.type) || argument.namedChildren.length !== 0) continue;
			const value = command.slice(argument.startIndex, argument.endIndex);
			const kind = candidateKind(value);
			if (kind) result.push({ argumentIndex, start: argument.startIndex, end: argument.endIndex, value, kind });
		}
		return result;
	} finally {
		// Do not retain native nodes after releasing their owning tree.
		tree.delete?.();
	}
}

export async function findBashArgumentCandidates(command: string): Promise<BashArgumentCandidate[]> {
	const { parser } = await getBashParser();
	if (!parser) return [];
	bashParser = parser;
	return collectCandidates(command);
}

function compilePath(value: string, pattern: string): string {
	const parts = pattern.split(PLACEHOLDER);
	if (parts.length !== 2 || parts.some((part) => part !== "" && !PATH_TEXT.test(part))) {
		throw new Error("A path pattern must contain exactly one <anypath> and plain path characters.");
	}
	const source = `${PATH_GUARD}${escapeRegExp(parts[0])}${RELATIVE_PATH}${escapeRegExp(parts[1])}${ARGUMENT_END}`;
	if (!new RegExp(`^(?:${source})(?![\\s\\S])`).test(value)) {
		throw new Error("The path pattern must match the complete original argument.");
	}
	return source;
}

export function compileBashArgumentRule(
	command: string,
	candidates: readonly BashArgumentCandidate[],
	choices: ReadonlyMap<number, BashArgumentChoice>,
): string {
	if (choices.size === 0) throw new Error("Select at least one argument.");
	const actual = new Map(collectCandidates(command).map((candidate) => [candidate.argumentIndex, candidate]));
	const verified = new Map<number, BashArgumentCandidate>();
	for (const candidate of candidates) {
		const original = actual.get(candidate.argumentIndex);
		if (!original || verified.has(candidate.argumentIndex) || original.start !== candidate.start ||
			original.end !== candidate.end || original.value !== candidate.value || original.kind !== candidate.kind) {
			throw new Error("Invalid or stale Bash argument candidate.");
		}
		verified.set(candidate.argumentIndex, original);
	}
	const replacements: { candidate: BashArgumentCandidate; source: string }[] = [];
	for (const [argumentIndex, choice] of choices) {
		const candidate = verified.get(argumentIndex);
		if (!candidate || choice.kind !== candidate.kind) throw new Error("Invalid Bash argument choice.");
		const source = choice.kind === "number" ? "[0-9]+" : compilePath(candidate.value, choice.pattern);
		replacements.push({ candidate, source });
	}
	replacements.sort((a, b) => a.candidate.start - b.candidate.start);
	let source = "^";
	let end = 0;
	for (const replacement of replacements) {
		source += escapeRegExp(command.slice(end, replacement.candidate.start)) + replacement.source;
		end = replacement.candidate.end;
	}
	// Unlike $, this end assertion does not accept a trailing newline.
	source += `${escapeRegExp(command.slice(end))}(?![\\s\\S])`;
	if (!new RegExp(source).test(command)) throw new Error("The rule must match the complete original command.");
	return source;
}
