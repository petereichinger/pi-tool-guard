import { compileBashArgumentPattern, formatBashArgumentPattern, matchesBashArgumentPattern } from "./bash-argument-rules.ts";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";
import { compileGhGraphqlPattern, matchesGhGraphqlPattern } from "./gh-graphql-rule.ts";
import { compileBashDeclarativeRule, matchesBashAssignmentRule, matchesCliRule, type BashAssignmentFacts, type CliCommandFacts } from "./bash-cli-rule.ts";
import { escapeRegExp } from "./regex.ts";
import type { BashCommandRisk, BashRegexRule, BashRule, BashRuleList, BashRuleScope, StoredBashRule } from "./types.ts";

export const scopeLabels = { session: "Session", directory: "Directory", repo: "Repo", global: "Global" };

export function updateRuleLabel(source: BashRuleScope, destination: BashRuleScope): string {
	return source === destination ? `Update rule · ${scopeLabels[source]}` :
		`Move and update rule · ${scopeLabels[source]} → ${scopeLabels[destination]}`;
}

const originalStoredRules = new WeakMap<BashRule, StoredBashRule>();

export function exactRuleSource(command: string): string {
	return `^${escapeRegExp(command)}$`;
}

export function addRule(source: string, rules: BashRule[], scope: BashRuleScope, list: BashRuleList): BashRegexRule {
	const rule = { source, regex: new RegExp(source), scope, list };
	rules.push(rule);
	return rule;
}

export function addExactRule(command: string, rules: BashRule[], scope: BashRuleScope, list: BashRuleList): BashRegexRule {
	return addRule(exactRuleSource(command), rules, scope, list);
}

export function compileStoredBashRule(entry: unknown, scope: BashRuleScope | "system", list: BashRuleList): BashRule {
	const object = entry && typeof entry === "object" && !Array.isArray(entry)
		? entry as Record<string, unknown> : undefined;
	const description = typeof object?.description === "string" ? object.description : undefined;
	let rule: BashRule;
	if (object && ("bashCommand" in object || "bashAssignment" in object)) {
		if (list !== "allow") throw new Error("Structured Bash command rules are only supported in allow lists");
		rule = { cliRule: compileBashDeclarativeRule(object), description, scope, list };
	} else if (scope === "system") {
		throw new Error("System rules must use a declarative Bash command matcher");
	} else if (object && "argumentPattern" in object) {
		if (list !== "allow") throw new Error("structured argument rules are only supported in allow lists");
		if ("source" in object) throw new Error("a rule cannot contain both source and argumentPattern");
		const pattern = object.argumentPattern as Record<string, unknown> | undefined;
		const argumentPattern = pattern?.kind === "gh-graphql"
			? { graphqlPattern: compileGhGraphqlPattern(pattern) }
			: compileBashArgumentPattern(pattern);
		rule = { argumentPattern, scope, list, description };
	} else {
		const source = typeof entry === "string" ? entry : object?.source;
		if (typeof source !== "string" || !source) throw new Error("missing string source");
		rule = { source, regex: new RegExp(source), scope, list, description };
	}
	originalStoredRules.set(rule, structuredClone(entry) as StoredBashRule);
	return rule;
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
		: { source: rule.source, ...description };
}

export function matchingBashRule(command: string, rules: BashRule[], argumentCommand?: BashArgumentCommand, facts?: CliCommandFacts, assignmentFacts?: BashAssignmentFacts, redirectedCommand?: string): BashRule | undefined {
	return rules.find((rule) => {
		if (rule.cliRule) return "bashAssignment" in rule.cliRule
			? assignmentFacts !== undefined && matchesBashAssignmentRule(rule.cliRule, assignmentFacts)
			: facts !== undefined && matchesCliRule(rule.cliRule, facts);
		if (rule.argumentPattern !== undefined) {
			if (rule.list !== "allow" || argumentCommand === undefined) return false;
			return "graphqlPattern" in rule.argumentPattern ? matchesGhGraphqlPattern(rule.argumentPattern.graphqlPattern, argumentCommand)
				: matchesBashArgumentPattern(rule.argumentPattern, argumentCommand);
		}
		rule.regex.lastIndex = 0;
		if (rule.regex.test(command)) return true;
		rule.regex.lastIndex = 0;
		return redirectedCommand !== undefined && rule.regex.test(redirectedCommand);
	});
}

export function formatBashRule(rule: BashRule): string {
	if (rule.cliRule) return `${rule.cliRule.id}: ${rule.cliRule.description ?? ("bashCommand" in rule.cliRule ? rule.cliRule.bashCommand.executable.join(", ") : "local assignments")}`;
	if (!rule.argumentPattern) return `/${rule.source}/`;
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
