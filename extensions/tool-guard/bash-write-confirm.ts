import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BashDecisionCapture } from "./bash-decision-history.ts";
import { resolveBashWriteTarget, type BashWriteRedirect } from "./bash-write-redirect.ts";
import { directoryDenial, type DirectoryPolicy } from "./directory-policy.ts";
import { realpathOrResolve } from "./path-policy.ts";
import type { BashRuleScope, EvaluatedBashCommand, LoadedConfigState, StoredWritePathRule } from "./types.ts";
import { confirmFileMutation } from "./ui.ts";

export type BashWritePolicy = {
	allows: (cwd: string, target: string, config: LoadedConfigState) => boolean;
	save: (scope: BashRuleScope, rule: StoredWritePathRule) => Promise<void>;
};

type BashWriteFailure = { outcome: "blocked-rule-error" | "blocked-no-ui" | "denied-user" | "denied-directory"; reason: string };

export async function confirmBashWrites(
	ctx: ExtensionContext,
	commands: EvaluatedBashCommand[],
	config: LoadedConfigState,
	policy: BashWritePolicy,
	reloadConfig: () => Promise<LoadedConfigState>,
	isBypassed: () => boolean,
	history?: BashDecisionCapture,
	directory?: DirectoryPolicy,
): Promise<BashWriteFailure | undefined> {
	const targets = new Map<string, { indexes: Set<number>; redirects: BashWriteRedirect[] }>();
	for (const { index, writeRedirects } of commands) {
		for (const redirect of writeRedirects ?? []) {
			const entry = targets.get(redirect.target) ?? { indexes: new Set<number>(), redirects: [] };
			entry.indexes.add(index);
			entry.redirects.push(redirect);
			targets.set(redirect.target, entry);
		}
	}
	if (!targets.size) return undefined;

	const cwd = await realpathOrResolve(ctx.cwd);
	const changed = async (redirects: BashWriteRedirect[]): Promise<BashWriteFailure | undefined> => {
		for (const entry of redirects) {
			if (entry.target !== await resolveBashWriteTarget(entry.cwd, entry.destination)) {
				return { outcome: "blocked-rule-error", reason: `Bash redirect target changed during authorization: ${entry.redirect}` };
			}
		}
	};
	for (const [path, { indexes, redirects }] of targets) {
		if (isBypassed()) return undefined;
		const access = directory?.decision(cwd, path, config);
		if (access?.type === "denied") {
			const reason = directoryDenial(path, access.root);
			history?.denyAccess("directory", reason, [...indexes], path);
			return { outcome: "denied-directory", reason };
		}
		if (policy.allows(cwd, path, config)) continue;
		const stale = await changed(redirects);
		if (isBypassed()) return undefined;
		if (stale) return stale;
		if (!ctx.hasUI) return { outcome: "blocked-no-ui", reason: `Bash redirect outside CWD blocked because no UI is available: ${path}` };
		let savedScope: BashRuleScope | undefined;
		const decision = await confirmFileMutation(ctx, path, config, policy.save, {
			redirects: [...new Set(redirects.map(({ redirect, source }) => `${redirect} — ${source}`))],
			approved(scope, approvedPath = path) {
				savedScope = scope;
				history?.act(scope ? "save-rule" : "allow-once", [...indexes], scope, approvedPath);
			},
			denied(directory) {
				history?.act("deny", [...indexes], "global", directory);
				history?.denyAccess("directory", `Directory denied: ${directory}`, [...indexes], directory);
			},
		}, directory ? { save: directory.save, isBypassed } : undefined);
		if (isBypassed()) return undefined;
		if (decision?.block) {
			if (decision.directoryDenied) return { outcome: "denied-directory", reason: decision.reason };
			if (decision.reason === "Blocked by user") {
				history?.act("deny", [...indexes], undefined, path);
				return { outcome: "denied-user", reason: `Bash redirect blocked by user: ${path}` };
			}
			return { outcome: "blocked-rule-error", reason: decision.reason };
		}
		if (savedScope && savedScope !== "session") config = await reloadConfig();
	}
	for (const { redirects } of targets.values()) {
		const stale = await changed(redirects);
		if (stale) return stale;
	}
}
