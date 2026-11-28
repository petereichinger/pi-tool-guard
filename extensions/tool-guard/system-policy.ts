import { readFile } from "node:fs/promises";
import { compileStoredBashRule } from "./rule-utils.ts";
import { compileBashDeclarativeRule, type BashDeclarativeRuleSpec } from "./bash-cli-rule.ts";
import type { BashRule, PermissionConfig } from "./types.ts";

export const systemPolicyUrl = new URL("./system-policy.json", import.meta.url);

type SystemOverrides = NonNullable<NonNullable<PermissionConfig["bash"]>["system"]>;
export type LoadedSystemPolicy = {
	entries: BashDeclarativeRuleSpec[];
	rules: BashRule[];
	errors: string[];
};

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSystemOverrides(value: unknown): SystemOverrides {
	if (!object(value) || Object.keys(value).some((key) => key !== "enabled" && key !== "disabled")) {
		throw new Error("bash.system must be an object with only enabled and disabled fields");
	}
	if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
		throw new Error("bash.system.enabled must be a boolean");
	}
	if (value.disabled !== undefined && (!Array.isArray(value.disabled)
		|| value.disabled.some((id) => typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)))) {
		throw new Error("bash.system.disabled must be an array of rule IDs");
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
	let entries: BashDeclarativeRuleSpec[] = [];
	try {
		entries = await readSystemPolicy();
		const rules = entries.map((entry) => compileStoredBashRule(entry, "system", "allow"));
		validateGlobalSystemConfig(config);
		const overrides = config.bash?.system ?? {};
		if (configErrors.length > 0) throw new Error("global config has errors; System rules are inactive");
		return {
			entries,
			rules: overrides.enabled === false ? [] : rules.filter((_rule, index) => !overrides.disabled?.includes(entries[index].id)),
			errors: [],
		};
	} catch (error: unknown) {
		return { entries, rules: [], errors: [`${systemPolicyUrl.pathname}: ${error instanceof Error ? error.message : String(error)}`] };
	}
}
