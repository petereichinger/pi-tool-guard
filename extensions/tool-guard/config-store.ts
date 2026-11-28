import { createScopedJsonStore, resolveScopedConfigLocations } from "pi-scoped-config";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { canonicalizeForPolicy, stripAtPrefix } from "./path-policy.ts";
import { loadSystemPolicy, validateGlobalSystemConfig } from "./system-policy.ts";
import type { CliRuleSpec } from "./bash-cli-rule.ts";
import type { BashArgumentPattern } from "./bash-argument-rules.ts";
import { compileStoredBashRule, compileStoredBashRules, storedBashRule } from "./rule-utils.ts";
import type {
	BashRule,
	BashRuleList,
	BashRuleScope,
	GitTarget,
	LoadedConfigFile,
	LoadedConfigState,
	PermissionConfig,
	PersistentBashRuleScope,
	RepoConfigLocation,
	StoredBashRule,
	StructuredBashPattern,
	StoredWriteDirectoryRule,
	WriteDirectoryRule,
} from "./types.ts";

function defaultConfig(): PermissionConfig {
	return { version: 1, bash: { allow: [], deny: [] }, write: { allowDirectories: [] }, git: { allowTargets: [], denyTargets: [] } };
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

export function compileStoredGitTargets(entries: unknown, label: string, list: BashRuleList = "allow"): { targets: GitTarget[]; errors: string[] } {
	const targets: GitTarget[] = [];
	const errors: string[] = [];
	if (entries === undefined) return { targets, errors };
	if (!Array.isArray(entries)) return { targets, errors: [`${label}: Git ${list}Targets must be an array`] };
	for (const [index, entry] of entries.entries()) {
		try {
			targets.push(canonicalizeGitTarget(entry));
		} catch (error: any) {
			errors.push(`${label}: ignored Git target #${index + 1}: ${error.message}`);
		}
	}
	return { targets, errors };
}

function normalizeConfig(value: unknown): PermissionConfig {
	const config = value && typeof value === "object" && !Array.isArray(value) ? (value as PermissionConfig) : defaultConfig();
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

const configStore = createScopedJsonStore<PermissionConfig>({
	name: "tool-guard",
	legacyNames: ["simple-permissions"],
	indent: "\t",
	decode(value, context) {
		const warnings: string[] = [];
		if (context.scope === "global") {
			const bash = (value as { bash?: unknown } | undefined)?.bash;
			if (bash && typeof bash === "object" && !Array.isArray(bash) && "defaults" in bash) {
				const old = bash as Record<string, unknown>;
				if (!Object.hasOwn(old, "system")) old.system = old.defaults;
				delete old.defaults;
			}
			try { validateGlobalSystemConfig(value); }
			catch (error) { warnings.push(error instanceof Error ? error.message : String(error)); }
		}
		return { value: normalizeConfig(value), warnings };
	},
});

function projectIsTrusted(ctx: any): boolean {
	return typeof ctx?.isProjectTrusted === "function" && ctx.isProjectTrusted();
}

function storedWriteDirectoryPath(entry: StoredWriteDirectoryRule): { path?: string; description?: string } {
	if (typeof entry === "string") return { path: entry };
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
	return {
		path: typeof entry.path === "string" ? entry.path : undefined,
		description: typeof entry.description === "string" ? entry.description : undefined,
	};
}

async function compileStoredWriteDirectories(
	entries: StoredWriteDirectoryRule[] | undefined,
	scope: PersistentBashRuleScope,
	path: string,
): Promise<{ rules: WriteDirectoryRule[]; errors: string[] }> {
	const rules: WriteDirectoryRule[] = [];
	const errors: string[] = [];
	for (const [index, entry] of (entries ?? []).entries()) {
		const { path: sourcePath, description } = storedWriteDirectoryPath(entry);
		if (!sourcePath) {
			errors.push(`${path}: ignored ${scope} write allow directory #${index + 1}: missing string path`);
			continue;
		}
		try {
			const absolutePath = resolve(dirname(path), stripAtPrefix(sourcePath));
			rules.push({ path: await canonicalizeForPolicy(absolutePath), scope, description });
		} catch (error: any) {
			errors.push(`${path}: ignored ${scope} write allow directory #${index + 1} ${sourcePath}: ${error.message}`);
		}
	}
	return { rules, errors };
}

async function compileConfigFile(
	file: {
		writePath: string;
		sourcePath?: string;
		value?: unknown;
		warnings: readonly string[];
		errors: readonly string[];
	},
	scope: PersistentBashRuleScope,
): Promise<LoadedConfigFile> {
	const path = file.sourcePath ?? file.writePath;
	const config = structuredClone(file.value ?? defaultConfig()) as PermissionConfig;
	const allow = compileStoredBashRules(config.bash?.allow, scope, "allow", path);
	const deny = compileStoredBashRules(config.bash?.deny, scope, "deny", path);
	const writeAllowDirectories = await compileStoredWriteDirectories(config.write?.allowDirectories, scope, path);
	const git = compileStoredGitTargets(config.git?.allowTargets, `${path}: ${scope}`);
	const gitDeny = compileStoredGitTargets(config.git?.denyTargets, `${path}: ${scope}`, "deny");
	return {
		path,
		scope,
		config,
		allowRules: allow.rules,
		denyRules: deny.rules,
		writeAllowDirectories: writeAllowDirectories.rules,
		gitAllowTargets: git.targets,
		gitDenyTargets: gitDeny.targets,
		errors: [
			...file.warnings,
			...file.errors,
			...allow.errors,
			...deny.errors,
			...writeAllowDirectories.errors,
			...git.errors,
			...gitDeny.errors,
		],
	};
}

export async function loadConfigs(ctx: any): Promise<LoadedConfigState> {
	const trusted = projectIsTrusted(ctx);
	const scoped = await configStore.load({ cwd: ctx.cwd, projectTrusted: trusted });
	const globalConfig = await compileConfigFile(scoped.global, "global");
	const system = await loadSystemPolicy(globalConfig.config, globalConfig.errors);

	let directoryConfig: LoadedConfigFile;
	if (scoped.directory) {
		directoryConfig = await compileConfigFile(scoped.directory, "directory");
	} else {
		const locations = await resolveScopedConfigLocations({
			cwd: ctx.cwd,
			name: "tool-guard",
			discoverRepository: false,
		});
		directoryConfig = await compileConfigFile(
			{ writePath: locations.directory.writePath, warnings: [], errors: [] },
			"directory",
		);
	}

	const repoConfig = scoped.repo ? await compileConfigFile(scoped.repo, "repo") : undefined;
	const repoLocation: RepoConfigLocation | undefined =
		trusted && scoped.repository && scoped.repo
			? {
				repoRoot: scoped.repository.root,
				commonDir: scoped.repository.commonDir,
				configPath: scoped.repo.writePath,
			}
			: undefined;

	return {
		cwd: scoped.cwd,
		global: globalConfig,
		directory: directoryConfig,
		repo: repoConfig,
		repoLocation,
		systemPolicyEntries: system.entries,
		...(system.errors.length > 0 && system.entries.length === 0 ? { systemPolicyUnavailable: true } : {}),
		allowRules: [...directoryConfig.allowRules, ...(repoConfig?.allowRules ?? []), ...globalConfig.allowRules, ...system.rules],
		denyRules: [...directoryConfig.denyRules, ...(repoConfig?.denyRules ?? []), ...globalConfig.denyRules],
		writeAllowDirectories: [
			...directoryConfig.writeAllowDirectories,
			...(repoConfig?.writeAllowDirectories ?? []),
			...globalConfig.writeAllowDirectories,
		],
		gitAllowTargets: [
			...(directoryConfig.gitAllowTargets ?? []),
			...(repoConfig?.gitAllowTargets ?? []),
			...(globalConfig.gitAllowTargets ?? []),
		],
		gitDenyTargets: [
			...(directoryConfig.gitDenyTargets ?? []),
			...(repoConfig?.gitDenyTargets ?? []),
			...(globalConfig.gitDenyTargets ?? []),
		],
		errors: [
			...new Set([
				...scoped.errors,
				...scoped.warnings,
				...directoryConfig.errors,
				...(repoConfig?.errors ?? []),
				...globalConfig.errors,
				...system.errors,
			]),
		],
	};
}

export function invalidateConfigCache() {
	configStore.invalidate();
}

async function loadWritableConfig(
	ctx: any,
	scope: PersistentBashRuleScope,
): Promise<{ path: string; sourcePath?: string; config: PermissionConfig }> {
	configStore.invalidate();
	const trusted = projectIsTrusted(ctx);
	if (scope !== "global" && !trusted) {
		throw new Error(`Cannot write ${scope} config for an untrusted project`);
	}

	const scoped = await configStore.load({ cwd: ctx.cwd, projectTrusted: trusted });
	const file = scope === "global" ? scoped.global : scope === "directory" ? scoped.directory : scoped.repo;
	if (!file) {
		if (scope === "repo") throw new Error("Not inside a Git repository; repo scope is unavailable");
		throw new Error(`${scope} config is unavailable`);
	}
	if (file.errors.length > 0) throw new Error(file.errors.join("\n"));
	return {
		path: file.writePath,
		sourcePath: file.sourcePath,
		config: structuredClone(file.value ?? defaultConfig()) as PermissionConfig,
	};
}

async function saveConfigFile(path: string, config: PermissionConfig) {
	await configStore.write(path, config);
}

export async function addPersistentRule(ctx: any, scope: PersistentBashRuleScope, list: BashRuleList, sourceOrPattern: string | StructuredBashPattern | CliRuleSpec) {
	const entry = typeof sourceOrPattern === "string" ? { source: sourceOrPattern }
		: "bashCommand" in sourceOrPattern ? sourceOrPattern : { argumentPattern: sourceOrPattern };
	const rule = compileStoredBashRule(entry, scope, list);
	const file = await loadWritableConfig(ctx, scope);
	file.config.bash ??= { allow: [], deny: [] };
	file.config.bash.allow ??= [];
	file.config.bash.deny ??= [];
	file.config.bash[list]!.push(storedBashRule(rule));
	await saveConfigFile(file.path, file.config);
}

export async function setSystemPolicyEnabled(ctx: any, action: "disable" | "restore", target: string): Promise<void> {
	if (action !== "disable" && action !== "restore") throw new Error("Expected disable or restore");
	const file = await loadWritableConfig(ctx, "global");
	validateGlobalSystemConfig(file.config);
	const system = await loadSystemPolicy(file.config);
	if (system.errors.length > 0) throw new Error(system.errors.join("\n"));
	if (target !== "all" && !system.entries.some((entry) => entry.id === target)) {
		throw new Error(`No System rule with ID ${target}`);
	}
	file.config.bash ??= {};
	const overrides = file.config.bash.system ?? {};
	if (target === "all") {
		file.config.bash.system = action === "restore" ? { enabled: true, disabled: [] } : { ...overrides, enabled: false };
	} else {
		const disabled = new Set(overrides.disabled ?? []);
		if (action === "disable") disabled.add(target);
		else disabled.delete(target);
		file.config.bash.system = { ...overrides, disabled: [...disabled] };
	}
	await saveConfigFile(file.path, file.config);
}

type BashAllowRuleStore = {
	entries: StoredBashRule[];
	paths: string[];
	save(entries: StoredBashRule[]): Promise<void>;
};

async function sameConfigFile(first: string, second: string): Promise<boolean> {
	if (await canonicalizeForPolicy(first) === await canonicalizeForPolicy(second)) return true;
	const metadata = await Promise.all([first, second].map(async (path) => {
		try { return await stat(path, { bigint: true }); }
		catch (error: any) {
			if (error.code === "ENOENT") return undefined;
			throw error;
		}
	}));
	return metadata[0] !== undefined && metadata[1] !== undefined
		&& metadata[0].dev === metadata[1].dev && metadata[0].ino === metadata[1].ino;
}

export async function updateBashAllowRule(
	ctx: any,
	rule: BashRule,
	pattern: BashArgumentPattern,
	destination: BashRuleScope,
	sessionRules: BashRule[],
	onSessionRulesChanged: () => void,
): Promise<void> {
	if (rule.list !== "allow") throw new Error("Only Bash allow rules can be updated");
	if (rule.scope === "system") throw new Error("System rules are read-only");
	const original = storedBashRule(rule);
	const replacement = { ...(typeof original === "string" ? {} : original), argumentPattern: pattern };
	delete replacement.source;
	const compiled = compileStoredBashRule(replacement, destination, "allow");
	const updated = storedBashRule(compiled);
	invalidateConfigCache();

	const openStore = async (scope: BashRuleScope): Promise<BashAllowRuleStore> => {
		if (scope === "session") {
			const rules = [...sessionRules];
			const entries = rules.map(storedBashRule);
			return {
				entries, paths: [],
				async save(next) {
					const previous = [...sessionRules];
					const nextRules = next.map((entry) => {
						const index = entries.findIndex((candidate) => isDeepStrictEqual(candidate, entry));
						return index === -1 ? compileStoredBashRule(entry, "session", "allow") : rules[index];
					});
					sessionRules.splice(0, sessionRules.length, ...nextRules);
					try { onSessionRulesChanged(); }
					catch (error) {
						sessionRules.splice(0, sessionRules.length, ...previous);
						try { onSessionRulesChanged(); }
						catch (rollbackError) {
							throw new AggregateError([error, rollbackError], "Session rule save failed; rollback failed", { cause: error });
						}
						throw error;
					}
				},
			};
		}
		const file = await loadWritableConfig(ctx, scope);
		return {
			entries: file.config.bash?.allow ?? [],
			paths: [...new Set([file.path, file.sourcePath].filter((path): path is string => path !== undefined))],
			async save(entries) {
				const config = structuredClone(file.config);
				config.bash ??= {};
				config.bash.allow = entries;
				if (Array.isArray(config.bashAllowRules)) config.bashAllowRules = entries;
				await saveConfigFile(file.path, config);
			},
		};
	};

	try {
		const source = await openStore(rule.scope);
		const indices = source.entries.flatMap((entry, index) => isDeepStrictEqual(entry, original) ? [index] : []);
		if (indices.length !== 1) {
			throw new Error(`The ${rule.scope} Bash allow rule no longer exists or has changed, or is not unique`);
		}
		const index = indices[0];
		const target = destination === rule.scope ? source : await openStore(destination);
		if (target !== source) {
			for (const sourcePath of source.paths) {
				for (const targetPath of target.paths) {
					if (await sameConfigFile(sourcePath, targetPath)) {
						throw new Error("Cannot move Bash allow rules between scopes that use the same config file");
					}
				}
			}
		}
		const duplicate = target.entries.some((entry, entryIndex) => {
			if (target === source && entryIndex === index) return false;
			try {
				const candidate = compileStoredBashRule(entry, destination, "allow");
				return candidate.argumentPattern !== undefined && "pattern" in candidate.argumentPattern
					&& compiled.argumentPattern !== undefined && "pattern" in compiled.argumentPattern
					&& isDeepStrictEqual(candidate.argumentPattern.pattern, compiled.argumentPattern.pattern);
			} catch { return false; }
		});
		if (duplicate) throw new Error(`The ${destination} scope already contains this Bash allow rule`);

		const remaining = source.entries.filter((_entry, entryIndex) => entryIndex !== index);
		if (target === source) {
			const entries = [...source.entries];
			entries[index] = updated;
			await source.save(entries);
			return;
		}
		await source.save(remaining);
		try { await target.save([...target.entries, updated]); }
		catch (error) {
			try { await source.save(source.entries); }
			catch (rollbackError) {
				throw new AggregateError([error, rollbackError], "Bash allow rule move failed; rollback failed to restore the original source rule", { cause: error });
			}
			throw error;
		}
	} finally {
		invalidateConfigCache();
	}
}

export async function addPersistentWriteDirectory(ctx: any, scope: PersistentBashRuleScope, directory: string) {
	const file = await loadWritableConfig(ctx, scope);
	file.config.write ??= { allowDirectories: [] };
	file.config.write.allowDirectories ??= [];
	file.config.write.allowDirectories.push({ path: directory });
	await saveConfigFile(file.path, file.config);
}

export async function addPersistentGitTarget(ctx: any, scope: PersistentBashRuleScope, target: GitTarget, list: BashRuleList = "allow") {
	const canonical = canonicalizeGitTarget(target);
	const file = await loadWritableConfig(ctx, scope);
	file.config.git = file.config.git && typeof file.config.git === "object" && !Array.isArray(file.config.git) ? file.config.git : {};
	const key = list === "allow" ? "allowTargets" : "denyTargets";
	file.config.git[key] ??= [];
	const compiled = compileStoredGitTargets(file.config.git[key], file.path, list);
	if (compiled.errors.length > 0) throw new Error(compiled.errors.join("\n"));
	file.config.git[key] = compiled.targets;
	if (!compiled.targets.some((entry) => entry.gitDir === canonical.gitDir && entry.workTree === canonical.workTree)) {
		file.config.git[key].push(canonical);
	}
	await saveConfigFile(file.path, file.config);
}

export async function removePersistentGitTargets(ctx: any, scope: PersistentBashRuleScope, target: string, list: BashRuleList = "allow") {
	const file = await loadWritableConfig(ctx, scope);
	file.config.git = file.config.git && typeof file.config.git === "object" && !Array.isArray(file.config.git) ? file.config.git : {};
	const key = list === "allow" ? "allowTargets" : "denyTargets";
	const entries = file.config.git[key];
	if (target === "all") {
		file.config.git[key] = [];
	} else {
		const index = Number(target) - 1;
		const compiled = compileStoredGitTargets(entries, file.path, list);
		if (compiled.errors.length > 0) throw new Error(`${compiled.errors.join("\n")}\nClear all Git targets to remove invalid entries.`);
		if (!Number.isInteger(index) || index < 0 || index >= compiled.targets.length) throw new Error(`No ${scope} Git target #${target}`);
		compiled.targets.splice(index, 1);
		file.config.git[key] = compiled.targets;
	}
	await saveConfigFile(file.path, file.config);
}

export async function clearPersistentRule(ctx: any, scope: PersistentBashRuleScope, list: BashRuleList, target: string) {
	const file = await loadWritableConfig(ctx, scope);
	file.config.bash ??= { allow: [], deny: [] };
	file.config.bash.allow ??= [];
	file.config.bash.deny ??= [];
	const rules = file.config.bash[list]!;
	if (target === "all") {
		rules.splice(0, rules.length);
	} else {
		const index = Number(target) - 1;
		const validIndices = rules.flatMap((entry, storedIndex) => {
			try {
				compileStoredBashRule(entry, scope, list);
				return [storedIndex];
			} catch {
				return [];
			}
		});
		if (!Number.isInteger(index) || index < 0 || index >= validIndices.length) {
			throw new Error(`No ${scope} ${list} rule #${target}`);
		}
		rules.splice(validIndices[index], 1);
	}
	await saveConfigFile(file.path, file.config);
}

export async function clearPersistentWriteDirectory(ctx: any, scope: PersistentBashRuleScope, target: string) {
	const file = await loadWritableConfig(ctx, scope);
	file.config.write ??= { allowDirectories: [] };
	file.config.write.allowDirectories ??= [];
	const rules = file.config.write.allowDirectories;
	if (target === "all") {
		rules.splice(0, rules.length);
	} else {
		const index = Number(target) - 1;
		if (!Number.isInteger(index) || index < 0 || index >= rules.length) {
			throw new Error(`No ${scope} write rule #${target}`);
		}
		rules.splice(index, 1);
	}
	await saveConfigFile(file.path, file.config);
}
