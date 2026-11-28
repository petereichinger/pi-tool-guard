import type { BashAssignmentFacts, CliCommandFacts } from "./bash-cli-rule.ts";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";
import { matchingBashRule } from "./rule-utils.ts";
import type { BashAnalysis, BashAnalysisEvaluation, BashRule, BashRuleDecision, LoadedConfigState } from "./types.ts";

function bashRuleDecisionForCommand(
	command: string,
	originalCommand: string | undefined,
	sessionAllowRules: BashRule[],
	sessionDenyRules: BashRule[],
	config: LoadedConfigState,
	argumentCommand: BashArgumentCommand | undefined,
	facts?: CliCommandFacts,
	assignmentFacts?: BashAssignmentFacts,
): BashRuleDecision | undefined {
	const denyRules = [...sessionDenyRules, ...config.denyRules];
	const deny = matchingBashRule(command, denyRules) ?? (originalCommand ? matchingBashRule(originalCommand, denyRules) : undefined);
	if (deny) return { type: "deny", rule: deny };
	const allow = matchingBashRule(command, [...sessionAllowRules, ...config.allowRules], argumentCommand, facts, assignmentFacts);
	if (allow) return { type: "allow", rule: allow };
	return undefined;
}

export function evaluateBashAnalysis(
	analysis: BashAnalysis,
	allowedOnceIndexes: Set<number>,
	sessionAllowRules: BashRule[],
	sessionDenyRules: BashRule[],
	config: LoadedConfigState,
	argumentCommands?: ReadonlyMap<string, BashArgumentCommand | undefined>,
): BashAnalysisEvaluation {
	const commands = analysis.commands.map((item, index) => ({
		...item,
		index,
		allowedOnce: allowedOnceIndexes.has(index),
		ruleDecision: bashRuleDecisionForCommand(
			item.command, item.originalCommand, sessionAllowRules, sessionDenyRules, config, argumentCommands?.get(item.command), analysis.parserAvailable ? item.cliFacts : undefined,
			analysis.parserAvailable ? item.assignmentFacts : undefined,
		),
	}));
	const denied = commands.find((item) => item.ruleDecision?.type === "deny");
	const pendingDangerous = commands.filter((item) => !item.allowedOnce && item.ruleDecision === undefined);
	return { commands, denied, pendingDangerous };
}
