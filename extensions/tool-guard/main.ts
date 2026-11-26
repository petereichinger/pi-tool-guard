import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmShell } from "./bash-confirm.ts";
import { registerGuardCommands } from "./commands.ts";
import { WRITING_TOOLS, SESSION_RULES_ENTRY_TYPE } from "./constants.ts";
import { addPersistentGitTarget, canonicalizeGitTarget, addPersistentWriteDirectory, invalidateConfigCache, loadConfigs } from "./config-store.ts";
import { canonicalizeForPolicy, isInside, realpathOrResolve, stripAtPrefix } from "./path-policy.ts";
import { createPermissionRequestRunner } from "./permission-queue.ts";
import { persistedSessionRules, loadSessionRules } from "./session-rules.ts";
import { confirmFileMutation } from "./ui.ts";
import type { BashRule, BashRuleScope, GitTarget, PersistentBashRuleScope } from "./types.ts";
import { registerYoloMode } from "./yolo-mode.ts";

const POLICY_PROMPT =
	"\n\nPermission policy active: read/list/search tools are allowed; write/edit targets inside the current working directory are allowed; write/edit targets outside the current working directory require user confirmation unless they are under a scoped write-directory allow rule; agent bash and PowerShell tool calls are guarded. Bash calls are parsed with tree-sitter-bash and classified command-by-command; PowerShell calls conservatively require approval as a complete script. Command allow/deny rules apply to each parsed Bash sub-command or complete PowerShell script. The current working directory repository target is automatically allowed unless explicitly denied by a Git target rule. Other Git commands first require approval of their canonical Git metadata directory and worktree, including harmless Git commands. Explicit Git target denies override target approvals. Target approval does not approve an operation: ordinary command rules and prompts then apply to the normalized Git command. Unknown Git targets require one-time approval and cannot be saved or normalized. Deny rules match both raw and normalized commands and override all approvals. Other fully harmless Bash lines are allowed automatically unless a deny rule matches. Matching deny regexes override allows and block the shell tool call.";
const STRICT_PROMPT =
	" Potentially harmful or unclassified commands require approval unless they match a session, directory, repo, or global allow regex.";
const RISKY_ONLY_PROMPT =
	"\n\nTool Guard risky-only mode is active: statically analyzed Bash commands with no read-only or risk classification may run without approval. Recognized risks, unresolved Bash, and PowerShell still require approval unless explicitly allowed. Deny rules, Git target checks, and write/edit path checks still apply. This mode does not confine shell commands.";
const YOLO_PROMPT =
	"\n\nYOLO mode is active: tool-guard allows all shell and file mutation tool calls without confirmation.";

export default function toolGuard(pi: ExtensionAPI) {
	const bashAllowRules: BashRule[] = [];
	const bashDenyRules: BashRule[] = [];
	const writeAllowDirectories: string[] = [];
	const gitAllowTargets: GitTarget[] = [];
	const gitDenyTargets: GitTarget[] = [];
	let sessionRuleErrors: string[] = [];
	const runPermissionRequest = createPermissionRequestRunner();
	const yoloMode = registerYoloMode(pi);
	let guardMode: "strict" | "risky-only" = "strict";
	const reloadConfigs = async (ctx: any) => {
		invalidateConfigCache();
		return loadConfigs(ctx);
	};
	const saveSessionRules = () => {
		sessionRuleErrors = [];
		pi.appendEntry(SESSION_RULES_ENTRY_TYPE, persistedSessionRules(bashAllowRules, bashDenyRules, writeAllowDirectories, gitAllowTargets, gitDenyTargets));
	};

	const replaceSessionRules = (allowRules: BashRule[], denyRules: BashRule[], allowDirectories: string[], targets: GitTarget[], denyTargets: GitTarget[]) => {
		gitAllowTargets.splice(0, gitAllowTargets.length, ...targets);
		gitDenyTargets.splice(0, gitDenyTargets.length, ...denyTargets);
		bashAllowRules.splice(0, bashAllowRules.length, ...allowRules);
		bashDenyRules.splice(0, bashDenyRules.length, ...denyRules);
		writeAllowDirectories.splice(0, writeAllowDirectories.length, ...allowDirectories);
	};

	const addWriteAllowDirectory = async (ctx: any, scope: BashRuleScope, path: string) => {
		if (scope === "session") {
			if (!writeAllowDirectories.includes(path)) writeAllowDirectories.push(path);
			saveSessionRules();
			return;
		}
		await addPersistentWriteDirectory(ctx, scope as PersistentBashRuleScope, path);
	};

	registerGuardCommands(pi, {
		bashAllowRules,
		bashDenyRules,
		writeAllowDirectories,
		gitAllowTargets,
		gitDenyTargets,
		saveSessionRules,
		getSessionRuleErrors: () => sessionRuleErrors,
	});

	pi.registerCommand("guard-mode", {
		description: "Show or change the shell approval mode: strict or risky-only",
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode === "strict" || mode === "risky-only") guardMode = mode;
			else if (mode) {
				ctx.ui.notify("Usage: /guard-mode [strict|risky-only]", "warning");
				return;
			}
			ctx.ui.setStatus("tool-guard-mode", guardMode === "risky-only" ? "Guard: risky-only" : undefined);
			ctx.ui.notify(`Tool Guard mode: ${guardMode}${yoloMode.isEnabled() ? " (/yolo is active and bypasses checks)" : ""}`, "info");
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		guardMode = "strict";
		if (ctx.hasUI) ctx.ui.setStatus("tool-guard-mode", undefined);
		const session = loadSessionRules(ctx);
		const writeAllowDirectoryRules = await Promise.all(
			session.writeAllowDirectories.map((path) => canonicalizeForPolicy(resolve(ctx.cwd, stripAtPrefix(path)))),
		);
		replaceSessionRules(session.allowRules, session.denyRules, writeAllowDirectoryRules, session.gitAllowTargets ?? [], session.gitDenyTargets ?? []);
		sessionRuleErrors = session.errors;
		const config = await loadConfigs(ctx);
		const warnings = [...sessionRuleErrors, ...config.errors];
		if (ctx.hasUI && warnings.length > 0) {
			ctx.ui.notify(`tool-guard warnings:\n${warnings.join("\n")}`, "warning");
		}
	});

	pi.on("before_agent_start", async (event) => ({
		systemPrompt: event.systemPrompt + POLICY_PROMPT +
			(yoloMode.isEnabled() ? YOLO_PROMPT : guardMode === "risky-only" ? RISKY_ONLY_PROMPT : STRICT_PROMPT),
	}));

	const authorizeShell = async (ctx: ExtensionContext, shell: "bash" | "powershell", command: string) => {
		if (yoloMode.isEnabled()) return undefined;
		const config = await reloadConfigs(ctx);
		return confirmShell(
			ctx,
			shell,
			command,
			bashAllowRules,
			bashDenyRules,
			config,
			saveSessionRules,
			runPermissionRequest,
			() => reloadConfigs(ctx),
			yoloMode.isEnabled,
			{
				sessionTargets: gitAllowTargets,
				sessionDenyTargets: gitDenyTargets,
				saveTarget: async (scope: BashRuleScope, target: GitTarget) => {
					const canonical = canonicalizeGitTarget(target);
					if (scope === "session") {
						if (!gitAllowTargets.some((entry) => entry.gitDir === canonical.gitDir && entry.workTree === canonical.workTree)) {
							gitAllowTargets.push(canonical);
						}
						saveSessionRules();
					} else {
						await addPersistentGitTarget(ctx, scope, canonical);
					}
				},
			},
			() => guardMode === "risky-only",
		);
	};

	type AuthorizationRequest = {
		ctx: ExtensionContext;
		shell: "bash" | "powershell";
		command: string;
		respond: (decision: Promise<string | null>) => void;
	};
	pi.events.on("tool-guard:authorize-shell:v1", (data) => {
		const request = data as Partial<AuthorizationRequest> | undefined;
		if (!request?.ctx || (request.shell !== "bash" && request.shell !== "powershell") ||
			typeof request.command !== "string" || typeof request.respond !== "function") return;
		request.respond(authorizeShell(request.ctx, request.shell, request.command)
			.then((decision) => decision?.block ? decision.reason : null));
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			return authorizeShell(ctx, event.toolName, String((event.input as any).command ?? ""));
		}
		if (yoloMode.isEnabled()) return undefined;

		if (!WRITING_TOOLS.has(event.toolName)) return undefined;

		const inputPath = (event.input as any).path;
		if (typeof inputPath !== "string") return undefined;

		const cwdReal = await realpathOrResolve(ctx.cwd);
		const absolutePath = resolve(ctx.cwd, stripAtPrefix(inputPath));
		const targetReal = await canonicalizeForPolicy(absolutePath);

		if (isInside(cwdReal, targetReal)) return undefined;

		return runPermissionRequest(async () => {
			if (yoloMode.isEnabled()) return undefined;
			// Recheck after earlier permission requests have completed. Their newly
			// saved session or persistent rules may already permit this write.
			if (writeAllowDirectories.some((directory) => isInside(directory, targetReal))) return undefined;

			const config = await reloadConfigs(ctx);
			if (yoloMode.isEnabled()) return undefined;
			if (config.writeAllowDirectories.some((rule) => isInside(rule.path, targetReal))) return undefined;

			return confirmFileMutation(
				ctx,
				event.toolName,
				inputPath,
				targetReal,
				cwdReal,
				config,
				(scope, path) => addWriteAllowDirectory(ctx, scope, path),
			);
		});
	});
}
