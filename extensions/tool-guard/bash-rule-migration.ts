import { isDeepStrictEqual } from "node:util";
import { parseBashArgumentCommand } from "./bash-argument-rules.ts";
import { escapeRegExp } from "./regex.ts";
import { compileStoredBashRule, legacyBashSource, storedBashRule } from "./rule-utils.ts";
import { staticShellWord } from "./shell-word.ts";
import type { BashRuleScope, LegacyBashRule, PermissionConfig, StoredBashRule } from "./types.ts";

export function legacyBashRules(config: PermissionConfig): LegacyBashRule[] {
	return (["allow", "deny"] as const).flatMap((list) => (config.bash?.[list] ?? []).flatMap((entry, index) => {
		const source = legacyBashSource(entry);
		return source === undefined ? [] : [{ list, index, entry, source }];
	}));
}

export async function proposeExactLegacyRule(rule: LegacyBashRule): Promise<StoredBashRule | undefined> {
	const command = rule.source.slice(1, -1).replace(/\\([.*+?^${}()|[\]\\])/g, "$1");
	if (!command || `^${escapeRegExp(command)}$` !== rule.source) return undefined;
	const parsed = await parseBashArgumentCommand(command);
	if (!parsed || parsed.arguments.some(({ kind }) => kind === "expansion")) return undefined;
	const executable = staticShellWord(parsed.executable);
	if (!executable) return undefined;
	const argv = parsed.arguments.map(({ value }) => value);
	if (rule.list === "allow" && executable === "git" && argv[0]?.startsWith("-")) return undefined;
	return {
		...(typeof rule.entry === "object" && typeof rule.entry?.description === "string" ? { description: rule.entry.description } : {}),
		bashInvocation: { executable, argv },
	};
}

export function applyBashMigration(
	config: PermissionConfig,
	scope: BashRuleScope,
	expected: LegacyBashRule[],
	replacements: (StoredBashRule | undefined)[],
): PermissionConfig {
	const current = legacyBashRules(config);
	if (!current.length || !isDeepStrictEqual(current, expected) || replacements.length !== current.length) {
		throw new Error("The legacy Bash rules changed while the migration was open");
	}
	const next = structuredClone(config);
	delete next.bashAllowRules;
	next.bash ??= {};
	for (const list of ["allow", "deny"] as const) {
		const byIndex = new Map(current.flatMap((rule, i) => rule.list === list ? [[rule.index, replacements[i]]] as const : []));
		next.bash[list] = (next.bash[list] ?? []).flatMap((entry, index) => {
			if (!byIndex.has(index)) return [entry];
			const replacement = byIndex.get(index);
			return replacement === undefined ? [] : [storedBashRule(compileStoredBashRule(replacement, scope, list))];
		});
	}
	return next;
}
