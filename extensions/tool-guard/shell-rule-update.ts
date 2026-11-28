import { isDeepStrictEqual } from "node:util";
import {
	bindBashArgumentPattern, compileBashArgumentPattern,
	type BashArgumentCommand, type BashArgumentPattern,
} from "./bash-argument-rules.ts";
import { suggestArgumentSets } from "./bash-argument-sets.ts";
import type { BashDialogDecision, BashRuleScope, BashSetUpdate } from "./types.ts";

type Entry = BashArgumentPattern["arguments"][number];

export function createShellRuleUpdateDraft(update: BashSetUpdate, command: BashArgumentCommand) {
	let mismatchIndex = update.mismatch?.patternIndex;
	const bind = (pattern: BashArgumentPattern, index: number | undefined) => {
		const compiled = compileBashArgumentPattern(pattern);
		const bindings = bindBashArgumentPattern(compiled, command);
		if (bindings) return { compiled, bindings, ready: true };
		const mismatch = update.mismatch;
		const entry = index === undefined ? undefined : pattern.arguments[index];
		if (mismatch && index !== undefined && entry?.kind === "exact" && entry.raw === mismatch.previous) {
			const preview = [...pattern.arguments];
			preview[index] = { kind: "exact", raw: mismatch.current };
			const bindings = bindBashArgumentPattern(compileBashArgumentPattern({ ...pattern, arguments: preview }), command);
			if (bindings) return { compiled, bindings, ready: false };
		}
		throw new Error("The edited rule must match the current command.");
	};
	let state = bind(update.pattern, mismatchIndex);
	const setSyntaxes = new Set(update.pattern.arguments.flatMap((entry) => entry.kind === "set" ? [entry.syntax] : []));
	const locked = new Set([...suggestArgumentSets(command)].flatMap(([index, entry]) => setSyntaxes.has(entry.syntax) ? [index - 1, index] : []));
	const changed = () => !isDeepStrictEqual(state.compiled.pattern, update.pattern);
	const byArgument = () => new Map(state.bindings.flatMap((range, index) => range && range.start < range.end ? [[range.start, {
		...range, index, entry: state.compiled.pattern.arguments[index],
		editable: state.compiled.pattern.arguments[index].kind !== "set" && ![...locked].some((index) => index >= range.start && index < range.end),
	}]] as const : []));
	const candidate = (index: number, entries: readonly Entry[]) => {
		const binding = state.bindings[index];
		if (!binding || !byArgument().get(binding.start)?.editable) throw new Error("This part of the saved rule cannot be edited here.");
		const next = [...state.compiled.pattern.arguments];
		next.splice(index, 1, ...entries);
		const nextMismatch = mismatchIndex !== undefined && index < mismatchIndex ? mismatchIndex + entries.length - 1 : mismatchIndex;
		return { next: bind({ ...state.compiled.pattern, arguments: next }, nextMismatch), nextMismatch };
	};
	return {
		byArgument,
		changed,
		ready: () => state.ready,
		validate(index: number, entries: readonly Entry[]) { candidate(index, entries); },
		replace(index: number, entries: readonly Entry[]) {
			const { next, nextMismatch } = candidate(index, entries);
			state = next;
			mismatchIndex = nextMismatch;
		},
		decision(scope: BashRuleScope): BashDialogDecision {
			if (!state.ready) throw new Error("Resolve the mismatch before updating this rule.");
			return { type: "expand-set-rule", scope, ...(changed() ? { pattern: state.compiled.pattern } : {}) };
		},
	};
}
