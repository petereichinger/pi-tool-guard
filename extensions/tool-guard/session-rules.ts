import { LEGACY_SESSION_RULES_ENTRY_TYPE, SESSION_RULES_ENTRY_TYPE, SESSION_SYSTEM_SETS_ENTRY_TYPE } from "./constants.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bundledSystemPolicySets } from "./system-policy.ts";
import { storedBashRule } from "./rule-utils.ts";
import { canonicalizeGitTarget, compilePermissionRules, decodeWriteDirectory, normalizePermissionConfig } from "./permission-config.ts";
import type { BashRule, GitTarget, LegacyBashRule, LoadedSessionRuleState, PermissionConfig, StoredWriteDirectoryRule, StoredWritePathRule } from "./types.ts";
import { compileWritePathRule } from "./write-path-rules.ts";

function compileWriteDirectories(entries: StoredWriteDirectoryRule[] | undefined): { directories: string[]; errors: string[] } {
	const directories: string[] = [];
	const errors: string[] = [];
	for (const [index, entry] of (entries ?? []).entries()) {
		const { path } = decodeWriteDirectory(entry);
		if (!path) {
			errors.push(`session tool-guard entry: ignored session write allow directory #${index + 1}: missing string path`);
			continue;
		}
		directories.push(path);
	}
	return { directories, errors };
}

export function loadSessionRules(ctx: any): LoadedSessionRuleState {
	const entries = ctx.sessionManager.getEntries();
	let latest: unknown;
	for (const entry of entries) {
		if (
			entry.type === "custom" &&
			(entry.customType === SESSION_RULES_ENTRY_TYPE || entry.customType === LEGACY_SESSION_RULES_ENTRY_TYPE)
		) latest = entry.data;
	}
	if (latest === undefined) return { allowRules: [], denyRules: [], writeAllowDirectories: [], writeAllowPaths: [], gitDenyTargets: [], errors: [] };

	const config = normalizePermissionConfig(latest, "session");
	const { rules, bashErrors, pathErrors } = compilePermissionRules(config, "session", "session tool-guard entry");
	const { directories, errors } = compileWriteDirectories(config.write?.allowDirectories);
	return { ...rules, writeAllowDirectories: directories, errors: [...bashErrors, ...errors, ...pathErrors] };
}

export function loadPausedSystemSets(ctx: ExtensionContext): string[] {
	const latest = ctx.sessionManager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === SESSION_SYSTEM_SETS_ENTRY_TYPE);
	const paused: unknown = latest?.type === "custom" ? latest.data : undefined;
	if (!Array.isArray(paused)) return [];
	return bundledSystemPolicySets.map(({ id }) => id).filter((id) => paused.includes(id));
}

export function persistedSessionRules(
	allowRules: BashRule[],
	denyRules: BashRule[],
	writeAllowDirectories: string[],
	gitDenyTargets: GitTarget[] = [],
	writeAllowPaths: readonly StoredWritePathRule[] = [],
	legacyRules: readonly LegacyBashRule[] = [],
): PermissionConfig {
	const bash = { allow: allowRules.map(storedBashRule), deny: denyRules.map(storedBashRule) };
	for (const { list, index, entry } of legacyRules) bash[list].splice(index, 0, entry);
	return {
		version: 1,
		git: { denyTargets: gitDenyTargets.map(canonicalizeGitTarget) },
		bash,
		write: {
			allowDirectories: writeAllowDirectories.map((path) => ({ path })),
			allowPaths: writeAllowPaths.map((entry) => {
				const { kind, pattern } = compileWritePathRule(entry, "session");
				return { kind, pattern };
			}),
		},
	};
}
