import { compileBashArgumentPattern, formatBashArgumentPattern, matchesBashArgumentPattern } from "./bash-argument-rules.ts";
import { compileGhGraphqlPattern, matchesGhGraphqlPattern } from "./gh-graphql-rule.ts";
import { compileBashDeclarativeRule, matchesBashAssignmentRule, matchesCliRule, type BashAssignmentFacts, type CliCommandFacts } from "./bash-cli-rule.ts";
import type { BashCommandRisk, BashInvocation, BashRule, BashRuleList, BashRuleScope, StoredBashRule } from "./types.ts";

export const scopeLabels = { session: "Session", directory: "Directory", repo: "Repo", global: "Global" };

const originalStoredRules = new WeakMap<BashRule, StoredBashRule>();

function exactArguments(facts: CliCommandFacts): boolean {
	return !facts.absolutePathGlobIndexes?.size && !facts.relativePathGlobIndexes?.size;
}

export function exactInvocationRule(facts: CliCommandFacts | undefined): { bashInvocation: BashInvocation } | undefined {
	if (!facts || !facts.executable || !exactArguments(facts) || facts.withoutBraceExpansion ||
		facts.redirects === "unknown" || facts.redirects === "write" || (facts.executable === "git" && !facts.gitTargetResolved)) return undefined;
	return { bashInvocation: { executable: facts.executable, argv: [...facts.argv] } };
}

function compileInvocation(entry: unknown): BashInvocation {
	const invocation = entry as Partial<BashInvocation> | undefined;
	const argument = (value: unknown) => typeof value === "string" && !value.includes("\0");
	if (!invocation || typeof invocation !== "object" || Object.keys(invocation).length !== 2 ||
		!invocation.executable || !argument(invocation.executable) || !Array.isArray(invocation.argv) || !Array.from(invocation.argv).every(argument)) {
		throw new Error("Expected a Bash invocation with a literal executable and argument vector");
	}
	return { executable: invocation.executable, argv: [...invocation.argv] };
}

export function compileStoredBashRule(entry: unknown, scope: BashRuleScope | "system", list: BashRuleList): BashRule {
	const object = entry && typeof entry === "object" && !Array.isArray(entry)
		? entry as Record<string, unknown> : undefined;
	const description = typeof object?.description === "string" ? object.description : undefined;
	let rule: BashRule;
	if (isLegacyRegexRule(entry)) throw new Error("Full-command regex rules are unsupported; use structured Bash rules");
	if (isLegacyArgumentSetRule(entry)) throw new Error("Tool-specific Bash argument-set rules are unsupported; save a new unordered-list rule");
	if (object && ("bashCommand" in object || "bashAssignment" in object)) {
		const cliRule = compileBashDeclarativeRule(object);
		if (list === "deny" && (scope === "system" || "bashAssignment" in cliRule)) throw new Error("A declarative deny must match a Bash command");
		rule = { cliRule, description, scope, list };
	} else if (scope === "system") {
		throw new Error("System rules must use a declarative Bash command matcher");
	} else if (object && "bashInvocation" in object) {
		if (Object.keys(object).some((key) => key !== "bashInvocation" && key !== "description")) throw new Error("Unexpected invocation rule field");
		rule = { invocation: compileInvocation(object.bashInvocation), scope, list, description };
	} else if (object && "argumentPattern" in object) {
		if (list !== "allow") throw new Error("Argument editor rules are only supported in allow lists");
		const pattern = object.argumentPattern as Record<string, unknown> | undefined;
		const argumentPattern = pattern?.kind === "gh-graphql"
			? { graphqlPattern: compileGhGraphqlPattern(pattern) }
			: compileBashArgumentPattern(pattern);
		rule = { argumentPattern, scope, list, description };
	} else throw new Error("Expected a structured Bash rule");
	originalStoredRules.set(rule, structuredClone(entry) as StoredBashRule);
	return rule;
}

export function isLegacyRegexRule(entry: unknown): boolean {
	return typeof entry === "string" ||
		(entry !== null && typeof entry === "object" && !Array.isArray(entry) && "source" in entry);
}

function isLegacyArgumentSetRule(entry: unknown): boolean {
	const args = (entry as { argumentPattern?: { arguments?: unknown } } | undefined)?.argumentPattern?.arguments;
	return Array.isArray(args) && args.some((argument) => argument?.kind === "set");
}

export function isLegacyBashRule(entry: unknown): boolean {
	return isLegacyRegexRule(entry) || isLegacyArgumentSetRule(entry);
}

export function compileStoredBashRules(
	entries: readonly unknown[] | undefined,
	scope: BashRuleScope,
	list: BashRuleList,
	label: string,
): { rules: BashRule[]; errors: string[] } {
	const rules: BashRule[] = [];
	const errors: string[] = [];
	for (const [index, entry] of (entries ?? []).entries()) {
		if (isLegacyBashRule(entry)) continue;
		try {
			rules.push(compileStoredBashRule(entry, scope, list));
		} catch (error: unknown) {
			errors.push(`${label}: ignored ${scope} ${list} rule #${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { rules, errors };
}

export function storedBashRule(rule: BashRule): StoredBashRule {
	if (rule.argumentPattern !== undefined && rule.list !== "allow") {
		throw new Error("structured argument rules are only supported in allow lists");
	}
	const original = originalStoredRules.get(rule);
	if (original !== undefined) return structuredClone(original);
	if (rule.cliRule) return structuredClone(rule.cliRule);
	const description = rule.description === undefined ? {} : { description: rule.description };
	return rule.argumentPattern !== undefined
		? { argumentPattern: structuredClone("graphqlPattern" in rule.argumentPattern ? rule.argumentPattern.graphqlPattern : rule.argumentPattern.pattern), ...description }
		: { bashInvocation: structuredClone(rule.invocation), ...description };
}

export function matchingBashRule(rules: BashRule[], getArgumentCommand?: BashCommandRisk["getArgumentCommand"], facts?: CliCommandFacts, assignmentFacts?: BashAssignmentFacts): BashRule | undefined {
	return rules.find((rule) => {
		if (rule.cliRule) return "bashAssignment" in rule.cliRule
			? assignmentFacts !== undefined && matchesBashAssignmentRule(rule.cliRule, assignmentFacts)
			: facts !== undefined && matchesCliRule(rule.cliRule, facts);
		if (rule.argumentPattern !== undefined) {
			const argumentCommand = rule.list === "allow" && getArgumentCommand?.();
			if (!argumentCommand) return false;
			return "graphqlPattern" in rule.argumentPattern ? matchesGhGraphqlPattern(rule.argumentPattern.graphqlPattern, argumentCommand)
				: matchesBashArgumentPattern(rule.argumentPattern, argumentCommand);
		}
		if (!facts || facts.executable !== rule.invocation.executable) return false;
		if (rule.list === "allow" && (facts.redirects === "unknown" || facts.redirects === "write" ||
			(facts.executable === "git" && !facts.gitTargetResolved))) return false;
		const matches = (args: Pick<CliCommandFacts, "argv" | "absolutePathGlobIndexes" | "relativePathGlobIndexes">) =>
			!args.absolutePathGlobIndexes?.size && !args.relativePathGlobIndexes?.size && args.argv.length === rule.invocation.argv.length &&
			args.argv.every((arg, i) => arg === rule.invocation.argv[i]);
		return rule.list === "deny" ? matches(facts) || Boolean(facts.withoutBraceExpansion && matches(facts.withoutBraceExpansion))
			: matches(facts) && (!facts.withoutBraceExpansion || matches(facts.withoutBraceExpansion));
	});
}

export function formatBashRule(rule: BashRule): string {
	if (rule.cliRule) return `${rule.cliRule.id}: ${rule.cliRule.description ?? ("bashCommand" in rule.cliRule ? rule.cliRule.bashCommand.executable.join(", ") : "local assignments")}`;
	if (rule.invocation) return [rule.invocation.executable, ...rule.invocation.argv].map((word) => JSON.stringify(word)).join(" ");
	if ("graphqlPattern" in rule.argumentPattern) {
		const { host, owner, repo, number, query } = rule.argumentPattern.graphqlPattern;
		return `gh api graphql --hostname ${host} (${owner}/${repo}, number=${number ?? "<number>"}) ${query}`;
	}
	return formatBashArgumentPattern(rule.argumentPattern.pattern);
}

export function ruleLabel(rule: BashRule): string {
	return `${rule.scope} ${rule.list} rule ${formatBashRule(rule)}`;
}

export function formatDisplayedBashCommand(command: Pick<BashCommandRisk, "command" | "splitter">): string {
	return `${command.splitter ? `${command.splitter} ` : ""}${command.command}`;
}
