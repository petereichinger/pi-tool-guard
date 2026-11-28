import type { BashArgument, BashArgumentCommand } from "./bash-argument-rules.ts";
import { fullMatchRegex } from "./regex.ts";
import { staticShellWord } from "./shell-word.ts";

export type Group = {
	start: number;
	end: number;
	kind: "path" | "number" | "url" | "options" | "operands";
	option?: { name: string; style: "attached" | "separate" };
	pathspecs?: true;
};

const pathCharacter = "[^\\x00-\\x1f\\x7f-\\x9f:<>|?*]";
const segmentCharacter = "[^\\x00-\\x1f\\x7f-\\x9f:<>|?*/\\\\]";
const extensionCharacter = "[^\\x00-\\x20\\x7f-\\x9f:<>|?*./\\\\]";
export const pathShapeSource = `(?![-+@])(?:[A-Za-z]:[\\\\/]${pathCharacter}*|${segmentCharacter}*[\\\\/]${pathCharacter}*|${segmentCharacter}*\\.${extensionCharacter}+|\\.\\.?)`;
export const urlShapeSource = "[A-Za-z][A-Za-z0-9+.-]*://[^\\s\\x00-\\x1f\\x7f-\\x9f<>]+";

const pathShape = fullMatchRegex(pathShapeSource);
const urlShape = fullMatchRegex(urlShapeSource);
const compilerOptions = new Map([["-I", "path"], ["-L", "path"]] as const);
const separateOptions = new Map<string, ReadonlyMap<string, "path" | "glob">>([
	["gcc", compilerOptions],
	["g++", compilerOptions],
	["clang", compilerOptions],
	["clang++", compilerOptions],
	["rg", new Map([["-g", "glob"], ["--glob", "glob"]] as const)],
]);

function commandName(parsed: BashArgumentCommand): string | undefined {
	return staticShellWord(parsed.executable)?.split(/[\\/]/).at(-1);
}

export function isPathOption(parsed: BashArgumentCommand, group: Group): boolean {
	return group.option?.style === "separate" && separateOptions.get(commandName(parsed) ?? "")?.get(group.option.name) === "path";
}

export const directoryValueSource = `(?:${pathShapeSource}|(?![-+@]| +(?=[^\\s\\S]))${segmentCharacter}+)`;

function valueKind(argument: BashArgument): "path" | "number" | "url" | undefined {
	if (argument.kind === "expansion") return undefined;
	if (/^[0-9]+$/.test(argument.value)) return "number";
	if (urlShape.test(argument.value)) return "url";
	if (pathShape.test(argument.value)) return "path";
	return undefined;
}

export function canMakeFlagOptional(parsed: BashArgumentCommand, index: number): boolean {
	const argument = parsed.arguments[index];
	return argument !== undefined && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(argument.raw) &&
		!parsed.arguments.slice(0, index).some(({ value }) => value === "--");
}

export function suggestedGroups(parsed: BashArgumentCommand | undefined): Group[] {
	if (!parsed) return [];
	const args = parsed.arguments;
	const executable = commandName(parsed);
	const knownOptions = executable === undefined ? undefined : separateOptions.get(executable);
	const gitAdd = executable === "git" && args[0]?.value === "add";
	const separator = args.findIndex(({ raw }) => raw === "--");
	const end = separator < 0 ? args.length : separator;
	const groups: Group[] = [];
	const attachedName = (index: number): string | undefined => args[index]?.kind === "expansion"
		? undefined : /^(--[A-Za-z0-9][A-Za-z0-9-]*)=/.exec(args[index]?.value ?? "")?.[1];
	const separatePair = (index: number, name: string): boolean => index + 1 < end &&
		args[index].raw === name &&
		args[index + 1].kind !== "expansion" && !args[index + 1].value.startsWith("-");

	for (let start = 0; start < end;) {
		const name = attachedName(start);
		if (name !== undefined) {
			let next = start + 1;
			while (next < end && attachedName(next) === name) next++;
			if (next - start > 1) groups.push({ start, end: next, kind: "options", option: { name, style: "attached" } });
			start = next;
			continue;
		}
		const separateName = args[start].value;
		if (knownOptions?.has(separateName) && separatePair(start, separateName)) {
			let next = start + 2;
			while (separatePair(next, separateName)) next += 2;
			groups.push({ start, end: next, kind: "options", option: { name: separateName, style: "separate" } });
			start = next;
			continue;
		}
		const kind = valueKind(args[start]);
		let next = start + 1;
		if (kind !== undefined) {
			while (next < end && valueKind(args[next]) === kind) next++;
			if (next - start > 1) groups.push({ start, end: next, kind, ...(gitAdd && kind === "path" ? { pathspecs: true } : {}) });
		}
		start = next;
	}
	if (separator >= 0 && separator + 1 < args.length) {
		const start = separator + 1;
		const kind = valueKind(args[start]);
		const homogeneous = kind !== undefined && args.slice(start).every((argument) => valueKind(argument) === kind);
		groups.push({ start, end: args.length, kind: homogeneous ? kind : "operands", ...(gitAdd ? { pathspecs: true } : {}) });
	}
	return groups;
}
