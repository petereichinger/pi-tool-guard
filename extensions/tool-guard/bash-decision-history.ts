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
export const MAX_DECISION_ITEMS = 128;
export const MAX_DECISION_ACTIONS = 64;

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
};

export type BashDecisionRecord = {
	version: 1;
	source: BashDecisionSource;
	outcome: BashDecisionOutcome;
	items: { index: number; decision: ItemDecision; rule?: BashDecisionRule }[];
	actions: ManualAction[];
	truncated?: true;
};

function reference(rule: BashRule): BashDecisionRule {
	const kind = rule.cliRule ? "declarative" : rule.argumentPattern ? "arguments" : "regex";
	return rule.scope === "system" ? { scope: rule.scope, kind, id: rule.cliRule.id } : { scope: rule.scope, kind };
}

export function captureBashDecision(source: BashDecisionSource) {
	const record: BashDecisionRecord = { version: 1, source, outcome: "error", items: [], actions: [] };
	return {
		record,
		evaluate({ commands }: BashAnalysisEvaluation) {
			if (commands.length > MAX_DECISION_ITEMS) record.truncated = true;
			record.items = commands.slice(0, MAX_DECISION_ITEMS).map(({ index, ruleDecision }) => ruleDecision
				? { index, decision: ruleDecision.type === "allow" ? "allowed-rule" : "denied-rule", rule: reference(ruleDecision.rule) }
				: { index, decision: "pending" });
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
		act(type: ManualAction["type"], indexes: number[], scope?: BashRuleScope) {
			const boundedIndexes = indexes.slice(0, MAX_DECISION_ITEMS);
			if (indexes.length > boundedIndexes.length || record.actions.length === MAX_DECISION_ACTIONS) record.truncated = true;
			if (record.actions.length < MAX_DECISION_ACTIONS) record.actions.push({ type, indexes: boundedIndexes, ...(scope ? { scope } : {}) });
			if (type === "allow-once") {
				for (const index of boundedIndexes) {
					const item = record.items[index];
					if (item) item.decision = "approved-once";
				}
			}
		},
	};
}

export type BashDecisionCapture = ReturnType<typeof captureBashDecision>;
