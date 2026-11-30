import { LEGACY_SESSION_RULES_ENTRY_TYPE, SESSION_RULES_ENTRY_TYPE, SESSION_SYSTEM_SETS_ENTRY_TYPE } from "./constants.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bundledSystemPolicySets } from "./system-policy.ts";
import { compileStoredBashRules, storedBashRule } from "./rule-utils.ts";
import { legacyBashRules } from "./bash-rule-migration.ts";
import { canonicalizeGitTarget, compileStoredGitDenyTargets } from "./config-store.ts";
import type { BashRule, GitTarget, LegacyBashRule, LoadedSessionRuleState, PermissionConfig, StoredWriteDirectoryRule, StoredWritePathRule } from "./types.ts";
import { compileStoredWritePathRules, compileWritePathRule } from "./write-path-rules.ts";

function normalizeConfig(value: unknown): PermissionConfig {
	const config = value && typeof value === "object" && !Array.isArray(value) ? (value as PermissionConfig) : { version: 1, bash: {} };
	config.version ??= 1;
	config.bash = config.bash && typeof config.bash === "object" && !Array.isArray(config.bash) ? config.bash : {};
	config.bash.allow = Array.isArray(config.bash.allow) ? config.bash.allow : [];
	config.bash.deny = Array.isArray(config.bash.deny) ? config.bash.deny : [];
	config.write = config.write && typeof config.write === "object" && !Array.isArray(config.write) ? config.write : {};
	config.write.allowDirectories = Array.isArray(config.write.allowDirectories) ? config.write.allowDirectories : [];
	if (Array.isArray(config.bashAllowRules) && config.bash.allow.length === 0) {
		config.bash.allow = config.bashAllowRules;
	}
	return config;
}

function storedWriteDirectoryPath(entry: StoredWriteDirectoryRule): string | undefined {
	if (typeof entry === "string") return entry;
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	return typeof entry.path === "string" ? entry.path : undefined;
}

function compileWriteDirectories(entries: StoredWriteDirectoryRule[] | undefined): { directories: string[]; errors: string[] } {
	const directories: string[] = [];
	const errors: string[] = [];
	for (const [index, entry] of (entries ?? []).entries()) {
		const path = storedWriteDirectoryPath(entry);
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

	const config = normalizeConfig(latest);
	const allow = compileStoredBashRules(config.bash?.allow, "session", "allow", "session tool-guard entry");
	const deny = compileStoredBashRules(config.bash?.deny, "session", "deny", "session tool-guard entry");
	const writeAllowDirectories = compileWriteDirectories(config.write?.allowDirectories);
	const writeAllowPaths = compileStoredWritePathRules(config.write?.allowPaths, "session", "session tool-guard entry");
	const gitDeny = compileStoredGitDenyTargets(config.git?.denyTargets, "session tool-guard entry");
	return {
		legacyBashRules: legacyBashRules(config),
		allowRules: allow.rules,
		denyRules: deny.rules,
		writeAllowDirectories: writeAllowDirectories.directories,
		writeAllowPaths: writeAllowPaths.rules,
		gitDenyTargets: gitDeny.targets,
		errors: [...allow.errors, ...deny.errors, ...writeAllowDirectories.errors, ...writeAllowPaths.errors, ...gitDeny.errors],
	};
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
