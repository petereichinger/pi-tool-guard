import {
	compileBashArgumentPattern,
	expandBashArgumentSets,
	matchesBashArgumentPattern,
	type BashArgumentCommand,
	type BashArgumentPattern,
	type CompiledBashArgumentPattern,
} from "./bash-argument-rules.ts";
import { recognizeArgumentLayout } from "./bash-argument-sets.ts";

export function suggestSimilarBashRule(
	compiled: CompiledBashArgumentPattern,
	command: BashArgumentCommand,
): {
	pattern: BashArgumentPattern;
	additions: { index: number; values: string[] }[];
	mismatch: { index: number; patternIndex: number; previous: string; current: string };
} | undefined {
	const { pattern } = compiled;
	if (pattern.executable !== "gh" || command.executable !== "gh" || pattern.repeat ||
		pattern.arguments.some(({ kind }) => kind === "group") ||
		pattern.arguments.length !== command.arguments.length) return undefined;
	for (const [index, raw] of ["pr", "view"].entries()) {
		const entry = pattern.arguments[index];
		if (entry?.kind !== "exact" || entry.raw !== raw || command.arguments[index]?.raw !== raw) return undefined;
	}
	if (matchesBashArgumentPattern(compiled, command)) return undefined;

	const layout = recognizeArgumentLayout(command);
	if (!layout) return undefined;
	const operand = layout.operands[0];
	if (operand === undefined || layout.flags.some((index) => {
		const entry = pattern.arguments[index];
		return entry.kind !== "exact" || entry.raw !== command.arguments[index].raw;
	})) return undefined;
	const previous = pattern.arguments[operand];
	const { raw: current, value } = command.arguments[operand];
	if (current !== value || !/^[0-9]+$/.test(current) || previous.kind !== "exact" || !/^[0-9]+$/.test(previous.raw) || previous.raw === current) return undefined;

	const shadow = compileBashArgumentPattern({
		...pattern,
		arguments: pattern.arguments.map((entry, index) => index === operand ? { kind: "exact", raw: current } : entry),
	});
	const shadowMatches = matchesBashArgumentPattern(shadow, command);
	const expansion = shadowMatches ? undefined : expandBashArgumentSets(shadow, command);
	if (!expansion && !shadowMatches) return undefined;
	const expanded = expansion?.pattern ?? shadow.pattern;
	return {
		pattern: {
			...expanded,
			arguments: expanded.arguments.map((entry, index) => index === operand ? { ...previous } : entry),
		},
		additions: expansion?.additions ?? [],
		mismatch: { index: operand, patternIndex: operand, previous: previous.raw, current },
	};
}
