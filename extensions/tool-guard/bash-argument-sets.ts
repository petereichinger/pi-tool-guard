import type { BashArgumentChoice, BashArgumentCommand } from "./bash-argument-rules.ts";

export type BashArgumentSet = Extract<BashArgumentChoice, { kind: "set" }>;
type SetSyntax = BashArgumentSet["syntax"];
type CommandContract = {
	command: readonly string[];
	maxOperands: number;
	sets: ReadonlyMap<string, SetSyntax>;
	valued: ReadonlySet<string>;
	flags: ReadonlySet<string>;
};

const ghSets = new Map<string, SetSyntax>([["--json", "csv-fields"], ["--jq", "jq-fields"], ["-q", "jq-fields"]]);
const ghViewValues = ["--template", "-t", "--repo", "-R"];
const contracts: readonly CommandContract[] = [
	{ command: ["gh", "pr", "view"], maxOperands: 1, sets: ghSets, valued: new Set(ghViewValues), flags: new Set(["--comments", "-c", "--web", "-w"]) },
	{ command: ["gh", "pr", "list"], maxOperands: 0, sets: ghSets, flags: new Set(["--draft", "-d", "--web", "-w"]),
		valued: new Set([...ghViewValues, "--assignee", "-a", "--author", "-A", "--base", "-B", "--head", "-H", "--label", "-l", "--limit", "-L", "--search", "-S", "--state", "-s"]) },
];

export function parseBashArgumentSet(syntax: SetSyntax, value: string): string[] | undefined {
	let fields = value;
	if (syntax === "jq-fields") {
		if (!/^\s*\{[^{}]*\}\s*$/.test(value)) return undefined;
		fields = value.trim().slice(1, -1);
	}
	const values = fields.split(",").map((field) => syntax === "jq-fields" ? field.trim() : field);
	if (!values.every((field) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(field))) return undefined;
	return new Set(values).size === values.length ? values : undefined;
}

export function recognizeArgumentLayout(command: BashArgumentCommand) {
	const sets = new Map<number, BashArgumentSet>();
	const operands: number[] = [];
	const flags: number[] = [];
	const args = command.arguments;
	const contract = contracts.find(({ command: [executable, ...prefix] }) => executable === command.executable &&
		prefix.every((value, index) => args[index]?.kind !== "expansion" && args[index]?.value === value));
	if (!contract) return undefined;
	const seen = new Set<SetSyntax>();
	for (let index = contract.command.length - 1; index < args.length; index++) {
		const argument = args[index]!;
		if (argument.kind === "expansion") return undefined;
		const flag = argument.value;
		const syntax = contract.sets.get(flag);
		if (!syntax && !contract.valued.has(flag) && !contract.flags.has(flag)) {
			if (flag.startsWith("-") || operands.length >= contract.maxOperands) return undefined;
			operands.push(index);
			continue;
		}
		flags.push(index);
		if (contract.flags.has(flag)) continue;
		const value = args[++index];
		if (!value || value.kind === "expansion" || value.value.startsWith("-")) return undefined;
		if (!syntax) continue;
		if (seen.has(syntax)) return undefined;
		seen.add(syntax);
		const values = parseBashArgumentSet(syntax, value.value);
		if (values) sets.set(index, { kind: "set", syntax, values });
	}
	return { flags, operands, sets };
}

export function suggestArgumentSets(command: BashArgumentCommand): Map<number, BashArgumentSet> {
	return recognizeArgumentLayout(command)?.sets ?? new Map();
}
