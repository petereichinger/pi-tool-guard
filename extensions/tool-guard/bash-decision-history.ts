import type { BashAnalysisEvaluation, BashRule, BashRuleScope } from "./types.ts";

export const BASH_HISTORY_ENTRY_TYPE = "tool-guard:bash-decision";

export type BashDecisionSource =
	| { toolCallId: string; parentToolCallId?: string }
	| { requestId: string };

export const BASH_DECISION_OUTCOMES = [
	"allowed", "denied-rule", "denied-git-target", "denied-user",
	"blocked-no-ui", "blocked-rule-error", "bypassed", "error",
] as const;
export const BASH_ITEM_DECISIONS = ["allowed-rule", "denied-rule", "pending", "approved-once", "denied-git-target"] as const;
export const BASH_MANUAL_ACTIONS = ["allow-once", "save-rule", "update-rule", "deny"] as const;
export const BASH_RULE_KINDS = ["regex", "arguments", "declarative", "git-target"] as const;

export type BashDecisionOutcome = typeof BASH_DECISION_OUTCOMES[number];
type ItemDecision = typeof BASH_ITEM_DECISIONS[number];

export type BashDecisionRule = {
	scope: BashRuleScope | "system";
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
	truncated?: true;
};

function reference(rule: BashRule): BashDecisionRule {
	const kind = rule.cliRule ? "declarative" : rule.argumentPattern ? "arguments" : "regex";
	return rule.scope === "system" ? { scope: rule.scope, kind, id: rule.cliRule.id } : { scope: rule.scope, kind };
}

export function captureBashDecision(source: BashDecisionSource, command: string) {
	const record: BashDecisionRecord = { version: 2, source, command, outcome: "error", items: [], actions: [] };
	return {
		record,
		evaluate({ commands, pendingDangerous }: BashAnalysisEvaluation) {
			const pending = new Set(pendingDangerous.map(({ index }) => index));
			record.items = commands.map(({ index, ruleDecision, allowedOnce, command, originalCommand, reason }) => {
				const approvalReason = record.items[index]?.approvalReason ?? (pending.has(index) ? reason : undefined);
				return {
					index,
					command: originalCommand ?? command,
					decision: ruleDecision ? (ruleDecision.type === "allow" ? "allowed-rule" : "denied-rule") : allowedOnce ? "approved-once" : "pending",
					...(ruleDecision ? { rule: reference(ruleDecision.rule) } : {}),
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
