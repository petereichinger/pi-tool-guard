import { readFile } from "node:fs/promises";
import { compileStoredBashRule } from "./rule-utils.ts";
import { compileBashDeclarativeRule, type BashDeclarativeRuleSpec } from "./bash-cli-rule.ts";
import type { BashRule, PermissionConfig } from "./types.ts";

export const systemPolicyUrl = new URL("./system/default.system.json", import.meta.url);
export const bundledSystemPolicySets = [
	{ id: "default", title: "Default", description: "Read-only commands and shell helpers", url: systemPolicyUrl },
	{ id: "git-workflow", title: "Git workflow", description: "Routine staging and commits in the current trusted repository", url: new URL("./system/git-workflow.system.json", import.meta.url) },
] as const;

export type SystemOverrides = NonNullable<NonNullable<PermissionConfig["bash"]>["system"]>;
export type SystemPolicySet = {
	id: string;
	title: string;
	description: string;
	url: URL;
	entries: BashDeclarativeRuleSpec[];
	rules: BashRule[];
	globalEnabled: boolean;
	enabled: boolean;
};
export type LoadedSystemPolicy = {
	entries: BashDeclarativeRuleSpec[];
	rules: BashRule[];
	sets: SystemPolicySet[];
	errors: string[];
};

const ruleSets = new WeakMap<BashRule, string>();

export function systemSetForRule(rule: BashRule): string | undefined {
	return ruleSets.get(rule);
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSystemOverrides(value: unknown): SystemOverrides {
	if (!object(value) || Object.keys(value).some((key) => !["enabled", "disabled", "disabledSets"].includes(key))) {
		throw new Error("bash.system must be an object with only enabled, disabled and disabledSets fields");
	}
	if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
		throw new Error("bash.system.enabled must be a boolean");
	}
	for (const field of ["disabled", "disabledSets"] as const) {
		if (value[field] !== undefined && (!Array.isArray(value[field])
			|| value[field].some((id) => typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?![\s\S])/.test(id)))) {
			throw new Error(`bash.system.${field} must be an array of ${field === "disabled" ? "rule" : "set"} IDs`);
		}
	}
	return structuredClone(value) as SystemOverrides;
}

export function validateGlobalSystemConfig(value: unknown): void {
	if (!object(value)) throw new Error("global config must be an object");
	if (value.bash !== undefined && !object(value.bash)) throw new Error("global bash config must be an object");
	if (object(value.bash) && "system" in value.bash) validateSystemOverrides(value.bash.system);
}

export async function readSystemPolicy(url = systemPolicyUrl): Promise<BashDeclarativeRuleSpec[]> {
	const policy: unknown = JSON.parse(await readFile(url, "utf8"));
	if (!object(policy) || policy.version !== 1 || !Array.isArray(policy.rules)
		|| Object.keys(policy).some((key) => key !== "version" && key !== "rules")) {
		throw new Error("expected a version 1 bundled policy with a rules array");
	}
	const ids = new Set<string>();
	return policy.rules.map((entry: unknown) => {
		const rule = compileBashDeclarativeRule(entry);
		if (rule.id === "all" || ids.has(rule.id)) throw new Error(`Invalid or duplicate bundled rule ID: ${rule.id}`);
		ids.add(rule.id);
		return rule;
	});
}

export async function loadSystemPolicy(config: PermissionConfig, configErrors: readonly string[] = []): Promise<LoadedSystemPolicy> {
	const sets: SystemPolicySet[] = [];
	let source = systemPolicyUrl;
	try {
		const ids = new Set<string>();
		for (const bundled of bundledSystemPolicySets) {
			source = bundled.url;
			const entries = await readSystemPolicy(source);
			const rules = entries.map((entry) => {
				if (ids.has(entry.id)) throw new Error(`Duplicate bundled rule ID: ${entry.id}`);
				ids.add(entry.id);
				const rule = compileStoredBashRule(entry, "system", "allow");
				ruleSets.set(rule, bundled.id);
				return rule;
			});
			sets.push({ ...bundled, entries, rules, globalEnabled: false, enabled: false });
		}
		validateGlobalSystemConfig(config);
		const overrides: SystemOverrides = config.bash?.system ?? {};
		if (configErrors.length > 0) throw new Error("global config has errors; System rules are inactive");
		for (const set of sets) {
			set.globalEnabled = overrides.enabled !== false;
			set.enabled = set.globalEnabled && !overrides.disabledSets?.includes(set.id);
		}
		return {
			entries: sets.flatMap((set) => set.entries),
			rules: sets.filter((set) => set.enabled).flatMap((set) => set.rules.filter((_rule, index) => !overrides.disabled?.includes(set.entries[index].id))),
			sets,
			errors: [],
		};
	} catch (error: unknown) {
		for (const set of sets) { set.globalEnabled = false; set.enabled = false; }
		return { entries: sets.flatMap((set) => set.entries), rules: [], sets, errors: [`${source.pathname}: ${error instanceof Error ? error.message : String(error)}`] };
	}
}
