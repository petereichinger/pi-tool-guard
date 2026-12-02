import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BashDecisionOutcome } from "./bash-decision-history.ts";
import { directoryDenial, type DirectoryPolicy } from "./directory-policy.ts";
import { isInside } from "./path-policy.ts";
import { formatDisplayedBashCommand } from "./rule-utils.ts";
import type { BashAnalysis, BashCommandRisk, BashDirectoryAllowScope, LoadedConfigState } from "./types.ts";
import { confirmDirectoryAccess } from "./ui.ts";

export type BashDirectoryFailure = {
	outcome: Extract<BashDecisionOutcome, "denied-directory" | "denied-user" | "blocked-no-ui" | "blocked-rule-error">;
	reason: string;
	path?: string;
	indexes: number[];
};

export function deniedBashDirectory(
	workspace: string,
	analysis: BashAnalysis,
	config: LoadedConfigState,
	policy: DirectoryPolicy,
): BashDirectoryFailure | undefined {
	const check = (path: string, indexes: number[], command?: BashCommandRisk): BashDirectoryFailure | undefined => {
		const state = policy.decision(workspace, path, config);
		if (state.type !== "denied") return;
		return {
			outcome: "denied-directory", path, indexes,
			reason: directoryDenial(path, state.root) + (command ? `; command: ${formatDisplayedBashCommand(command)}` : " (Bash working directory)"),
		};
	};
	const deniedStart = check(workspace, []);
	if (deniedStart) return deniedStart;
	for (const [index, command] of analysis.commands.entries()) {
		const git = command.git?.target;
		const targets = [command.cdDestination, git?.workTree, git?.gitDir, ...(command.writeRedirects ?? []).map(({ target }) => target)];
		for (const path of targets) {
			if (!path) continue;
			const denied = check(path, [index], command);
			if (denied) return denied;
		}
		for (const { path, recursive } of command.removal?.targets ?? []) {
			const denied = check(path, [index], command);
			if (denied) return denied;
			if (!recursive) continue;
			const child = config.directoryDenies?.find((root) => isInside(path, root.path));
			if (child) return {
				outcome: "denied-directory", path: child.path, indexes: [index],
				reason: `Directory denied: ${child.path} (inside recursive removal target ${path}); command: ${formatDisplayedBashCommand(command)}`,
			};
		}
	}
}

function directoryApprovesCd(command: BashCommandRisk): boolean {
	return command.cliFacts?.executable === "cd" && hasSupportedRedirects(command);
}

function hasSupportedRedirects({ cliFacts }: BashCommandRisk): boolean {
	return cliFacts !== undefined && ["none", "read", "discard"].includes(cliFacts.redirects);
}

export function bashDirectoryAllows(
	workspace: string,
	analysis: BashAnalysis,
	config: LoadedConfigState,
	policy: DirectoryPolicy,
): Map<number, BashDirectoryAllowScope> {
	const allows = new Map<number, BashDirectoryAllowScope>();
	for (const [index, command] of analysis.commands.entries()) {
		if (command.cdDestination && directoryApprovesCd(command)) {
			const state = policy.decision(workspace, command.cdDestination, config);
			if (state.type === "allowed") allows.set(index, state.scope);
		} else if (command.removal?.complete && hasSupportedRedirects(command)) {
			const states = command.removal.targets.map(({ parent }) => policy.decision(workspace, parent, config));
			if (states.every((state) => state.type === "allowed" || state.type === "workspace")) {
				allows.set(index, states.find((state) => state.type === "allowed")?.scope ?? "workspace");
			}
		}
	}
	return allows;
}

export async function nextBashDirectoryApproval(
	ctx: ExtensionContext,
	workspace: string,
	analysis: BashAnalysis,
	config: LoadedConfigState,
	policy: DirectoryPolicy,
	approved: ReadonlySet<number>,
	isBypassed: () => boolean,
): Promise<BashDirectoryFailure | { indexes: number[]; commandIndexes: number[]; path?: string; saved: boolean } | undefined> {
	for (const [index, command] of analysis.commands.entries()) {
		if (command.name !== "cd" || approved.has(index)) continue;
		const path = command.cdDestination;
		if (path && policy.decision(workspace, path, config).type !== "ask") continue;
		const indexes = path ? analysis.commands.flatMap((item, index) => item.name === "cd" && item.cdDestination === path ? [index] : []) : [index];
		const details = formatDisplayedBashCommand(command);
		const choice = await confirmDirectoryAccess(ctx, path, details, policy.save, isBypassed);
		if (choice.type === "error") return { outcome: "blocked-rule-error", reason: choice.reason, indexes, path };
		if (choice.type === "no-ui") return { outcome: "blocked-no-ui", reason: `Bash directory access requires approval but no UI is available: ${path ?? details}`, indexes, path };
		if (choice.type === "saved-deny") return { outcome: "denied-directory", reason: `Directory denied: ${path}`, indexes, path };
		if (choice.type === "blocked") return { outcome: "denied-user", reason: `Bash directory access blocked by user: ${path ?? details}`, indexes, path };
		return {
			indexes, commandIndexes: indexes.filter((candidate) => {
				const item = analysis.commands[candidate]!;
				return directoryApprovesCd(item) || (!path && ["no matching Bash allow rule", "command arguments use unresolved shell expansion"].includes(item.reason));
			}),
			path, saved: choice.type === "saved-allow",
		};
	}
}
