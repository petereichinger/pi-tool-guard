import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { compileStoredBashRules, isLegacyBashRule, isLegacyRegexRule } from "./rule-utils.ts";
import { compileStoredWritePathRules } from "./write-path-rules.ts";
import type { BashRuleScope, GitTarget, LegacyBashRule, PermissionConfig, StoredWriteDirectoryRule } from "./types.ts";

export function defaultPermissionConfig(): PermissionConfig {
	return { version: 1, bash: { allow: [], deny: [] }, write: { allowDirectories: [] }, git: { denyTargets: [] } };
}

export function canonicalizeGitTarget(value: unknown): GitTarget {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a Git target object");
	const target = value as GitTarget;
	const canonicalize = (path: unknown): string => {
		if (typeof path !== "string" || path.includes("\0")) {
			throw new Error("Git target paths must be absolute strings, optionally using environment variables");
		}
		const expanded = path.replace(/\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, bareName: string | undefined, bracedName: string | undefined) => {
			const name = bareName ?? bracedName!;
			const value = process.env[name];
			if (value === undefined) throw new Error(`Environment variable $${name} is not set`);
			return value;
		});
		if (!isAbsolute(expanded)) throw new Error("Git target paths must resolve to absolute paths");
		let current = resolve(expanded);
		const missing: string[] = [];
		while (true) {
			try {
				return resolve(realpathSync(current), ...missing);
			} catch (error: any) {
				if (error.code !== "ENOENT") throw error;
				const parent = dirname(current);
				if (parent === current) throw error;
				missing.unshift(basename(current));
				current = parent;
			}
		}
	};
	return {
		gitDir: canonicalize(target.gitDir),
		...(target.workTree === undefined ? {} : { workTree: canonicalize(target.workTree) }),
	};
}

export function compileStoredGitDenyTargets(entries: unknown, label: string): { targets: GitTarget[]; errors: string[] } {
	const targets: GitTarget[] = [];
	const errors: string[] = [];
	if (entries === undefined) return { targets, errors };
	if (!Array.isArray(entries)) return { targets, errors: [`${label}: Git denyTargets must be an array`] };
	for (const [index, entry] of entries.entries()) {
		try {
			targets.push(canonicalizeGitTarget(entry));
		} catch (error: any) {
			errors.push(`${label}: ignored Git target #${index + 1}: ${error.message}`);
		}
	}
	return { targets, errors };
}

export function normalizePermissionConfig(value: unknown, scope: "session" | "persistent"): PermissionConfig {
	const config = value && typeof value === "object" && !Array.isArray(value) ? (value as PermissionConfig) : scope === "session" ? { version: 1, bash: {} } : defaultPermissionConfig();
	config.version ??= 1;
	config.bash = config.bash && typeof config.bash === "object" && !Array.isArray(config.bash) ? config.bash : {};
	config.bash.allow = Array.isArray(config.bash.allow) ? config.bash.allow : [];
	config.bash.deny = Array.isArray(config.bash.deny) ? config.bash.deny : [];
	config.write = config.write && typeof config.write === "object" && !Array.isArray(config.write) ? config.write : {};
	if (scope === "session") config.write.allowDirectories = Array.isArray(config.write.allowDirectories) ? config.write.allowDirectories : [];
	else if (config.write.allowDirectories === undefined) config.write.allowDirectories = [];
	if (Array.isArray(config.bashAllowRules) && config.bash.allow.length === 0) {
		config.bash.allow = config.bashAllowRules;
	}
	if (scope === "persistent") delete config.bashAllowRules;
	return config;
}

export function decodeWriteDirectory(entry: StoredWriteDirectoryRule): { path?: string; description?: string } {
	if (typeof entry === "string") return { path: entry };
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
	return {
		path: typeof entry.path === "string" ? entry.path : undefined,
		description: typeof entry.description === "string" ? entry.description : undefined,
	};
}

export function findLegacyBashRules(config: PermissionConfig): LegacyBashRule[] {
	return (["allow", "deny"] as const).flatMap((list) =>
		(config.bash?.[list] ?? []).flatMap((entry, index) => isLegacyBashRule(entry) ? [{ list, index, entry }] : []));
}

export function legacyBashWarnings(label: string, rules: readonly LegacyBashRule[] = []): string[] {
	return rules.map(({ list, index, entry }) => {
		const regex = isLegacyRegexRule(entry);
		const kind = regex ? "full-command regex" : "tool-specific Bash argument-set rule";
		return `${label}: unsupported ${kind} in bash.${list} #${index + 1}; ${regex && list === "deny" ? "Bash is blocked" : `${list} is inactive`} until replaced or removed`;
	});
}

export function compilePermissionRules(config: PermissionConfig, scope: BashRuleScope, label: string) {
	const allow = compileStoredBashRules(config.bash?.allow, scope, "allow", label);
	const deny = compileStoredBashRules(config.bash?.deny, scope, "deny", label);
	const writePaths = compileStoredWritePathRules(config.write?.allowPaths, scope, label);
	const gitDeny = compileStoredGitDenyTargets(config.git?.denyTargets, scope === "session" ? label : `${label}: ${scope}`);
	return {
		rules: { legacyBashRules: findLegacyBashRules(config), allowRules: allow.rules, denyRules: deny.rules,
			writeAllowPaths: writePaths.rules, gitDenyTargets: gitDeny.targets },
		bashErrors: [...allow.errors, ...deny.errors],
		pathErrors: [...writePaths.errors, ...gitDeny.errors],
	};
}
