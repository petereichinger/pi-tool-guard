import type { BashArgumentChoice, BashArgumentCommand } from "./bash-argument-rules.ts";

export type BashArgumentSet = Extract<BashArgumentChoice, { kind: "unordered-list" }>;

export const listOptionName = /^--?[A-Za-z0-9][A-Za-z0-9-]*(?![\s\S])/;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/;

export function validListMembers(format: BashArgumentSet["format"], values: unknown): values is string[] {
	return Array.isArray(values) && values.length > 0 && Array.from(values).every((field) =>
		typeof field === "string" && (format === "json" || identifier.test(field))) && new Set(values).size === values.length;
}

export function formatListMembers(values: readonly string[]): string {
	return values.map((value) => identifier.test(value) ? value : JSON.stringify(value)).join(", ");
}

function parseBashArgumentSet(format: BashArgumentSet["format"], value: string): string[] | undefined {
	let fields: unknown;
	if (format === "json") {
		try { fields = JSON.parse(value); } catch { return undefined; }
	} else {
		if (format === "braces") {
			if (!/^\{[^{}]*\}$/.test(value)) return undefined;
			value = value.slice(1, -1);
		}
		fields = value.split(",").map((field) => format === "braces" ? field.trim() : field);
	}
	return validListMembers(format, fields) ? fields : undefined;
}

export function suggestArgumentSets(command: BashArgumentCommand): Map<number, BashArgumentSet> {
	const result = new Map<number, BashArgumentSet>();
	const args = command.arguments;
	if (args.some(({ kind }) => kind === "expansion")) return result;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg.value === "--") break;
		const equal = arg.value.indexOf("=");
		const name = equal < 0 ? arg.value : arg.value.slice(0, equal);
		if (!listOptionName.test(name)) continue;
		const form = equal < 0 ? "separate" : "attached";
		const valueIndex = form === "attached" ? index : index + 1;
		const valueArg = args[valueIndex];
		if (!valueArg) continue;
		const value = form === "attached" ? arg.value.slice(equal + 1) : valueArg.value;
		if (form === "separate" && value.startsWith("-")) continue;
		for (const format of ["json", "braces", "csv"] as const) {
			const values = parseBashArgumentSet(format, value);
			if (!values) continue;
			result.set(valueIndex, { kind: "unordered-list", option: name, form, format, values });
			break;
		}
		if (form === "separate") index++;
	}
	return result;
}
