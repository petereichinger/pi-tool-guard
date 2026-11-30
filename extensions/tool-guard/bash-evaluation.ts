import { isCliRuleBlockedOnlyByGitHelpers, type BashAssignmentFacts, type CliCommandFacts } from "./bash-cli-rule.ts";
import type { BashArgumentCommand } from "./bash-argument-rules.ts";
import { matchingBashRule } from "./rule-utils.ts";
import { systemSetForRule } from "./system-policy.ts";
import type { BashAnalysis, BashAnalysisEvaluation, BashCommandRisk, BashRule, BashRuleScope, EvaluatedBashCommand, LoadedConfigState } from "./types.ts";

function evaluateCommandRules(
	item: BashCommandRisk,
	sessionAllowRules: BashRule[],
	sessionDenyRules: BashRule[],
	config: LoadedConfigState,
	pausedSystemSets: ReadonlySet<string> | undefined,
	allowedOnce: boolean,
	argumentCommand: BashArgumentCommand | undefined,
	facts?: CliCommandFacts,
	assignmentFacts?: BashAssignmentFacts,
): Pick<EvaluatedBashCommand, "reason" | "ruleDecision"> {
	const denyRules = [...sessionDenyRules, ...config.denyRules];
	const { originalCliFacts, reason, git } = item;
	const gitTarget = git?.target;
	const current = config.trustedGitTarget;
	const isCurrentTrustedGitTarget = current?.workTree !== undefined && gitTarget !== undefined &&
		gitTarget.gitDir === current.gitDir && gitTarget.workTree === current.workTree;
	const availableAllows = config.allowRules.filter((rule) => {
		const set = systemSetForRule(rule);
		return !set || (!pausedSystemSets?.has(set) && (set !== "git-workflow" || isCurrentTrustedGitTarget));
	});
	const gitFacts: CliCommandFacts | undefined = facts && isCurrentTrustedGitTarget ? { ...facts, gitTargetIsCurrentTrusted: true } : facts;
	for (const argv of [originalCliFacts, gitFacts]) {
		const deny = argv && matchingBashRule(denyRules, undefined, { ...argv, redirects: "none" });
		if (deny) return { reason, ruleDecision: { type: "deny", rule: deny } };
	}
	const unresolvedDeny = (!gitFacts || gitFacts.absolutePathGlobIndexes?.size || gitFacts.relativePathGlobIndexes?.size) && denyRules.find((rule) => {
		const executable = rule.invocation ? [rule.invocation.executable]
			: rule.cliRule && "bashCommand" in rule.cliRule ? rule.cliRule.bashCommand.executable : [];
		return executable.includes(item.name) || (["dynamic", "unknown"].includes(item.name) && executable.length > 0);
	});
	if (unresolvedDeny) return { reason: "Cannot rule out an explicit deny for unresolved arguments", ruleDecision: { type: "deny", rule: unresolvedDeny } };
	const allowRules = [...sessionAllowRules, ...availableAllows];
	const allow = matchingBashRule(allowRules, argumentCommand, gitFacts, assignmentFacts);
	if (allow) return { reason, ruleDecision: { type: "allow", rule: allow } };
	if (!allowedOnce && git && reason === "no matching Bash allow rule") {
		if (!gitTarget) return { reason: "Git target could not be resolved" };
		if (!isCurrentTrustedGitTarget && facts?.gitTargetResolved && !facts.gitExternalHelpersAbsent && allowRules.some(({ cliRule }) =>
			cliRule && "bashCommand" in cliRule && isCliRuleBlockedOnlyByGitHelpers(cliRule, facts))) {
			return { reason: "configured Git helpers require the current trusted worktree for an otherwise matching rule" };
		}
	}
	return { reason };
}

export function evaluateBashAnalysis(
	analysis: BashAnalysis,
	allowedOnceIndexes: Set<number>,
	sessionAllowRules: BashRule[],
	sessionDenyRules: BashRule[],
	config: LoadedConfigState,
	argumentCommands?: ReadonlyMap<string, BashArgumentCommand | undefined>,
	pausedSystemSets?: ReadonlySet<string>,
	directoryAllows?: ReadonlyMap<number, BashRuleScope>,
): BashAnalysisEvaluation {
	const commands = analysis.commands.map((item, index) => {
		const allowedOnce = allowedOnceIndexes.has(index);
		return {
			...item,
			index,
			allowedOnce,
			directoryAllowScope: directoryAllows?.get(index),
			...evaluateCommandRules(
				item, sessionAllowRules, sessionDenyRules, config, pausedSystemSets, allowedOnce,
				argumentCommands?.get(item.command), analysis.parserAvailable ? item.cliFacts : undefined,
				analysis.parserAvailable ? item.assignmentFacts : undefined,
			),
		};
	});
	const denied = commands.find((item) => item.ruleDecision?.type === "deny");
	const pendingDangerous = commands.filter((item) => !item.allowedOnce && !item.directoryAllowScope && item.ruleDecision === undefined);
	return { commands, denied, pendingDangerous };
}
