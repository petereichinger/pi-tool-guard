export type CliCommandFacts = {
	executable: string;
	argv: string[];
	redirects: "none" | "read" | "discard" | "write" | "unknown";
};

export type CliRuleSpec = {
	id: string;
	description?: string;
	bashCommand: {
		executable: string[];
		redirects: "read-or-discard";
		arguments: {
			options: ({ names: string[]; takes: "none" } | { names: string[]; takes: "unsigned-integer"; attached?: true })[];
			shortClusters?: true;
			operands: { type: "known-value"; min: number; max?: number };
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

export function compileCliRule(entry: unknown): CliRuleSpec {
	const invalid = (): never => { throw new Error("Invalid Bash CLI rule."); };
	if (!record(entry) || !keys(entry, ["id", "bashCommand"], ["description"]) || (typeof entry.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/.test(entry.id)) ||
		(Object.hasOwn(entry, "description") && typeof entry.description !== "string")) return invalid();
	const command = entry.bashCommand;
	if (!record(command) || !keys(command, ["executable", "redirects", "arguments"]) ||
		!Array.isArray(command.executable) || command.executable.length === 0 ||
		!Array.from(command.executable).every(text) || new Set(command.executable).size !== command.executable.length ||
		command.redirects !== "read-or-discard") return invalid();
	const args = command.arguments;
	if (!record(args) || !keys(args, ["options", "operands", "terminator", "unknownOptions"], ["shortClusters"]) ||
		(Object.hasOwn(args, "shortClusters") && args.shortClusters !== true) ||
		!Array.isArray(args.options) || args.terminator !== "--" || args.unknownOptions !== "no-match") return invalid();
	const names = new Set<string>();
	const options: CliRuleSpec["bashCommand"]["arguments"]["options"] = [];
	for (const option of args.options) {
		if (!record(option) || !keys(option, ["names", "takes"], ["attached"]) || !Array.isArray(option.names) || option.names.length === 0 ||
			(option.takes !== "none" && option.takes !== "unsigned-integer") ||
			(Object.hasOwn(option, "attached") && (option.attached !== true || option.takes !== "unsigned-integer"))) return invalid();
		for (const name of option.names) {
			if (typeof name !== "string" || !/^(?:-[A-Za-z0-9]|--[A-Za-z0-9][A-Za-z0-9-]*)(?![\s\S])/.test(name) || names.has(name)) return invalid();
			names.add(name);
		}
		options.push(option.takes === "none"
			? { names: [...option.names], takes: "none" }
			: { names: [...option.names], takes: "unsigned-integer", ...(option.attached === true ? { attached: true } : {}) });
	}
	const operands = args.operands;
	if (!record(operands) || !keys(operands, ["type", "min"], ["max"]) || operands.type !== "known-value" || !bound(operands.min) ||
		(Object.hasOwn(operands, "max") && (!bound(operands.max) || operands.max < operands.min))) return invalid();
	return {
		id: entry.id,
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		bashCommand: {
			executable: [...command.executable],
			redirects: "read-or-discard",
			arguments: {
				options,
				...(args.shortClusters === true ? { shortClusters: true } : {}),
				operands: { type: "known-value", min: operands.min, ...(typeof operands.max === "number" ? { max: operands.max } : {}) },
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
	const { options, operands, terminator, shortClusters } = rule.bashCommand.arguments;
	const seen = new Set<number>();
	let terminated = false;
	let count = 0;
	for (let index = 0; index < facts.argv.length; index += 1) {
		const value = facts.argv[index];
		if (!terminated && value === terminator) {
			terminated = true;
		} else if (!terminated && value.startsWith("-") && value !== "-") {
			const optionIndex = options.findIndex((option) => option.names.includes(value));
			if (optionIndex >= 0) {
				if (seen.has(optionIndex)) return false;
				seen.add(optionIndex);
				if (options[optionIndex].takes === "unsigned-integer") {
					const argument = facts.argv[++index];
					if (argument === undefined || !/^[0-9]+(?![\s\S])/.test(argument)) return false;
				}
				continue;
			}
			const attachedIndex = options.findIndex((option) => option.takes === "unsigned-integer" && option.attached === true &&
				option.names.some((name) => {
					const prefix = name.startsWith("--") ? `${name}=` : name;
					return value.startsWith(prefix) && /^[0-9]+(?![\s\S])/.test(value.slice(prefix.length));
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
			count += 1;
		}
	}
	return count >= operands.min && (operands.max === undefined || count <= operands.max);
}
