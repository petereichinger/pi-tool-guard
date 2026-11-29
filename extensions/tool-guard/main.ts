import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmShell } from "./bash-confirm.ts";
import { BASH_HISTORY_ENTRY_TYPE, captureBashDecision, type BashDecisionSource } from "./bash-decision-history.ts";
import { registerBashHistoryTool } from "./bash-history-tool.ts";
import { registerGuardCommands } from "./commands.ts";
import { WRITING_TOOLS, SESSION_RULES_ENTRY_TYPE } from "./constants.ts";
import { addPersistentWritePathRule, invalidateConfigCache, loadConfigs } from "./config-store.ts";
import { canonicalizeForPolicy, isInside, realpathOrResolve, stripAtPrefix } from "./path-policy.ts";
import { createPermissionRequestRunner } from "./permission-queue.ts";
import { persistedSessionRules, loadSessionRules } from "./session-rules.ts";
import { confirmFileMutation } from "./ui.ts";
import type { BashRule, BashRuleScope, GitTarget, StoredWritePathRule, WritePathRule } from "./types.ts";
import { compileWritePathRule, matchesWritePathRule } from "./write-path-rules.ts";
import { registerYoloMode } from "./yolo-mode.ts";

const POLICY_PROMPT =
	"\n\nPermission policy active: read/list/search tools are allowed; write/edit targets inside the current working directory are allowed; write/edit targets outside the current working directory require user confirmation unless a scoped write allow rule matches their resolved path; agent bash and PowerShell tool calls are guarded. Bash calls are parsed with tree-sitter-bash and classified command-by-command; PowerShell calls conservatively require approval as a complete script. Command allow/deny rules apply to each parsed Bash sub-command or complete PowerShell script. Git repositories and worktrees do not need separate approval. Explicit Git target denies still block matching resolved targets. Ordinary command rules and prompts apply to the normalized Git command when the target resolves, or to the original command when it does not. Deny rules match both raw and normalized commands and override all approvals. System read-only Bash approvals are evaluated by rules, like other scopes. Matching deny regexes override allows and block the shell tool call.";
const STRICT_PROMPT =
	" Potentially harmful or unclassified commands require approval unless they match a session, directory, repo, or global allow rule.";
const YOLO_PROMPT =
	"\n\nYOLO mode is active: tool-guard allows all shell and file mutation tool calls without confirmation.";

export default function toolGuard(pi: ExtensionAPI) {
	const bashAllowRules: BashRule[] = [];
	const bashDenyRules: BashRule[] = [];
	const writeAllowDirectories: string[] = [];
	const writeAllowPaths: WritePathRule[] = [];
	const gitDenyTargets: GitTarget[] = [];
	let sessionRuleErrors: string[] = [];
	const runPermissionRequest = createPermissionRequestRunner();
	const { isYoloEnabled } = registerYoloMode(pi);
	const reloadConfigs = async (ctx: any) => {
		invalidateConfigCache();
		return loadConfigs(ctx);
	};
	const saveSessionRules = () => {
		pi.appendEntry(SESSION_RULES_ENTRY_TYPE, persistedSessionRules(bashAllowRules, bashDenyRules, writeAllowDirectories, gitDenyTargets, writeAllowPaths));
		sessionRuleErrors = [];
	};

	const replaceSessionRules = (allowRules: BashRule[], denyRules: BashRule[], allowDirectories: string[], denyTargets: GitTarget[]) => {
		gitDenyTargets.splice(0, gitDenyTargets.length, ...denyTargets);
		bashAllowRules.splice(0, bashAllowRules.length, ...allowRules);
		bashDenyRules.splice(0, bashDenyRules.length, ...denyRules);
		writeAllowDirectories.splice(0, writeAllowDirectories.length, ...allowDirectories);
	};

	const addWriteAllowPath = async (ctx: ExtensionContext, scope: BashRuleScope, entry: StoredWritePathRule) => {
		if (scope !== "session") return addPersistentWritePathRule(ctx, scope, entry);
		writeAllowPaths.push(compileWritePathRule(entry, scope));
		try { saveSessionRules(); }
		catch (error) {
			writeAllowPaths.pop();
			throw error;
		}
	};

	registerBashHistoryTool(pi, runPermissionRequest);
	registerGuardCommands(pi, {
		bashAllowRules,
		bashDenyRules,
		writeAllowDirectories,
		writeAllowPaths,
		gitDenyTargets,
		saveSessionRules,
		getSessionRuleErrors: () => sessionRuleErrors,
	});

	pi.on("session_start", async (_event, ctx) => {
		const session = loadSessionRules(ctx);
		const writeAllowDirectoryRules = await Promise.all(
			session.writeAllowDirectories.map((path) => canonicalizeForPolicy(resolve(ctx.cwd, stripAtPrefix(path)))),
		);
		replaceSessionRules(session.allowRules, session.denyRules, writeAllowDirectoryRules, session.gitDenyTargets);
		writeAllowPaths.splice(0, writeAllowPaths.length, ...(session.writeAllowPaths ?? []));
		sessionRuleErrors = session.errors;
		const config = await loadConfigs(ctx);
		const warnings = [...sessionRuleErrors, ...config.errors];
		if (ctx.hasUI && warnings.length > 0) {
			ctx.ui.notify(`tool-guard warnings:\n${warnings.join("\n")}`, "warning");
		}
	});

	pi.on("before_agent_start", async (event) => ({
		systemPrompt: event.systemPrompt + POLICY_PROMPT +
			(isYoloEnabled() ? YOLO_PROMPT : STRICT_PROMPT),
	}));

	const authorizeShell = async (ctx: ExtensionContext, shell: "bash" | "powershell", command: string, source?: BashDecisionSource) => {
		const history = shell === "bash" && source ? captureBashDecision(source) : undefined;
		const session = history ? ctx.sessionManager : undefined;
		try {
			if (isYoloEnabled()) {
				history?.finish("bypassed");
				return undefined;
			}
			const config = await reloadConfigs(ctx);
			return await confirmShell(
				ctx,
				shell,
				command,
				bashAllowRules,
				bashDenyRules,
				config,
				saveSessionRules,
				runPermissionRequest,
				() => reloadConfigs(ctx),
				isYoloEnabled,
				gitDenyTargets,
				history,
			);
		} finally {
			if (history) {
				try {
					if (ctx.sessionManager === session) pi.appendEntry(BASH_HISTORY_ENTRY_TYPE, history.record);
				} catch {
					try { if (ctx.hasUI) ctx.ui.notify("Could not record Bash authorization history.", "warning"); }
					catch { /* The originating session may have closed. */ }
				}
			}
		}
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
		const source = request.shell === "bash" ? { requestId: randomUUID() } : undefined;
		request.respond(authorizeShell(request.ctx, request.shell, request.command, source)
			.then((decision) => decision?.block ? decision.reason : null));
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const { toolCallId, parentToolCallId } = event;
			const source = toolCallId ? { toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}) } : undefined;
			return authorizeShell(ctx, event.toolName, String((event.input as any).command ?? ""), source);
		}
		if (isYoloEnabled()) return undefined;

		if (!WRITING_TOOLS.has(event.toolName)) return undefined;

		const inputPath = (event.input as any).path;
		if (typeof inputPath !== "string") return undefined;

		const cwdReal = await realpathOrResolve(ctx.cwd);
		const absolutePath = resolve(ctx.cwd, stripAtPrefix(inputPath));
		const targetReal = await canonicalizeForPolicy(absolutePath);

		if (isInside(cwdReal, targetReal)) return undefined;

		return runPermissionRequest(async () => {
			if (isYoloEnabled()) return undefined;
			// Recheck after earlier permission requests have completed. Their newly
			// saved session or persistent rules may already permit this write.
			if (writeAllowDirectories.some((directory) => isInside(directory, targetReal)) ||
				writeAllowPaths.some((rule) => matchesWritePathRule(rule, targetReal))) return undefined;

			const config = await reloadConfigs(ctx);
			if (isYoloEnabled()) return undefined;
			if (config.writeAllowDirectories.some((rule) => isInside(rule.path, targetReal)) ||
				config.writeAllowPaths?.some((rule) => matchesWritePathRule(rule, targetReal))) return undefined;

			return confirmFileMutation(ctx, targetReal, config, (scope, entry) => addWriteAllowPath(ctx, scope, entry));
		});
	});
}
