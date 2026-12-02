import { addPersistentRule, loadConfigs, updateBashAllowRule } from "./config-store.ts";
import { analyzeBash, formatPendingBashCommands } from "./bash-analysis.ts";
import { expandBashArgumentSets } from "./bash-argument-rules.ts";
import { APPROVAL_CONTEXT_MISMATCH, approvalFingerprint, type ParentBashDecision } from "./bash-parent-approval.ts";
import { evaluateBashAnalysis } from "./bash-evaluation.ts";
import { bashDirectoryAllows, deniedBashDirectory, nextBashDirectoryApproval } from "./bash-directory-confirm.ts";
import { confirmBashWrites, type BashWritePolicy } from "./bash-write-confirm.ts";
import type { BashDecisionCapture, BashDecisionOutcome } from "./bash-decision-history.ts";
import { compileStoredBashRule, exactInvocationRule, formatDisplayedBashCommand, isLegacyRegexRule, matchingBashRule, ruleLabel } from "./rule-utils.ts";
import type { DirectoryPolicy } from "./directory-policy.ts";
import { realpathOrResolve } from "./path-policy.ts";
import type { PermissionRequestRunner } from "./permission-queue.ts";
import { selectBashDecision } from "./ui.ts";
import type { BashRule, BashSetUpdate, GitTarget, LegacyBashRule, LoadedConfigState } from "./types.ts";

const runImmediately: PermissionRequestRunner = (request) => request();

export async function confirmShell(
	ctx: any,
	command: string,
	bashAllowRules: BashRule[],
	bashDenyRules: BashRule[],
	config: LoadedConfigState,
	onSessionRulesChanged: () => void = () => {},
	runPermissionRequest: PermissionRequestRunner = runImmediately,
	reloadConfig?: () => Promise<LoadedConfigState>,
	isBypassed: () => boolean = () => false,
	sessionGitDenyTargets: readonly GitTarget[] = [],
	history?: BashDecisionCapture,
	pausedSystemSets?: ReadonlySet<string>,
	writePolicy?: BashWritePolicy,
	options?: {
		startupEnv?: NodeJS.ProcessEnv;
		directory?: DirectoryPolicy;
		legacySessionRules?: readonly LegacyBashRule[];
		signal?: AbortSignal;
		expectedFingerprint?: string;
		requestParent?: (fingerprint: string) => Promise<ParentBashDecision>;
	},
) {
	const allow = (outcome: "allowed" | "bypassed") => {
		history?.finish(outcome);
		return undefined;
	};
	const block = (outcome: Exclude<BashDecisionOutcome, "allowed" | "bypassed" | "error">, reason: string) => {
		history?.finish(outcome);
		return { block: true, reason } as const;
	};
	const cancelled = () => block("denied-user", "Bash approval cancelled");
	return runPermissionRequest(async () => {
		if (options?.signal?.aborted) return cancelled();
		if (!options?.expectedFingerprint && isBypassed()) return allow("bypassed");
		let activeConfig = reloadConfig ? await reloadConfig() : config;
		if (!options?.expectedFingerprint && isBypassed()) return allow("bypassed");
		const directory = options?.directory;
		const workspace = directory ? await realpathOrResolve(ctx.cwd) : ctx.cwd;
		const startupEnv = options?.startupEnv;
		const analyze = () => analyzeBash(command, ctx.cwd, writePolicy !== undefined, startupEnv);
		let analysis = await analyze();
		if (options?.expectedFingerprint && (!startupEnv || approvalFingerprint(ctx, startupEnv, analysis) !== options.expectedFingerprint)) {
			return block("blocked-rule-error", APPROVAL_CONTEXT_MISMATCH);
		}
		let requestParent = options?.requestParent;
		let parentApproved = false;

		const allowedOnceIndexes = new Set<number>();
		const approvedDirectoryIndexes = new Set<number>();
		const saveSessionRules = (rules: BashRule[]) => {
			const previous = [...bashAllowRules];
			bashAllowRules.push(...rules);
			try { onSessionRulesChanged(); }
			catch (error) {
				bashAllowRules.splice(0, bashAllowRules.length, ...previous);
				try { onSessionRulesChanged(); }
				catch (rollbackError) {
					throw new AggregateError([error, rollbackError], "Session rule save failed; rollback failed", { cause: error });
				}
				throw error;
			}
		};
		while (true) {
			if (options?.signal?.aborted) return cancelled();
			if (isBypassed()) return allow("bypassed");
			const incomplete = [["session", options?.legacySessionRules], ["directory", activeConfig.directory?.legacyBashRules],
				["repo", activeConfig.repo?.legacyBashRules], ["global", activeConfig.global?.legacyBashRules]] as const;
			const pendingDenies = incomplete.filter(([, rules]) => rules?.some(({ list, entry }) => list === "deny" && isLegacyRegexRule(entry)));
			if (pendingDenies.length) return block("blocked-rule-error",
				`Bash is blocked by unsupported full-command regex denies (${pendingDenies.map(([scope]) => scope).join(", ")}). Replace them with structured rules in the affected config or session snapshot.`);
			const policy = activeConfig.trustedGitTarget && ctx.isProjectTrusted?.() !== true
				? { ...activeConfig, trustedGitTarget: undefined } : activeConfig;
			const directoryAllows = directory ? bashDirectoryAllows(workspace, analysis, policy, directory) : undefined;
			const evaluation = evaluateBashAnalysis(
				analysis, allowedOnceIndexes, bashAllowRules, bashDenyRules, policy, pausedSystemSets, directoryAllows,
			);
			history?.evaluate(evaluation);
			const blockedBuiltin = evaluation.commands.find((item) => item.blockedBuiltin);
			if (blockedBuiltin) {
				const reason = `Bash builtin denied (${blockedBuiltin.blockedBuiltin}): ${formatDisplayedBashCommand(blockedBuiltin)}`;
				history?.denyAccess("builtin", reason, [blockedBuiltin.index]);
				return block("denied-builtin", reason);
			}
			if (directory) {
				const denied = deniedBashDirectory(workspace, analysis, policy, directory);
				if (denied) {
					history?.denyAccess("directory", denied.reason, denied.indexes, denied.path);
					return block(denied.outcome, denied.reason);
				}
			}
			if (evaluation.denied) {
				return block("denied-rule", `Bash command denied by ${ruleLabel(evaluation.denied.ruleDecision!.rule)}: ${formatDisplayedBashCommand(evaluation.denied)}`);
			}
			const gitDenyTargets = [...sessionGitDenyTargets, ...(activeConfig.gitDenyTargets ?? [])];
			for (const item of evaluation.commands) {
				const target = item.git?.target;
				if (!target) continue;
				const deniedTarget = gitDenyTargets.find(({ gitDir, workTree }) => target.gitDir === gitDir && target.workTree === workTree);
				if (!deniedTarget) continue;
				if (history) {
					const scope = sessionGitDenyTargets.includes(deniedTarget) ? "session"
						: ([activeConfig.directory, activeConfig.repo, activeConfig.global] as const)
							.find((file) => file?.gitDenyTargets?.includes(deniedTarget))?.scope;
					history.denyGitTarget(item.index, scope);
				}
				return block("denied-git-target", `Git target denied: ${target.gitDir}; command: ${item.originalCommand ?? item.command}`);
			}
			if (parentApproved) return allow("allowed");
			if (requestParent && startupEnv && (evaluation.pendingDangerous.length > 0 || evaluation.commands.some((item) =>
				(directory && item.name === "cd" && (!item.cdDestination || directory.decision(workspace, item.cdDestination, policy).type === "ask")) ||
				(writePolicy && item.writeRedirects?.some(({ target }) => !writePolicy.allows(workspace, target, policy)))))) {
				const fingerprint = approvalFingerprint(ctx, startupEnv, analysis);
				const result = await requestParent(fingerprint);
				requestParent = undefined;
				if (options?.signal?.aborted) return cancelled();
				if (result === "deny") return block("denied-user", "Bash request denied by parent session");
				if (result === "allow") {
					activeConfig = reloadConfig ? await reloadConfig() : config;
					analysis = await analyze();
					if (approvalFingerprint(ctx, startupEnv, analysis) !== fingerprint) {
						return block("blocked-rule-error", "Bash approval context changed while waiting for the parent session");
					}
					for (const { index } of evaluation.commands) allowedOnceIndexes.add(index);
					parentApproved = true;
					continue;
				}
			}
			if (directory) {
				const approval = await nextBashDirectoryApproval(ctx, workspace, analysis, policy, directory, approvedDirectoryIndexes, isBypassed);
				if (isBypassed()) return allow("bypassed");
				if (approval && "outcome" in approval) {
					if (approval.outcome === "denied-directory") {
						history?.act("deny", approval.indexes, "global", approval.path);
						history?.denyAccess("directory", approval.reason, approval.indexes, approval.path);
					} else if (approval.outcome === "denied-user") history?.act("deny", approval.indexes, undefined, approval.path);
					return block(approval.outcome, approval.reason);
				}
				if (approval) {
					for (const index of approval.indexes) approvedDirectoryIndexes.add(index);
					if (approval.saved) {
						history?.act("save-rule", approval.indexes, "global", approval.path);
						activeConfig = await (reloadConfig ?? (() => loadConfigs(ctx)))();
					} else {
						for (const index of approval.commandIndexes) allowedOnceIndexes.add(index);
						history?.act("allow-once", approval.indexes, undefined, approval.path);
					}
					continue;
				}
			}
			if (evaluation.pendingDangerous.length === 0) {
				if (writePolicy) {
					const failure = await confirmBashWrites(ctx, evaluation.commands, activeConfig, writePolicy,
						reloadConfig ?? (() => loadConfigs(ctx)), isBypassed, history, directory);
					if (isBypassed()) return allow("bypassed");
					if (failure) return block(failure.outcome, failure.reason);
				}
				if (ctx.hasUI && evaluation.commands.some(({ ruleDecision }) => ruleDecision?.rule.cliRule)) {
					ctx.ui.notify("Bash call allowed.", "info");
				}
				return allow("allowed");
			}

			if (!ctx.hasUI) {
				return block("blocked-no-ui", `Bash command blocked because no UI is available to approve potentially harmful commands.\n${formatPendingBashCommands(evaluation, analysis)}`);
			}

			const target = evaluation.pendingDangerous[0]!;
			const candidates = ctx.mode === "tui" ? [...bashAllowRules, ...policy.allowRules].flatMap((rule) => {
				const pattern = rule.argumentPattern;
				if (!pattern || "graphqlPattern" in pattern || !pattern.pattern.arguments.some(({ kind }) => kind === "unordered-list")) return [];
				const parsed = target.getArgumentCommand?.();
				const update = parsed && expandBashArgumentSets(pattern, parsed);
				return update ? [{ rule, update }] : [];
			}) : [];
			const candidate = candidates.length === 1 ? candidates[0] : undefined;
			const review: BashSetUpdate | undefined = candidate && {
				scope: candidate.rule.scope,
				additions: candidate.update.additions.map(({ index, values }) => {
					const entry = candidate.update.pattern.arguments[index];
					if (entry.kind !== "unordered-list") throw new Error("Missing unordered-list binding");
					return { index, argument: entry.option, values };
				}),
			};
			const decision = await selectBashDecision(
				ctx,
				evaluation,
				analysis,
				target.index,
				activeConfig,
				review,
			);
			if (options?.signal?.aborted) return cancelled();
			if (!decision || decision.type === "block") {
				history?.act("deny", [target.index]);
				return block("denied-user", "Blocked by user");
			}
			if (decision.type === "allow-once") {
				const indexes = evaluation.pendingDangerous.map(({ index }) => index);
				for (const index of indexes) allowedOnceIndexes.add(index);
				history?.act("allow-once", indexes);
				continue;
			}
			if (decision.type === "allow-session") {
				try {
					const rules = evaluation.pendingDangerous.map((pending) => {
						const entry = exactInvocationRule(pending.cliFacts);
						if (!entry) throw new Error(`This sub-command cannot be safely saved: ${pending.command}`);
						const rule = compileStoredBashRule(entry, "session", "allow");
						if (!matchingBashRule([rule], undefined, pending.cliFacts, pending.assignmentFacts)) {
							throw new Error(`The allow rule does not match this sub-command: ${pending.command}`);
						}
						return rule;
					});
					saveSessionRules(rules);
				} catch (error) {
					const reason = `Could not save session rules: ${error instanceof Error ? error.message : String(error)}`;
					ctx.ui.notify(reason, "error");
					return block("blocked-rule-error", reason);
				}
				history?.act("save-rule", evaluation.pendingDangerous.map(({ index }) => index), "session");
				ctx.ui.notify("Added exact Bash session allow rules for all pending commands.", "info");
				continue;
			}

			if (decision.type === "expand-set-rule") {
				if (!candidate) return block("blocked-rule-error", "No unambiguous matching rule to update");
				const { rule, update } = candidate;
				try {
					await updateBashAllowRule(ctx, rule, update.pattern, bashAllowRules, onSessionRulesChanged);
					history?.act("update-rule", [target.index], rule.scope);
					if (rule.scope !== "session") activeConfig = await loadConfigs(ctx);
				} catch (error) {
					const reason = `Could not update ${rule.scope} rule: ${error instanceof Error ? error.message : String(error)}`;
					ctx.ui.notify(reason, "error");
					return block("blocked-rule-error", reason);
				}
				ctx.ui.notify(`Updated ${rule.scope} Bash allow rule.`, "info");
				continue;
			}

			try {
				const invocation = decision.mode === "exact" ? exactInvocationRule(target.cliFacts) : undefined;
				const entry = decision.mode === "exact" ? invocation : { argumentPattern: decision.pattern };
				if (!entry) throw new Error("This sub-command cannot be safely saved. Use Allow once instead.");
				const rule = compileStoredBashRule(entry, decision.scope, "allow");
				if (!matchingBashRule([rule], target.getArgumentCommand, target.cliFacts, target.assignmentFacts)) {
					return block("blocked-rule-error", `The allow rule does not match this sub-command: ${target.command}`);
				}
				if (decision.scope === "session") {
					saveSessionRules([rule]);
				} else if (invocation) {
					await addPersistentRule(ctx, decision.scope, "allow", invocation);
				} else if (decision.mode !== "exact") {
					await addPersistentRule(ctx, decision.scope, "allow", decision.pattern);
				}
				history?.act("save-rule", [target.index], decision.scope);
				if (decision.scope !== "session") activeConfig = await loadConfigs(ctx);
			} catch (error: any) {
				ctx.ui.notify(`Could not save ${decision.scope} rule: ${error.message}`, "error");
				return block("blocked-rule-error", `Could not save ${decision.scope} rule: ${error.message}`);
			}

			const ruleKind = decision.mode === "arguments" ? "argument" : decision.mode;
			ctx.ui.notify(`Added ${ruleKind} Bash allow rule in ${decision.scope} scope.`, "info");
		}
	});
}
