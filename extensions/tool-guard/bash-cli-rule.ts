import { fullMatchRegex } from "./regex.ts";

const valueTypes = ["unsigned-integer", "token", "index-list"] as const;
type OptionValue = typeof valueTypes[number];
const gitHelperPolicies = ["absent", "absent-or-trusted-defaults", "absent-or-trusted"] as const;
type GitHelperPolicy = typeof gitHelperPolicies[number];

export type CliCommandFacts = {
	executable: string;
	argv: string[];
	absolutePathGlobIndexes?: ReadonlySet<number>;
	relativePathGlobIndexes?: ReadonlySet<number>;
	withoutBraceExpansion?: Pick<CliCommandFacts, "argv" | "absolutePathGlobIndexes" | "relativePathGlobIndexes">;
	gitTargetResolved?: true;
	gitExternalHelpersAbsent?: true;
	gitOnlyStandardHelpers?: true;
	gitTargetIsCurrentTrusted?: true;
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
		gitExternalHelpers?: GitHelperPolicy;
		cwdDestination?: "inside";
		envAbsent?: string[];
		arguments: {
			prefix?: string[];
			leadingOptionPattern?: string;
			leadingOperands?: string[];
			allowOptionLikeOperands?: true;
			options: ({ names: string[]; maxOccurrences?: number | "unlimited" } & ({ takes: "none" } | { takes: OptionValue; attached?: true; attachedOnly?: true; optionalValue?: true; numericShorthand?: true; valuePattern?: string }))[];
			shortClusters?: true;
			operands: { type: "known-value"; min: number; max?: number; valuePattern?: string; absolutePathGlobs?: true; relativePathGlobs?: true | "after-operand" };
			terminator: "--";
			unknownOptions: "no-match";
		};
	};
};

export type BashAssignmentFacts = {
	assignments: readonly { name: string; value: "literal" | "exit-status" | "unknown" }[];
	exportedNames: ReadonlySet<string>;
};

export type BashAssignmentRuleSpec = {
	id: string;
	description?: string;
	bashAssignment: {
		nameNotExported: true;
		values: ("literal" | "exit-status")[];
		excludedNames: string[];
		excludedNamePrefixes: string[];
		envAbsent: string[];
	};
};

export type BashDeclarativeRuleSpec = CliRuleSpec | BashAssignmentRuleSpec;

export function compileBashDeclarativeRule(entry: unknown): BashDeclarativeRuleSpec {
	if (!record(entry) || !Object.hasOwn(entry, "bashAssignment")) return compileCliRule(entry);
	const invalid = (): never => { throw new Error("Invalid Bash assignment rule."); };
	if (!keys(entry, ["id", "bashAssignment"], ["description"]) || typeof entry.id !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/.test(entry.id) ||
		(Object.hasOwn(entry, "description") && typeof entry.description !== "string")) return invalid();
	const assignment = entry.bashAssignment;
	if (!record(assignment) || !keys(assignment, ["nameNotExported", "values", "excludedNames", "excludedNamePrefixes", "envAbsent"]) ||
		assignment.nameNotExported !== true || !Array.isArray(assignment.values) || !assignment.values.length ||
		!Array.from(assignment.values).every((value) => value === "literal" || value === "exit-status") ||
		new Set(assignment.values).size !== assignment.values.length) return invalid();
	for (const field of ["excludedNames", "excludedNamePrefixes", "envAbsent"] as const) {
		const names = assignment[field];
		if (!Array.isArray(names) || !Array.from(names).every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/.test(name)) ||
			new Set(names).size !== names.length) return invalid();
	}
	return {
		id: entry.id,
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		bashAssignment: {
			nameNotExported: true,
			values: [...assignment.values] as ("literal" | "exit-status")[],
			excludedNames: [...assignment.excludedNames as string[]],
			excludedNamePrefixes: [...assignment.excludedNamePrefixes as string[]],
			envAbsent: [...assignment.envAbsent as string[]],
		},
	};
}

export function matchesBashAssignmentRule(rule: BashAssignmentRuleSpec, facts: BashAssignmentFacts): boolean {
	const matcher = rule.bashAssignment;
	return facts.assignments.length > 0 && !matcher.envAbsent.some((name) => facts.exportedNames.has(name)) &&
		facts.assignments.every(({ name, value }) => /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/.test(name) &&
			!facts.exportedNames.has(name) && !matcher.excludedNames.includes(name) &&
			!matcher.excludedNamePrefixes.some((prefix) => name.startsWith(prefix)) &&
			value !== "unknown" && matcher.values.includes(value));
}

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
		(Object.hasOwn(command, "gitExternalHelpers") && (!gitHelperPolicies.includes(command.gitExternalHelpers as GitHelperPolicy) ||
			command.gitTarget !== "resolved")) ||
		(Object.hasOwn(command, "cwdDestination") && command.cwdDestination !== "inside")) return invalid();
	const args = command.arguments;
	if (!record(args) || !keys(args, ["options", "operands", "terminator", "unknownOptions"], ["shortClusters", "prefix", "leadingOptionPattern", "leadingOperands", "allowOptionLikeOperands"]) ||
		(Object.hasOwn(args, "leadingOptionPattern") && !validPattern(args.leadingOptionPattern)) ||
		(Object.hasOwn(args, "leadingOperands") && (!Array.isArray(args.leadingOperands) || !args.leadingOperands.length || !Array.from(args.leadingOperands).every(validPattern))) ||
		(Object.hasOwn(args, "prefix") && (!Array.isArray(args.prefix) || !args.prefix.length || !Array.from(args.prefix).every(text))) ||
		(Object.hasOwn(args, "allowOptionLikeOperands") && (args.allowOptionLikeOperands !== true || !Array.isArray(args.options) || args.options.length !== 0)) ||
		(Object.hasOwn(args, "shortClusters") && args.shortClusters !== true) ||
		!Array.isArray(args.options) || args.terminator !== "--" || args.unknownOptions !== "no-match") return invalid();
	const names = new Set<string>();
	let hasNumericShorthand = false;
	const options: CliRuleSpec["bashCommand"]["arguments"]["options"] = [];
	for (const option of args.options) {
		if (!record(option) || !keys(option, ["names", "takes"], ["attached", "attachedOnly", "optionalValue", "numericShorthand", "valuePattern", "maxOccurrences"]) || !Array.isArray(option.names) || option.names.length === 0 ||
			(Object.hasOwn(option, "maxOccurrences") && option.maxOccurrences !== "unlimited" && (!bound(option.maxOccurrences) || option.maxOccurrences < 1)) ||
			(option.takes !== "none" && !valueTypes.includes(option.takes as OptionValue)) ||
			(Object.hasOwn(option, "attached") && (option.attached !== true || option.takes === "none")) ||
			(Object.hasOwn(option, "attachedOnly") && (option.attachedOnly !== true || option.attached !== true || Object.hasOwn(option, "optionalValue"))) ||
			(Object.hasOwn(option, "optionalValue") && (option.optionalValue !== true || option.attached !== true)) ||
			(Object.hasOwn(option, "numericShorthand") && (option.numericShorthand !== true || option.takes !== "unsigned-integer" || hasNumericShorthand)) ||
			(Object.hasOwn(option, "valuePattern") && (option.takes === "none" || !validPattern(option.valuePattern)))) return invalid();
		hasNumericShorthand ||= option.numericShorthand === true;
		for (const name of option.names) {
			if (typeof name !== "string" || names.has(name) ||
				(!/^(?:-[A-Za-z0-9]|--[A-Za-z0-9][A-Za-z0-9-]*)(?![\s\S])/.test(name) &&
					!(option.takes === "none" && /^--[A-Za-z0-9][A-Za-z0-9-]*=[^\s\0]+(?![\s\S])/.test(name)))) return invalid();
			names.add(name);
		}
		const common: { names: string[]; maxOccurrences?: number | "unlimited" } = { names: [...option.names] };
		if (typeof option.maxOccurrences === "number" || option.maxOccurrences === "unlimited") common.maxOccurrences = option.maxOccurrences;
		options.push(option.takes === "none"
			? { ...common, takes: "none" }
			: { ...common, takes: option.takes as OptionValue, ...(option.attached === true ? { attached: true } : {}),
				...(option.attachedOnly === true ? { attachedOnly: true } : {}),
				...(option.optionalValue === true ? { optionalValue: true } : {}),
				...(option.numericShorthand === true ? { numericShorthand: true } : {}),
				...(typeof option.valuePattern === "string" ? { valuePattern: option.valuePattern } : {}) });
	}
	if (hasNumericShorthand && [...names].some((name) => /^-[0-9]$/.test(name))) return invalid();
	const operands = args.operands;
	if (!record(operands) || !keys(operands, ["type", "min"], ["max", "valuePattern", "absolutePathGlobs", "relativePathGlobs"]) ||
		["absolutePathGlobs", "relativePathGlobs"].some((key) => Object.hasOwn(operands, key) &&
			((operands[key] !== true && !(key === "relativePathGlobs" && operands[key] === "after-operand")) ||
				Object.hasOwn(operands, "max") || Object.hasOwn(operands, "valuePattern") || args.allowOptionLikeOperands === true)) ||
		(Object.hasOwn(operands, "valuePattern") && !validPattern(operands.valuePattern)) || operands.type !== "known-value" || !bound(operands.min) ||
		(Object.hasOwn(operands, "max") && (!bound(operands.max) || operands.max < operands.min))) return invalid();
	return {
		id: entry.id,
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		bashCommand: {
			executable: [...command.executable],
			redirects: "read-or-discard",
			...(command.gitTarget === "resolved" ? { gitTarget: "resolved" } : {}),
			...(command.gitExternalHelpers ? { gitExternalHelpers: command.gitExternalHelpers as GitHelperPolicy } : {}),
			...(Array.isArray(command.envAbsent) ? { envAbsent: [...command.envAbsent] } : {}),
			...(command.cwdDestination === "inside" ? { cwdDestination: "inside" } : {}),
			arguments: {
				options,
				...(Array.isArray(args.prefix) ? { prefix: [...args.prefix] } : {}),
				...(typeof args.leadingOptionPattern === "string" ? { leadingOptionPattern: args.leadingOptionPattern } : {}),
				...(Array.isArray(args.leadingOperands) ? { leadingOperands: [...args.leadingOperands] } : {}),
				...(args.allowOptionLikeOperands === true ? { allowOptionLikeOperands: true } : {}),
				...(args.shortClusters === true ? { shortClusters: true } : {}),
				operands: { type: "known-value", min: operands.min, ...(typeof operands.max === "number" ? { max: operands.max } : {}),
					...(typeof operands.valuePattern === "string" ? { valuePattern: operands.valuePattern } : {}),
					...(operands.absolutePathGlobs === true ? { absolutePathGlobs: true } : {}),
					...(operands.relativePathGlobs === true || operands.relativePathGlobs === "after-operand"
						? { relativePathGlobs: operands.relativePathGlobs } : {}) },
				terminator: "--",
				unknownOptions: "no-match",
			},
		},
	};
}

export function matchesCliRule(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	return !failsGitHelperCheck(rule, facts) && matchesCliRuleOtherwise(rule, facts);
}

export function isCliRuleBlockedOnlyByGitHelpers(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	return failsGitHelperCheck(rule, facts) && matchesCliRuleOtherwise(rule, facts);
}

function failsGitHelperCheck(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	const helperPolicy = rule.bashCommand.gitExternalHelpers;
	const allowsConfiguredHelpers = facts.gitTargetIsCurrentTrusted && (helperPolicy === "absent-or-trusted" ||
		(helperPolicy === "absent-or-trusted-defaults" && facts.gitOnlyStandardHelpers));
	return Boolean(helperPolicy && !facts.gitExternalHelpersAbsent && !allowsConfiguredHelpers);
}

function matchesCliRuleOtherwise(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	// Bash can disable brace expansion; the same rule must cover either argument vector.
	return matchesCliInvocation(rule, facts) && (!facts.withoutBraceExpansion ||
		matchesCliInvocation(rule, { ...facts, absolutePathGlobIndexes: undefined, relativePathGlobIndexes: undefined, ...facts.withoutBraceExpansion }));
}

function matchesCliInvocation(rule: CliRuleSpec, facts: CliCommandFacts): boolean {
	if (!rule.bashCommand.executable.includes(facts.executable) ||
		!["none", "read", "discard"].includes(facts.redirects) || !Array.isArray(facts.argv) ||
		!Array.from(facts.argv).every((value) => typeof value === "string" && !value.includes("\0"))) return false;
	if ((rule.bashCommand.gitTarget && !facts.gitTargetResolved) ||
		(rule.bashCommand.cwdDestination && facts.cwdDestination !== rule.bashCommand.cwdDestination) ||
		(rule.bashCommand.envAbsent && (!facts.envKeys || rule.bashCommand.envAbsent.some((name) => facts.envKeys!.has(name))))) return false;
	const { options, operands, terminator, shortClusters, prefix = [], leadingOptionPattern, leadingOperands = [], allowOptionLikeOperands } = rule.bashCommand.arguments;
	const literal = (index: number) => facts.absolutePathGlobIndexes?.has(index) || facts.relativePathGlobIndexes?.has(index)
		? undefined : facts.argv[index];
	let start = 0;
	if (leadingOptionPattern !== undefined) {
		const first = literal(start++);
		if (!first || first === terminator || first.length < 2 || !first.startsWith("-") || !fullMatchRegex(leadingOptionPattern).test(first)) return false;
	}
	if (!prefix.every((value, index) => literal(start + index) === value)) return false;
	start += prefix.length;
	if (!leadingOperands.every((source, index) => {
		const value = literal(start + index);
		return value !== undefined && !value.startsWith("-") && fullMatchRegex(source).test(value);
	})) return false;
	start += leadingOperands.length;
	const operandPattern = operands.valuePattern === undefined ? undefined : fullMatchRegex(operands.valuePattern);
	const occurrences = new Map<number, number>();
	const takeOption = (index: number) => {
		const max = options[index]!.maxOccurrences ?? 1;
		if (max === "unlimited") return true;
		const count = (occurrences.get(index) ?? 0) + 1;
		if (count > max) return false;
		occurrences.set(index, count);
		return true;
	};
	let terminated = false;
	let count = 0;
	for (let index = start; index < facts.argv.length; index += 1) {
		const value = literal(index);
		if (value === undefined) {
			// Globs may expand to zero or many paths, so they do not count as known operands.
			if (facts.absolutePathGlobIndexes?.has(index) ? !operands.absolutePathGlobs || count === 0
				: !operands.relativePathGlobs || !facts.relativePathGlobIndexes?.has(index) ||
					(operands.relativePathGlobs === "after-operand" && count === 0)) return false;
			continue;
		}
		if (!allowOptionLikeOperands && !terminated && value === terminator) {
			terminated = true;
		} else if (!allowOptionLikeOperands && !terminated && value.startsWith("-") && value !== "-") {
			const optionIndex = options.findIndex((option) => option.names.includes(value));
			if (optionIndex >= 0) {
				if (!takeOption(optionIndex)) return false;
				const option = options[optionIndex];
				if (option.takes !== "none" && !option.optionalValue) {
					if (option.attachedOnly) return false;
					const argument = literal(++index);
					if (argument === undefined || !matchesValue(option.takes, argument, option.valuePattern)) return false;
				}
				continue;
			}
			const inlineIndex = options.findIndex((option) => {
				if (option.takes === "none") return false;
				const { takes, valuePattern } = option;
				return (option.numericShorthand === true && matchesValue("unsigned-integer", value.slice(1), valuePattern)) ||
					(option.attached === true && option.names.some((name) => {
						const prefix = name.startsWith("--") ? `${name}=` : name;
						return value.startsWith(prefix) && (value.length > prefix.length || option.attachedOnly === true) &&
							matchesValue(takes, value.slice(prefix.length), valuePattern);
					}));
			});
			if (inlineIndex >= 0) {
				if (!takeOption(inlineIndex)) return false;
				continue;
			}
			if (!shortClusters || !/^-[A-Za-z0-9]{2,}(?![\s\S])/.test(value)) return false;
			for (const flag of value.slice(1)) {
				const flagIndex = options.findIndex((option) => option.takes === "none" && option.names.includes(`-${flag}`));
				if (flagIndex < 0 || !takeOption(flagIndex)) return false;
			}
		} else {
			if (operandPattern && !operandPattern.test(value)) return false;
			count += 1;
		}
	}
	return count >= operands.min && (operands.max === undefined || count <= operands.max);
}
