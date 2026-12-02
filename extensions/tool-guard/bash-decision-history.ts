import type { BashAnalysisEvaluation, BashDirectoryAllowScope, BashRule, BashRuleScope } from "./types.ts";

export const BASH_HISTORY_ENTRY_TYPE = "tool-guard:bash-decision";

export type BashDecisionSource =
	| { toolCallId: string; parentToolCallId?: string }
	| { requestId: string };

export const BASH_DECISION_OUTCOMES = [
	"allowed", "denied-rule", "denied-git-target", "denied-directory", "denied-builtin", "denied-user",
	"blocked-no-ui", "blocked-rule-error", "bypassed", "error",
] as const;
export const BASH_ITEM_DECISIONS = ["allowed-rule", "denied-rule", "pending", "approved-once", "denied-git-target", "denied-directory", "denied-builtin"] as const;
export const BASH_MANUAL_ACTIONS = ["allow-once", "save-rule", "update-rule", "deny"] as const;
export const BASH_RULE_KINDS = ["regex", "invocation", "arguments", "declarative", "git-target", "directory", "builtin"] as const;

export type BashDecisionOutcome = typeof BASH_DECISION_OUTCOMES[number];
type ItemDecision = typeof BASH_ITEM_DECISIONS[number];

export type BashDecisionRule = {
	scope: BashDirectoryAllowScope | "system";
	kind: typeof BASH_RULE_KINDS[number];
	id?: string;
};

type ManualAction = {
	type: typeof BASH_MANUAL_ACTIONS[number];
	indexes: number[];
	scope?: BashRuleScope;
	path?: string;
};

export type BashDecisionRecord = {
	version: 1 | 2;
	source: BashDecisionSource;
	outcome: BashDecisionOutcome;
	command?: string;
	items: { index: number; decision: ItemDecision; rule?: BashDecisionRule; command?: string; approvalReason?: string }[];
	actions: ManualAction[];
	denial?: { reason: string; path?: string };
	truncated?: true;
};

function reference(rule: BashRule): BashDecisionRule {
	const kind = rule.cliRule ? "declarative" : rule.argumentPattern ? "arguments" : "invocation";
	return rule.scope === "system" ? { scope: rule.scope, kind, id: rule.cliRule.id } : { scope: rule.scope, kind };
}

export function captureBashDecision(source: BashDecisionSource, command: string) {
	const record: BashDecisionRecord = { version: 2, source, command, outcome: "error", items: [], actions: [] };
	return {
		record,
		evaluate({ commands, pendingDangerous }: BashAnalysisEvaluation) {
			const pending = new Set(pendingDangerous.map(({ index }) => index));
			record.items = commands.map(({ index, ruleDecision, allowedOnce, directoryAllowScope, command, originalCommand, reason }) => {
				const approvalReason = record.items[index]?.approvalReason ?? (pending.has(index) ? reason : undefined);
				const rule: BashDecisionRule | undefined = ruleDecision ? reference(ruleDecision.rule)
					: directoryAllowScope ? { scope: directoryAllowScope, kind: "directory" } : undefined;
				return {
					index,
					command: originalCommand ?? command,
					decision: rule ? (ruleDecision?.type === "deny" ? "denied-rule" : "allowed-rule") : allowedOnce ? "approved-once" : "pending",
					...(rule ? { rule } : {}),
					...(approvalReason === undefined ? {} : { approvalReason }),
				};
			});
		},
		finish(outcome: BashDecisionOutcome) {
			record.outcome = outcome;
			if (outcome === "bypassed") record.items = [];
		},
		denyGitTarget(index: number, scope: BashRuleScope | undefined) {
			const item = record.items[index];
			if (item) {
				item.decision = "denied-git-target";
				if (scope) item.rule = { scope, kind: "git-target" };
				else delete item.rule;
			}
		},
		denyAccess(kind: "directory" | "builtin", reason: string, indexes: readonly number[], path?: string) {
			record.denial = { reason, ...(path !== undefined ? { path } : {}) };
			for (const index of indexes) {
				const item = record.items[index];
				if (!item) continue;
				item.decision = kind === "directory" ? "denied-directory" : "denied-builtin";
				item.rule = { scope: kind === "directory" ? "global" : "system", kind };
			}
		},
		act(type: ManualAction["type"], indexes: number[], scope?: BashRuleScope, path?: string) {
			record.actions.push({ type, indexes: [...indexes], ...(scope ? { scope } : {}), ...(path !== undefined ? { path } : {}) });
			if (type === "allow-once" && path === undefined) {
				for (const index of indexes) {
					const item = record.items[index];
					if (item) item.decision = "approved-once";
				}
			}
		},
	};
}

export type BashDecisionCapture = ReturnType<typeof captureBashDecision>;
