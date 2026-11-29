import type { BashAssignmentFacts, CliCommandFacts } from "./bash-cli-rule.ts";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";
import { matchingBashRule } from "./rule-utils.ts";
import { systemSetForRule } from "./system-policy.ts";
import type { BashAnalysis, BashAnalysisEvaluation, BashCommandRisk, BashRule, BashRuleDecision, GitTarget, LoadedConfigState } from "./types.ts";

function bashRuleDecisionForCommand(
	item: BashCommandRisk,
	sessionAllowRules: BashRule[],
	sessionDenyRules: BashRule[],
	config: LoadedConfigState,
	pausedSystemSets: ReadonlySet<string> | undefined,
	gitTarget: GitTarget | undefined,
	argumentCommand: BashArgumentCommand | undefined,
	facts?: CliCommandFacts,
	assignmentFacts?: BashAssignmentFacts,
): BashRuleDecision | undefined {
	const denyRules = [...sessionDenyRules, ...config.denyRules];
	const { command, originalCommand, redirectedCommand, denyCommands = [] } = item;
	for (const text of new Set([command, originalCommand, redirectedCommand, ...denyCommands])) {
		const deny = text === undefined ? undefined : matchingBashRule(text, denyRules);
		if (deny) return { type: "deny", rule: deny };
	}
	const current = config.trustedGitTarget;
	const isCurrentTrustedGitTarget = current?.workTree !== undefined && gitTarget !== undefined &&
		gitTarget.gitDir === current.gitDir && gitTarget.workTree === current.workTree;
	const availableAllows = config.allowRules.filter((rule) => {
		const set = systemSetForRule(rule);
		return !set || (!pausedSystemSets?.has(set) && (set !== "git-workflow" || isCurrentTrustedGitTarget));
	});
	const gitFacts: CliCommandFacts | undefined = facts && isCurrentTrustedGitTarget ? { ...facts, gitTargetIsCurrentTrusted: true } : facts;
	const allow = matchingBashRule(command, [...sessionAllowRules, ...availableAllows], argumentCommand, gitFacts, assignmentFacts, redirectedCommand);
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
	pausedSystemSets?: ReadonlySet<string>,
): BashAnalysisEvaluation {
	const commands = analysis.commands.map((item, index) => ({
		...item,
		index,
		allowedOnce: allowedOnceIndexes.has(index),
		ruleDecision: bashRuleDecisionForCommand(
			item, sessionAllowRules, sessionDenyRules, config, pausedSystemSets, item.git?.target,
			argumentCommands?.get(item.command), analysis.parserAvailable ? item.cliFacts : undefined,
			analysis.parserAvailable ? item.assignmentFacts : undefined,
		),
	}));
	const denied = commands.find((item) => item.ruleDecision?.type === "deny");
	const pendingDangerous = commands.filter((item) => !item.allowedOnce && item.ruleDecision === undefined);
	return { commands, denied, pendingDangerous };
}
