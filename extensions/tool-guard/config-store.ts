import { createScopedJsonStore, resolveScopedConfigLocations } from "pi-scoped-config";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { canonicalizeForPolicy, stripAtPrefix } from "./path-policy.ts";
import { resolveCurrentGitTarget } from "./git-analysis.ts";
import { loadSystemPolicy, systemSetForRule, validateGlobalSystemConfig, type SystemOverrides } from "./system-policy.ts";
import { compileStoredWritePathRules, compileWritePathRule } from "./write-path-rules.ts";
import type { BashDeclarativeRuleSpec } from "./bash-cli-rule.ts";
import type { BashArgumentPattern } from "./bash-argument-rules.ts";
import { compileStoredBashRule, compileStoredBashRules, storedBashRule } from "./rule-utils.ts";
import { applyBashMigration, legacyBashRules } from "./bash-rule-migration.ts";
import type {
	BashRule,
	BashRuleList,
	BashRuleScope,
	GitTarget,
	LegacyBashRule,
	LoadedConfigFile,
	LoadedConfigState,
	PermissionConfig,
	PersistentBashRuleScope,
	RepoConfigLocation,
	StoredBashRule,
	StructuredBashPattern,
	StoredWriteDirectoryRule,
	StoredWritePathRule,
	WriteDirectoryRule,
	WritePathRule,
} from "./types.ts";

function defaultConfig(): PermissionConfig {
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

function normalizeConfig(value: unknown): PermissionConfig {
	const config = value && typeof value === "object" && !Array.isArray(value) ? (value as PermissionConfig) : defaultConfig();
	config.version ??= 1;
	config.bash = config.bash && typeof config.bash === "object" && !Array.isArray(config.bash) ? config.bash : {};
	config.bash.allow = Array.isArray(config.bash.allow) ? config.bash.allow : [];
	config.bash.deny = Array.isArray(config.bash.deny) ? config.bash.deny : [];
	config.write = config.write && typeof config.write === "object" && !Array.isArray(config.write) ? config.write : {};
	if (config.write.allowDirectories === undefined) config.write.allowDirectories = [];
	if (Array.isArray(config.bashAllowRules) && config.bash.allow.length === 0) {
		config.bash.allow = config.bashAllowRules;
	}
	delete config.bashAllowRules;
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
	entries: unknown,
	scope: PersistentBashRuleScope,
	path: string,
): Promise<{ rules: WriteDirectoryRule[]; errors: string[] }> {
	const rules: WriteDirectoryRule[] = [];
	const errors: string[] = [];
	if (entries !== undefined && !Array.isArray(entries)) return { rules, errors: [`${path}: write allowDirectories must be an array`] };
	for (const [index, entry] of ((entries ?? []) as StoredWriteDirectoryRule[]).entries()) {
		const { path: sourcePath, description } = storedWriteDirectoryPath(entry);
		if (!sourcePath || sourcePath.includes("\0")) {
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

async function compileDirectoryDenies(value: unknown, path: string): Promise<{ rules: WriteDirectoryRule[]; errors: string[] }> {
	const rules: WriteDirectoryRule[] = [];
	const errors: string[] = [];
	if (value === undefined) return { rules, errors };
	if (!value || typeof value !== "object" || Array.isArray(value)) return { rules, errors: [`${path}: directory must be an object`] };
	const entries = (value as { deny?: unknown }).deny;
	if (entries === undefined) return { rules, errors };
	if (!Array.isArray(entries)) return { rules, errors: [`${path}: directory.deny must be an array`] };
	for (const [index, entry] of entries.entries()) {
		if (typeof entry !== "string" || !isAbsolute(entry) || entry.includes("\0")) {
			errors.push(`${path}: ignored directory deny #${index + 1}: expected an absolute directory path`);
			continue;
		}
		rules.push({ path: await canonicalizeForPolicy(resolve(entry)), scope: "global" });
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
	const writeAllowPaths = compileStoredWritePathRules(config.write?.allowPaths, scope, path);
	const gitDeny = compileStoredGitDenyTargets(config.git?.denyTargets, `${path}: ${scope}`);
	const directoryDenies = scope === "global" ? await compileDirectoryDenies(config.directory, path)
		: { rules: [], errors: config.directory === undefined ? [] : [`${path}: directory denies are global-only`] };
	return {
		path,
		scope,
		config,
		legacyBashRules: legacyBashRules(config),
		allowRules: allow.rules,
		denyRules: deny.rules,
		writeAllowDirectories: writeAllowDirectories.rules,
		writeAllowPaths: writeAllowPaths.rules,
		gitDenyTargets: gitDeny.targets,
		directoryDenies: directoryDenies.rules,
		errors: [
			...file.warnings,
			...file.errors,
			...allow.errors,
			...deny.errors,
			...writeAllowDirectories.errors,
			...writeAllowPaths.errors,
			...gitDeny.errors,
			...directoryDenies.errors,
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

	let trustedGitTarget: GitTarget | undefined;
	if (repoLocation && system.rules.length > 0) {
		const target = await resolveCurrentGitTarget(scoped.cwd);
		if (target?.workTree === await canonicalizeForPolicy(repoLocation.repoRoot)) trustedGitTarget = target;
	}

	return {
		cwd: scoped.cwd,
		global: globalConfig,
		directory: directoryConfig,
		repo: repoConfig,
		repoLocation,
		systemPolicyEntries: system.entries,
		systemPolicySets: system.sets,
		systemPolicyAvailable: system.errors.length === 0,
		trustedGitTarget,
		allowRules: [...directoryConfig.allowRules, ...(repoConfig?.allowRules ?? []), ...globalConfig.allowRules,
			...system.rules.filter((rule) => systemSetForRule(rule) !== "git-workflow" || trustedGitTarget !== undefined)],
		denyRules: [...directoryConfig.denyRules, ...(repoConfig?.denyRules ?? []), ...globalConfig.denyRules],
		writeAllowDirectories: [
			...directoryConfig.writeAllowDirectories,
			...(repoConfig?.writeAllowDirectories ?? []),
			...globalConfig.writeAllowDirectories,
		],
		directoryDenies: globalConfig.directoryDenies ?? [],
		writeAllowPaths: [
			...(directoryConfig.writeAllowPaths ?? []),
			...(repoConfig?.writeAllowPaths ?? []),
			...(globalConfig.writeAllowPaths ?? []),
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
	const git = config.git;
	if (git && typeof git === "object" && !Array.isArray(git) && Object.hasOwn(git, "allowTargets")) {
		Reflect.deleteProperty(git, "allowTargets");
		if (Object.keys(git).length === 0) delete config.git;
	}
	await configStore.write(path, config);
}

export async function addPersistentRule(ctx: any, scope: PersistentBashRuleScope, list: BashRuleList, spec: StructuredBashPattern | BashDeclarativeRuleSpec | { bashInvocation: unknown; description?: unknown }) {
	const entry = "bashCommand" in spec || "bashAssignment" in spec || "bashInvocation" in spec ? spec : { argumentPattern: spec };
	const rule = compileStoredBashRule(entry, scope, list);
	const file = await loadWritableConfig(ctx, scope);
	file.config.bash ??= { allow: [], deny: [] };
	file.config.bash.allow ??= [];
	file.config.bash.deny ??= [];
	file.config.bash[list]!.push(storedBashRule(rule));
	await saveConfigFile(file.path, file.config);
}

export async function applyPersistentBashMigration(
	ctx: any,
	expected: LoadedConfigFile,
	legacy: LegacyBashRule[],
	replacements: (StoredBashRule | undefined)[],
): Promise<void> {
	const file = await loadWritableConfig(ctx, expected.scope);
	if ((file.sourcePath ?? file.path) !== expected.path || !isDeepStrictEqual(file.config.bash, expected.config.bash)) {
		throw new Error("The Bash policy changed while the migration was open");
	}
	await saveConfigFile(file.path, applyBashMigration(file.config, expected.scope, legacy, replacements));
}

export async function setSystemPolicyEnabled(ctx: any, action: "disable" | "restore", target: string): Promise<void> {
	if (action !== "disable" && action !== "restore") throw new Error("Expected disable or restore");
	const file = await loadWritableConfig(ctx, "global");
	validateGlobalSystemConfig(file.config);
	const system = await loadSystemPolicy(file.config);
	if (system.errors.length > 0) throw new Error(system.errors.join("\n"));
	const set = system.sets.find(({ entries }) => entries.some(({ id }) => id === target));
	if (!set) throw new Error(`No System rule with ID ${target}`);
	file.config.bash ??= {};
	const overrides: SystemOverrides = file.config.bash.system ?? {};
	if (action === "restore" && overrides.disabledSets?.includes(set.id)) throw new Error(`Enable System set ${set.id} before restoring its rules`);
	const disabled = new Set(overrides.disabled ?? []);
	if (action === "disable") disabled.add(target);
	else {
		if (overrides.enabled === false) {
			for (const { id } of system.entries) disabled.add(id);
		}
		disabled.delete(target);
	}
	const updated: SystemOverrides = { ...overrides, ...(action === "restore" ? { enabled: true } : {}), disabled: [...disabled] };
	file.config.bash.system = updated;
	await saveConfigFile(file.path, file.config);
}

export async function setSystemPolicySetEnabled(ctx: any, action: "disable" | "restore", id: string): Promise<void> {
	if (action !== "disable" && action !== "restore") throw new Error("Expected disable or restore");
	const file = await loadWritableConfig(ctx, "global");
	validateGlobalSystemConfig(file.config);
	const system = await loadSystemPolicy(file.config);
	if (system.errors.length > 0) throw new Error(system.errors.join("\n"));
	if (!system.sets.some((set) => set.id === id)) throw new Error(`No System rule set with ID ${id}`);
	file.config.bash ??= {};
	const overrides: SystemOverrides = file.config.bash.system ?? {};
	const disabledSets = new Set(overrides.disabledSets ?? []);
	if (action === "disable") disabledSets.add(id);
	else {
		if (overrides.enabled === false) {
			for (const set of system.sets) disabledSets.add(set.id);
		}
		disabledSets.delete(id);
	}
	const updated: SystemOverrides = { ...overrides, ...(action === "restore" ? { enabled: true } : {}), disabledSets: [...disabledSets] };
	file.config.bash.system = updated;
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
	const replacement = { ...(typeof original === "string" ? {} : original),
		...(rule.description === undefined ? {} : { description: rule.description }), argumentPattern: pattern };
	delete replacement.bashInvocation;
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

export async function addPersistentWritePathRule(ctx: any, scope: PersistentBashRuleScope, rule: StoredWritePathRule): Promise<void> {
	const { kind, pattern } = compileWritePathRule(rule, scope);
	const file = await loadWritableConfig(ctx, scope);
	file.config.write ??= {};
	if (file.config.write.allowPaths !== undefined && !Array.isArray(file.config.write.allowPaths)) {
		throw new Error("write allowPaths must be an array");
	}
	file.config.write.allowPaths ??= [];
	file.config.write.allowPaths.push({ kind, pattern });
	await saveConfigFile(file.path, file.config);
}

export async function saveGlobalDirectoryDecision(ctx: any, action: "allow" | "deny", absoluteDirectory: string): Promise<void> {
	if (action !== "allow" && action !== "deny") throw new Error("Expected allow or deny");
	if (typeof absoluteDirectory !== "string" || !isAbsolute(absoluteDirectory) || absoluteDirectory.includes("\0")) {
		throw new Error("Expected an absolute directory path");
	}
	const directory = await canonicalizeForPolicy(resolve(absoluteDirectory));
	const file = await loadWritableConfig(ctx, "global");
	const allows = await compileStoredWriteDirectories(file.config.write?.allowDirectories, "global", file.sourcePath ?? file.path);
	const denies = await compileDirectoryDenies(file.config.directory, file.path);
	const errors = [...allows.errors, ...denies.errors];
	if (errors.length) throw new Error(errors.join("\n"));
	if (action === "allow") {
		file.config.write ??= {};
		file.config.write.allowDirectories ??= [];
		if (!allows.rules.some(({ path }) => path === directory)) file.config.write.allowDirectories.push(directory);
	} else {
		file.config.directory ??= {};
		file.config.directory.deny ??= [];
		if (!denies.rules.some(({ path }) => path === directory)) file.config.directory.deny.push(directory);
	}
	await saveConfigFile(file.path, file.config);
}

export type PersistentRuleKind = BashRuleList | "write" | "write-path" | "git-deny" | "directory-deny";

export async function removePersistentRule(ctx: any, expected: LoadedConfigFile, kind: PersistentRuleKind, visibleIndex: number) {
	const { scope } = expected;
	if (kind === "directory-deny" && scope !== "global") throw new Error("Directory denies are global-only");
	const file = await loadWritableConfig(ctx, scope);
	const entriesOf = (config: PermissionConfig) => kind === "write" ? config.write?.allowDirectories
		: kind === "write-path" ? config.write?.allowPaths
		: kind === "git-deny" ? config.git?.denyTargets
		: kind === "directory-deny" ? config.directory?.deny : config.bash?.[kind];
	const entries = entriesOf(file.config);
	const changed = () => new Error(`The ${scope} rules changed while the browser was open`);
	if ((file.sourcePath ?? file.path) !== expected.path || !isDeepStrictEqual(entries, entriesOf(expected.config))) throw changed();
	if (!Array.isArray(entries)) throw changed();

	const visibleEntries = kind === "write" ? expected.writeAllowDirectories
		: kind === "write-path" ? expected.writeAllowPaths
		: kind === "git-deny" ? expected.gitDenyTargets
		: kind === "directory-deny" ? expected.directoryDenies : kind === "allow" ? expected.allowRules : expected.denyRules;
	const selected = visibleEntries?.[visibleIndex];
	if (selected === undefined) throw changed();

	let index = -1;
	let currentVisibleIndex = -1;
	for (const [i, entry] of entries.entries()) {
		let compiled: BashRule | WriteDirectoryRule | WritePathRule | GitTarget | undefined;
		if (kind === "write") compiled = (await compileStoredWriteDirectories([entry as StoredWriteDirectoryRule], scope, expected.path)).rules[0];
		else if (kind === "directory-deny") compiled = (await compileDirectoryDenies({ deny: [entry] }, expected.path)).rules[0];
		else if (kind === "write-path") {
			try { compiled = compileWritePathRule(entry, scope); }
			catch { continue; }
		} else if (kind === "git-deny") compiled = compileStoredGitDenyTargets([entry], expected.path).targets[0];
		else {
			try { compiled = compileStoredBashRule(entry, scope, kind); }
			catch { continue; }
		}
		if (compiled === undefined) continue;
		if (++currentVisibleIndex === visibleIndex) {
			if (isDeepStrictEqual(compiled, selected)) index = i;
			break;
		}
	}
	if (index === -1) throw changed();
	entries.splice(index, 1);
	if (kind === "allow" && Array.isArray(file.config.bashAllowRules)) file.config.bashAllowRules = file.config.bash?.allow;
	await saveConfigFile(file.path, file.config);
}
