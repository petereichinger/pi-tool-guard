import { compileBashArgumentPattern, formatBashArgumentPattern, matchesBashArgumentPattern } from "./bash-argument-rules.ts";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";
import { escapeRegExp } from "./regex.ts";
import type { BashCommandRisk, BashRegexRule, BashRule, BashRuleList, BashRuleScope, StoredBashRule } from "./types.ts";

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

export function compileStoredBashRule(entry: unknown, scope: BashRuleScope, list: BashRuleList): BashRule {
	const object = entry && typeof entry === "object" && !Array.isArray(entry)
		? entry as Record<string, unknown> : undefined;
	const description = typeof object?.description === "string" ? object.description : undefined;
	let rule: BashRule;
	if (object && "argumentPattern" in object) {
		if (list !== "allow") throw new Error("structured argument rules are only supported in allow lists");
		if ("source" in object) throw new Error("a rule cannot contain both source and argumentPattern");
		rule = { argumentPattern: compileBashArgumentPattern(object.argumentPattern), scope, list, description };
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
	const description = rule.description === undefined ? {} : { description: rule.description };
	return rule.argumentPattern !== undefined
		? { argumentPattern: structuredClone(rule.argumentPattern.pattern), ...description }
		: { source: rule.source, ...description };
}

export function matchingBashRule(command: string, rules: BashRule[], argumentCommand?: BashArgumentCommand): BashRule | undefined {
	return rules.find((rule) => {
		if (rule.argumentPattern !== undefined) {
			return rule.list === "allow" && argumentCommand !== undefined && matchesBashArgumentPattern(rule.argumentPattern, argumentCommand);
		}
		rule.regex.lastIndex = 0;
		return rule.regex.test(command);
	});
}

export function formatBashRule(rule: BashRule): string {
	return rule.argumentPattern !== undefined ? formatBashArgumentPattern(rule.argumentPattern.pattern) : `/${rule.source}/`;
}

export function ruleLabel(rule: BashRule): string {
	return `${rule.scope} ${rule.list} rule ${formatBashRule(rule)}`;
}

export function formatDisplayedBashCommand(command: Pick<BashCommandRisk, "command" | "splitter">): string {
	return `${command.splitter ? `${command.splitter} ` : ""}${command.command}`;
}
