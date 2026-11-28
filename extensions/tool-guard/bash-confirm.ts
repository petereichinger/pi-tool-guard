import { addPersistentRule, loadConfigs, updateBashAllowRule } from "./config-store.ts";
import { analyzeBash, formatBashAnalysis } from "./bash-analysis.ts";
import { compileBashArgumentPattern, expandBashArgumentSets, matchesBashArgumentPattern, parseBashArgumentCommand, type BashArgumentCommand } from "./bash-argument-rules.ts";
import { suggestSimilarBashRule } from "./bash-rule-similarity.ts";
import { evaluateBashAnalysis } from "./bash-evaluation.ts";
import { analyzePowerShell } from "./powershell-analysis.ts";
import { addExactRule, compileStoredBashRule, exactRuleSource, formatDisplayedBashCommand, matchingBashRule, ruleLabel } from "./rule-utils.ts";
import type { PermissionRequestRunner } from "./permission-queue.ts";
import { selectBashDecision } from "./ui.ts";
import type { BashRule, BashSetUpdate, GitTarget, LoadedConfigState } from "./types.ts";

const runImmediately: PermissionRequestRunner = (request) => request();

export async function confirmShell(
	ctx: any,
	shell: "bash" | "powershell",
	command: string,
	bashAllowRules: BashRule[],
	bashDenyRules: BashRule[],
	config: LoadedConfigState,
	onSessionRulesChanged: () => void = () => {},
	runPermissionRequest: PermissionRequestRunner = runImmediately,
	reloadConfig?: () => Promise<LoadedConfigState>,
	isBypassed: () => boolean = () => false,
	sessionGitDenyTargets: readonly GitTarget[] = [],
	isRiskyOnly: () => boolean = () => false,
) {
	let activeConfig = config;
	const shellLabel = shell === "powershell" ? "PowerShell" : "Bash";
	let analysis = shell === "powershell" ? analyzePowerShell(command) : await analyzeBash(command, ctx.cwd);
	if (isBypassed()) return undefined;
	const allHarmless = analysis.commands.every((item) => item.harmless);
	if (allHarmless && !analysis.commands.some((item) => item.git)) {
		const harmlessEvaluation = evaluateBashAnalysis(analysis, new Set<number>(), bashAllowRules, bashDenyRules, activeConfig);
		if (harmlessEvaluation.denied) {
			return {
				block: true,
				reason: `${shellLabel} command denied by ${ruleLabel(harmlessEvaluation.denied.ruleDecision!.rule)}: ${formatDisplayedBashCommand(harmlessEvaluation.denied)}`,
			} as const;
		}
		if (ctx.hasUI) ctx.ui.notify(`Allowed harmless ${shellLabel} command:\n${formatBashAnalysis(analysis)}`, "info");
		return undefined;
	}

	return runPermissionRequest(async () => {
		if (isBypassed()) return undefined;
		// This request may have waited behind another agent's prompt. Reload
		// persistent rules before evaluating it so newly saved rules take effect.
		if (reloadConfig) activeConfig = await reloadConfig();
		if (shell === "bash" && analysis.commands.some((item) => item.git)) analysis = await analyzeBash(command, ctx.cwd);

		const allowedOnceIndexes = new Set<number>();
		const argumentCommands = new Map<string, BashArgumentCommand | undefined>();
		const getArgumentCommand = async (candidate: string) => {
			if (shell !== "bash" || !analysis.parserAvailable) return undefined;
			if (!argumentCommands.has(candidate)) argumentCommands.set(candidate, await parseBashArgumentCommand(candidate));
			return argumentCommands.get(candidate);
		};
		while (true) {
			if (isBypassed()) return undefined;
			if (shell === "bash" && [...bashAllowRules, ...activeConfig.allowRules].some((rule) => rule.argumentPattern !== undefined)) {
				for (const item of analysis.commands) {
					if (!item.harmless) await getArgumentCommand(item.command);
				}
				if (isBypassed()) return undefined;
			}
			const evaluation = evaluateBashAnalysis(
				analysis, allowedOnceIndexes, bashAllowRules, bashDenyRules, activeConfig, shell === "bash" && isRiskyOnly(), argumentCommands,
			);
			if (evaluation.denied) {
				return {
					block: true,
					reason: `${shellLabel} command denied by ${ruleLabel(evaluation.denied.ruleDecision!.rule)}: ${formatDisplayedBashCommand(evaluation.denied)}`,
				} as const;
			}
			const gitDenyTargets = [...sessionGitDenyTargets, ...(activeConfig.gitDenyTargets ?? [])];
			const deniedGit = evaluation.commands.find(({ git }) => {
				const target = git?.target;
				return target && gitDenyTargets.some(({ gitDir, workTree }) => target.gitDir === gitDir && target.workTree === workTree);
			});
			if (deniedGit) {
				return { block: true, reason: `Git target denied: ${deniedGit.git!.target!.gitDir}; command: ${deniedGit.originalCommand ?? deniedGit.command}` } as const;
			}
			if (evaluation.pendingDangerous.length === 0) {
				if (ctx.hasUI) {
					const approvals = evaluation.commands.flatMap(({ command, ruleDecision }) => {
						const rule = ruleDecision?.rule;
						if (!rule?.cliRule) return [];
						return [`${rule.scope} rule ${rule.cliRule.id}: ${command}`];
					});
					if (approvals.length) ctx.ui.notify(`Allowed by Bash policy:\n${approvals.join("\n")}`, "info");
				}
				return undefined;
			}

			if (!ctx.hasUI) {
				return {
					block: true,
					reason: `${shellLabel} command blocked because no UI is available to approve potentially harmful commands.\n${formatBashAnalysis(analysis)}`,
				} as const;
			}

			const target = evaluation.pendingDangerous[0]!;
			const parsed = argumentCommands.get(target.command);
			const candidates = parsed ? [...bashAllowRules, ...activeConfig.allowRules].flatMap((rule) => {
				if (!rule.argumentPattern || "graphqlPattern" in rule.argumentPattern) return [];
				const expansion = expandBashArgumentSets(rule.argumentPattern, parsed);
				const update = expansion ? { ...expansion, mismatch: undefined } : suggestSimilarBashRule(rule.argumentPattern, parsed);
				return update ? [{ rule, update }] : [];
			}) : [];
			const exactUpdates = candidates.filter(({ update }) => !update.mismatch);
			const eligible = exactUpdates.length ? exactUpdates : candidates;
			const candidate = eligible.length === 1 ? eligible[0] : undefined;
			const review: BashSetUpdate | undefined = candidate && parsed ? {
				scope: candidate.rule.scope, pattern: candidate.update.pattern,
				additions: candidate.update.additions.map(({ index, values }) => ({ index, argument: parsed.arguments[index - 1]!.value, values })),
				mismatch: candidate.update.mismatch,
			} : undefined;
			const decision = await selectBashDecision(
				ctx,
				evaluation,
				analysis,
				target.index,
				activeConfig,
				shellLabel,
				review,
			);
			if (!decision || decision.type === "block") return { block: true, reason: "Blocked by user" } as const;
			if (decision.type === "allow-once") return undefined;
			if (decision.type === "allow-session") {
				for (const pending of evaluation.pendingDangerous) {
					addExactRule(pending.command, bashAllowRules, "session", "allow");
				}
				onSessionRulesChanged();
				ctx.ui.notify(`Added exact ${shellLabel} session allow rules for all pending commands.`, "info");
				continue;
			}

			if (decision.type === "expand-set-rule") {
				if (!candidate) return { block: true, reason: "No unambiguous matching rule to update" } as const;
				const { rule, update } = candidate;
				try {
					const pattern = decision.pattern ?? update.pattern;
					if (!parsed || !matchesBashArgumentPattern(compileBashArgumentPattern(pattern), parsed)) {
						throw new Error("The edited rule does not match this sub-command.");
					}
					await updateBashAllowRule(ctx, rule, pattern, decision.scope, bashAllowRules, onSessionRulesChanged);
					if (rule.scope !== "session" || decision.scope !== "session") activeConfig = await loadConfigs(ctx);
				} catch (error) {
					const reason = `Could not update ${rule.scope} rule: ${error instanceof Error ? error.message : String(error)}`;
					ctx.ui.notify(reason, "error");
					return { block: true, reason } as const;
				}
				ctx.ui.notify(rule.scope === decision.scope ? `Updated ${rule.scope} Bash allow rule.` :
					`Moved Bash allow rule from ${rule.scope} to ${decision.scope} and updated it.`, "info");
				continue;
			}

			const entry = decision.mode === "exact" ? exactRuleSource(target.command)
				: decision.mode === "regex" ? decision.source : decision.pattern;

			try {
				const metadata = { scope: decision.scope, list: "allow" as const };
				const rule: BashRule = typeof entry === "string"
					? { ...metadata, source: entry, regex: new RegExp(entry) }
					: "kind" in entry
						? compileStoredBashRule({ argumentPattern: entry }, decision.scope, "allow")
						: { ...metadata, argumentPattern: compileBashArgumentPattern(entry) };
				const argumentCommand = typeof entry === "string" ? undefined : await getArgumentCommand(target.command);
				if (!matchingBashRule(target.command, [rule], argumentCommand)) {
					return { block: true, reason: `The allow rule does not match this sub-command: ${target.command}` } as const;
				}
				if (decision.scope === "session") {
					bashAllowRules.push(rule);
					onSessionRulesChanged();
				} else {
					await addPersistentRule(ctx, decision.scope, "allow", entry);
					activeConfig = await loadConfigs(ctx);
				}
			} catch (error: any) {
				ctx.ui.notify(`Could not save ${decision.scope} rule: ${error.message}`, "error");
				return { block: true, reason: `Could not save ${decision.scope} rule: ${error.message}` } as const;
			}

			const ruleKind = decision.mode === "arguments" ? "argument" : decision.mode;
			ctx.ui.notify(`Added ${ruleKind} ${shellLabel} allow rule in ${decision.scope} scope.`, "info");
		}
	});
}
