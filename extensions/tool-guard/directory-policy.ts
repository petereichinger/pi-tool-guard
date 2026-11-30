import { isInside } from "./path-policy.ts";
import type { BashRuleScope, LoadedConfigState } from "./types.ts";

export type DirectoryDecision =
	| { type: "denied"; root: string }
	| { type: "workspace" }
	| { type: "allowed"; scope: BashRuleScope }
	| { type: "ask" };

export function directoryDecision(
	workspace: string,
	target: string,
	config: LoadedConfigState,
	sessionAllows: readonly string[],
): DirectoryDecision {
	const denied = config.directoryDenies?.find(({ path }) => isInside(path, target));
	if (denied) return { type: "denied", root: denied.path };
	if (isInside(workspace, target)) return { type: "workspace" };
	if (sessionAllows.some((path) => isInside(path, target))) return { type: "allowed", scope: "session" };
	const allowed = config.writeAllowDirectories?.find(({ path }) => isInside(path, target));
	return allowed ? { type: "allowed", scope: allowed.scope } : { type: "ask" };
}

export type DirectoryPolicy = {
	decision: (workspace: string, target: string, config: LoadedConfigState) => DirectoryDecision;
	save: (action: "allow" | "deny", directory: string) => Promise<void>;
};

export function directoryDenial(target: string, root: string): string {
	return `Directory denied: ${target} (under ${root})`;
}
