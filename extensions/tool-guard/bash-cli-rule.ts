import { fullMatchRegex } from "./regex.ts";

const valueTypes = ["unsigned-integer", "token", "index-list"] as const;
type OptionValue = typeof valueTypes[number];

export type CliCommandFacts = {
	executable: string;
	argv: string[];
	gitTargetResolved?: true;
	gitExternalHelpersAbsent?: true;
	cwdDestination?: "inside" | "outside";
	envKeys?: ReadonlySet<string>;
	redirects: "none" | "read" | "discard" | "write" | "unknown";
};

export type CliRuleSpec = {
	id: string;
	description?: string;
	bashCommand: {
		executable: string[];
		redirects: "read-or-discard";
		gitTarget?: "resolved";
		gitExternalHelpers?: "absent";
		cwdDestination?: "inside";
		envAbsent?: string[];
		arguments: {
			prefix?: string[];
			leadingOperands?: string[];
			allowOptionLikeOperands?: true;
			options: ({ names: string[]; takes: "none" } | { names: string[]; takes: OptionValue; attached?: true; valuePattern?: string })[];
			shortClusters?: true;
			operands: { type: "known-value"; min: number; max?: number; valuePattern?: string };
			terminator: "--";
			unknownOptions: "no-match";
		};
	};
};

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function keys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
	return required.every((key) => Object.hasOwn(value, key)) &&
		Reflect.ownKeys(value).every((key) => typeof key === "string" && (required.includes(key) || optional.includes(key)));
}

function text(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function bound(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPattern(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try { fullMatchRegex(value); return true; } catch { return false; }
}

function matchesValue(type: OptionValue, value: string, pattern?: string): boolean {
	if (type === "unsigned-integer" && !/^[0-9]+(?![\s\S])/.test(value)) return false;
	if (type === "index-list" && !/^(?:[0-9]+(?:-[0-9]*)?|-[0-9]+)(?:,(?:[0-9]+(?:-[0-9]*)?|-[0-9]+))*(?![\s\S])/.test(value)) return false;
	if (type === "token" && value.startsWith("-")) return false;
	return pattern === undefined || fullMatchRegex(pattern).test(value);
}

export function compileCliRule(entry: unknown): CliRuleSpec {
	const invalid = (): never => { throw new Error("Invalid Bash CLI rule."); };
	if (!record(entry) || !keys(entry, ["id", "bashCommand"], ["description"]) || (typeof entry.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/.test(entry.id)) ||
		(Object.hasOwn(entry, "description") && typeof entry.description !== "string")) return invalid();
	const command = entry.bashCommand;
	if (!record(command) || !keys(command, ["executable", "redirects", "arguments"], ["gitTarget", "gitExternalHelpers", "cwdDestination", "envAbsent"]) ||
		(Object.hasOwn(command, "envAbsent") && (!Array.isArray(command.envAbsent) || !command.envAbsent.length ||
			!Array.from(command.envAbsent).every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/.test(name)))) ||
		!Array.isArray(command.executable) || command.executable.length === 0 ||
		!Array.from(command.executable).every(text) || new Set(command.executable).size !== command.executable.length ||
		command.redirects !== "read-or-discard" ||
		(Object.hasOwn(command, "gitTarget") && command.gitTarget !== "resolved") ||
		(Object.hasOwn(command, "gitExternalHelpers") && (command.gitExternalHelpers !== "absent" || command.gitTarget !== "resolved")) ||
		(Object.hasOwn(command, "cwdDestination") && command.cwdDestination !== "inside")) return invalid();
	const args = command.arguments;
	if (!record(args) || !keys(args, ["options", "operands", "terminator", "unknownOptions"], ["shortClusters", "prefix", "leadingOperands", "allowOptionLikeOperands"]) ||
		(Object.hasOwn(args, "leadingOperands") && (!Array.isArray(args.leadingOperands) || !args.leadingOperands.length || !Array.from(args.leadingOperands).every(validPattern))) ||
		(Object.hasOwn(args, "prefix") && (!Array.isArray(args.prefix) || !args.prefix.length || !Array.from(args.prefix).every(text))) ||
		(Object.hasOwn(args, "allowOptionLikeOperands") && (args.allowOptionLikeOperands !== true || !Array.isArray(args.options) || args.options.length !== 0)) ||
		(Object.hasOwn(args, "shortClusters") && args.shortClusters !== true) ||
		!Array.isArray(args.options) || args.terminator !== "--" || args.unknownOptions !== "no-match") return invalid();
	const names = new Set<string>();
	const options: CliRuleSpec["bashCommand"]["arguments"]["options"] = [];
	for (const option of args.options) {
		if (!record(option) || !keys(option, ["names", "takes"], ["attached", "valuePattern"]) || !Array.isArray(option.names) || option.names.length === 0 ||
			(option.takes !== "none" && !valueTypes.includes(option.takes as OptionValue)) ||
			(Object.hasOwn(option, "attached") && (option.attached !== true || option.takes === "none")) ||
			(Object.hasOwn(option, "valuePattern") && (option.takes === "none" || !validPattern(option.valuePattern)))) return invalid();
		for (const name of option.names) {
			if (typeof name !== "string" || !/^(?:-[A-Za-z0-9]|--[A-Za-z0-9][A-Za-z0-9-]*)(?![\s\S])/.test(name) || names.has(name)) return invalid();
			names.add(name);
		}
		options.push(option.takes === "none"
			? { names: [...option.names], takes: "none" }
			: { names: [...option.names], takes: option.takes as OptionValue, ...(option.attached === true ? { attached: true } : {}),
				...(typeof option.valuePattern === "string" ? { valuePattern: option.valuePattern } : {}) });
	}
	const operands = args.operands;
	if (!record(operands) || !keys(operands, ["type", "min"], ["max", "valuePattern"]) ||
		(Object.hasOwn(operands, "valuePattern") && !validPattern(operands.valuePattern)) || operands.type !== "known-value" || !bound(operands.min) ||
		(Object.hasOwn(operands, "max") && (!bound(operands.max) || operands.max < operands.min))) return invalid();
	return {
		id: entry.id,
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		bashCommand: {
			executable: [...command.executable],
			redirects: "read-or-discard",
			...(command.gitTarget === "resolved" ? { gitTarget: "resolved" } : {}),
			...(command.gitExternalHelpers === "absent" ? { gitExternalHelpers: "absent" } : {}),
			...(Array.isArray(command.envAbsent) ? { envAbsent: [...command.envAbsent] } : {}),
			...(command.cwdDestination === "inside" ? { cwdDestination: "inside" } : {}),
			arguments: {
				options,
				...(Array.isArray(args.prefix) ? { prefix: [...args.prefix] } : {}),
				...(Array.isArray(args.leadingOperands) ? { leadingOperands: [...args.leadingOperands] } : {}),
				...(args.allowOptionLikeOperands === true ? { allowOptionLikeOperands: true } : {}),
				...(args.shortClusters === true ? { shortClusters: true } : {}),
				operands: { type: "known-value", min: operands.min, ...(typeof operands.max === "number" ? { max: operands.max } : {}),
					...(typeof operands.valuePattern === "string" ? { valuePattern: operands.valuePattern } : {}) },
				terminator: "--",
				unknownOptions: "no-match",
			},
		},
	};
}

export function matchesCliRule(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	if (!rule.bashCommand.executable.includes(facts.executable) ||
		!["none", "read", "discard"].includes(facts.redirects) || !Array.isArray(facts.argv) ||
		!Array.from(facts.argv).every((value) => typeof value === "string" && !value.includes("\0"))) return false;
	if ((rule.bashCommand.gitTarget && !facts.gitTargetResolved) ||
		(rule.bashCommand.gitExternalHelpers && !facts.gitExternalHelpersAbsent) ||
		(rule.bashCommand.cwdDestination && facts.cwdDestination !== rule.bashCommand.cwdDestination) ||
		(rule.bashCommand.envAbsent && (!facts.envKeys || rule.bashCommand.envAbsent.some((name) => facts.envKeys!.has(name))))) return false;
	const { options, operands, terminator, shortClusters, prefix = [], leadingOperands = [], allowOptionLikeOperands } = rule.bashCommand.arguments;
	if (!prefix.every((value, index) => facts.argv[index] === value)) return false;
	if (!leadingOperands.every((source, index) => {
		const value = facts.argv[prefix.length + index];
		return value !== undefined && !value.startsWith("-") && fullMatchRegex(source).test(value);
	})) return false;
	const operandPattern = operands.valuePattern === undefined ? undefined : fullMatchRegex(operands.valuePattern);
	const seen = new Set<number>();
	let terminated = false;
	let count = 0;
	for (let index = prefix.length + leadingOperands.length; index < facts.argv.length; index += 1) {
		const value = facts.argv[index];
		if (!allowOptionLikeOperands && !terminated && value === terminator) {
			terminated = true;
		} else if (!allowOptionLikeOperands && !terminated && value.startsWith("-") && value !== "-") {
			const optionIndex = options.findIndex((option) => option.names.includes(value));
			if (optionIndex >= 0) {
				if (seen.has(optionIndex)) return false;
				seen.add(optionIndex);
				const option = options[optionIndex];
				if (option.takes !== "none") {
					const argument = facts.argv[++index];
					if (argument === undefined || !matchesValue(option.takes, argument, option.valuePattern)) return false;
				}
				continue;
			}
			const attachedIndex = options.findIndex((option) => option.takes !== "none" && option.attached === true &&
				option.names.some((name) => {
					const prefix = name.startsWith("--") ? `${name}=` : name;
					return value.length > prefix.length && value.startsWith(prefix) && matchesValue(option.takes as OptionValue, value.slice(prefix.length), option.valuePattern);
				}));
			if (attachedIndex >= 0) {
				if (seen.has(attachedIndex)) return false;
				seen.add(attachedIndex);
				continue;
			}
			if (!shortClusters || !/^-[A-Za-z0-9]{2,}(?![\s\S])/.test(value)) return false;
			for (const flag of value.slice(1)) {
				const flagIndex = options.findIndex((option) => option.takes === "none" && option.names.includes(`-${flag}`));
				if (flagIndex < 0 || seen.has(flagIndex)) return false;
				seen.add(flagIndex);
			}
		} else {
			if (operandPattern && !operandPattern.test(value)) return false;
			count += 1;
		}
	}
	return count >= operands.min && (operands.max === undefined || count <= operands.max);
}
