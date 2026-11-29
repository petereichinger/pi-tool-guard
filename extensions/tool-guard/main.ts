import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmShell } from "./bash-confirm.ts";
import { BASH_HISTORY_ENTRY_TYPE, captureBashDecision, type BashDecisionSource } from "./bash-decision-history.ts";
import { registerGuardCommands } from "./commands.ts";
import { WRITING_TOOLS, SESSION_RULES_ENTRY_TYPE, SESSION_SYSTEM_SETS_ENTRY_TYPE } from "./constants.ts";
import { addPersistentWritePathRule, invalidateConfigCache, loadConfigs } from "./config-store.ts";
import { canonicalizeForPolicy, isInside, realpathOrResolve, stripAtPrefix } from "./path-policy.ts";
import { createPermissionRequestRunner } from "./permission-queue.ts";
import { persistedSessionRules, loadPausedSystemSets, loadSessionRules } from "./session-rules.ts";
import { confirmFileMutation } from "./ui.ts";
import type { BashRule, BashRuleScope, GitTarget, LoadedConfigState, StoredWritePathRule, WritePathRule } from "./types.ts";
import { compileWritePathRule, matchesWritePathRule } from "./write-path-rules.ts";
import { registerYoloMode } from "./yolo-mode.ts";

const POLICY_PROMPT =
	"\n\nPermission policy active: read/list/search tools are allowed; write/edit targets inside the current working directory are allowed; write/edit targets outside the current working directory require user confirmation unless a scoped write allow rule matches their resolved path; resolvable Bash file redirects use the same write-path policy independently from command approval. Agent Bash tool calls are guarded. Bash calls are parsed with tree-sitter-bash and classified command-by-command. Command allow/deny rules apply to each parsed Bash sub-command. Git repositories and worktrees do not need separate approval. Explicit Git target denies still block matching resolved targets. Ordinary command rules and prompts apply to the normalized Git command when the target resolves, or to the original command when it does not. Deny rules match both raw and normalized commands and override all approvals. Shipped Bash rule sets cover read-only operations and, when enabled, routine Git writes in the current trusted repo. Matching deny regexes override allows and block the shell tool call.";
const STRICT_PROMPT =
	" Potentially harmful or unclassified commands require approval unless they match an active allow rule.";
const YOLO_PROMPT =
	"\n\nYOLO mode is active: tool-guard allows all Bash, write, and edit tool calls without confirmation.";

export default function toolGuard(pi: ExtensionAPI) {
	const bashAllowRules: BashRule[] = [];
	const bashDenyRules: BashRule[] = [];
	const writeAllowDirectories: string[] = [];
	const writeAllowPaths: WritePathRule[] = [];
	const gitDenyTargets: GitTarget[] = [];
	const pausedSystemSets = new Set<string>();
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

	const allowsWritePath = (cwd: string, target: string, config: LoadedConfigState) =>
		isInside(cwd, target) || writeAllowDirectories.some((directory) => isInside(directory, target)) ||
		writeAllowPaths.some((rule) => matchesWritePathRule(rule, target)) ||
		config.writeAllowDirectories.some((rule) => isInside(rule.path, target)) ||
		(config.writeAllowPaths?.some((rule) => matchesWritePathRule(rule, target)) ?? false);

	registerGuardCommands(pi, {
		bashAllowRules,
		bashDenyRules,
		writeAllowDirectories,
		writeAllowPaths,
		gitDenyTargets,
		saveSessionRules,
		getSessionRuleErrors: () => sessionRuleErrors,
		pausedSystemSets,
		setSystemSetPaused(id, paused) {
			const next = new Set(pausedSystemSets);
			if (paused) next.add(id);
			else next.delete(id);
			pi.appendEntry(SESSION_SYSTEM_SETS_ENTRY_TYPE, [...next]);
			if (paused) pausedSystemSets.add(id);
			else pausedSystemSets.delete(id);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		pausedSystemSets.clear();
		for (const id of loadPausedSystemSets(ctx)) pausedSystemSets.add(id);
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

	const authorizeBash = async (ctx: ExtensionContext, command: string, source?: BashDecisionSource) => {
		const history = source ? captureBashDecision(source, command) : undefined;
		const session = history ? ctx.sessionManager : undefined;
		try {
			if (isYoloEnabled()) {
				history?.finish("bypassed");
				return undefined;
			}
			const config = await reloadConfigs(ctx);
			return await confirmShell(
				ctx,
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
				pausedSystemSets,
				{ allows: allowsWritePath, save: (scope, entry) => addWriteAllowPath(ctx, scope, entry) },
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
		shell: "bash";
		command: string;
		respond: (decision: Promise<string | null>) => void;
	};
	pi.events.on("tool-guard:authorize-shell:v1", (data) => {
		const request = data as Partial<AuthorizationRequest> | undefined;
		if (!request?.ctx || request.shell !== "bash" ||
			typeof request.command !== "string" || typeof request.respond !== "function") return;
		request.respond(authorizeBash(request.ctx, request.command, { requestId: randomUUID() })
			.then((decision) => decision?.block ? decision.reason : null));
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash") {
			const { toolCallId, parentToolCallId } = event;
			const source = toolCallId ? { toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}) } : undefined;
			return authorizeBash(ctx, String((event.input as any).command ?? ""), source);
		}
		if (isYoloEnabled()) return undefined;

		if (!WRITING_TOOLS.has(event.toolName)) return undefined;

		const inputPath = (event.input as any).path;
		if (typeof inputPath !== "string") return undefined;

		const absolutePath = resolve(ctx.cwd, stripAtPrefix(inputPath));
		const resolvePaths = () => Promise.all([realpathOrResolve(ctx.cwd), canonicalizeForPolicy(absolutePath)]);
		const [cwdReal, targetReal] = await resolvePaths();
		if (isInside(cwdReal, targetReal)) return undefined;

		return runPermissionRequest(async () => {
			if (isYoloEnabled()) return undefined;
			const config = await reloadConfigs(ctx);
			const [cwdReal, targetReal] = await resolvePaths();
			if (isYoloEnabled() || allowsWritePath(cwdReal, targetReal, config)) return undefined;

			return confirmFileMutation(ctx, targetReal, config, (scope, entry) => addWriteAllowPath(ctx, scope, entry));
		});
	});
}
