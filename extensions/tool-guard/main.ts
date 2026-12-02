import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { analyzeBash } from "./bash-analysis.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmShell } from "./bash-confirm.ts";
import { findLegacyBashRules, legacyBashWarnings } from "./permission-config.ts";
import { BASH_HISTORY_ENTRY_TYPE, captureBashDecision, type BashDecisionSource } from "./bash-decision-history.ts";
import { installControlledBash, usesControlledBash } from "./bash-launch.ts";
import { approvalError, APPROVAL_ENDPOINT, APPROVAL_TOKEN, connectToApprovals, listenForApprovals, type ApprovalReply } from "./approval-ipc.ts";
import { APPROVAL_CONTEXT_MISMATCH, approvalFingerprint, workerApprovalContext } from "./bash-parent-approval.ts";
import { registerGuardCommands } from "./commands.ts";
import { WRITING_TOOLS, SESSION_RULES_ENTRY_TYPE, SESSION_SYSTEM_SETS_ENTRY_TYPE } from "./constants.ts";
import { addPersistentWritePathRule, invalidateConfigCache, loadConfigs, saveGlobalDirectoryDecision } from "./config-store.ts";
import { directoryDecision, directoryDenial, type DirectoryPolicy } from "./directory-policy.ts";
import { canonicalizeForPolicy, realpathOrResolve, stripAtPrefix } from "./path-policy.ts";
import { createPermissionRequestRunner } from "./permission-queue.ts";
import { isLegacyRegexRule } from "./rule-utils.ts";
import { persistedSessionRules, loadPausedSystemSets, loadSessionRules } from "./session-rules.ts";
import { confirmFileMutation } from "./ui.ts";
import type { BashRule, BashRuleScope, GitTarget, LegacyBashRule, LoadedConfigState, StoredWritePathRule, WritePathRule } from "./types.ts";
import { compileWritePathRule, matchesWritePathRule } from "./write-path-rules.ts";
import { registerYoloMode } from "./yolo-mode.ts";

const POLICY_PROMPT =
	"\n\nPermission policy active: dedicated read/list/search tools are ungated. The starting workspace and scoped allowed directories permit resolved Bash cd targets and guarded writes; unknown or unapproved targets require confirmation unless a file-only write rule allows the write. On POSIX, supported rm commands need no command approval when every target's containing directory has write approval. Global directory denies override approvals for the Bash working directory, resolved cd, rm, and Git targets, and guarded writes. Supported Bash output redirects are checked independently from command approval. Bash calls are parsed and evaluated per subcommand; recognized source, dot, eval, and shopt calls are blocked. Explicit command and Git target denies override approvals. Git command allows use normalized arguments when available; command denies check original and normalized arguments. System rules cover bounded command forms, including routine Git writes in the current trusted worktree when enabled. Tool Guard is not a sandbox and cannot see all filesystem effects of Bash commands.";
const STRICT_PROMPT =
	" Potentially harmful or unclassified commands require approval unless they match an active allow rule.";
const YOLO_PROMPT =
	"\n\nYOLO mode is active: tool-guard allows all Bash, write, and edit tool calls without confirmation.";

export default function toolGuard(pi: ExtensionAPI) {
	const bashAllowRules: BashRule[] = [];
	const bashDenyRules: BashRule[] = [];
	const legacyBashRules: LegacyBashRule[] = [];
	const writeAllowDirectories: string[] = [];
	const writeAllowPaths: WritePathRule[] = [];
	const gitDenyTargets: GitTarget[] = [];
	const pausedSystemSets = new Set<string>();
	let sessionRuleErrors: string[] = [];
	let parent: Awaited<ReturnType<typeof listenForApprovals>> | undefined;
	let worker: Awaited<ReturnType<typeof connectToApprovals>> | undefined;
	let connectionError = "parent connection was not initialized";
	const runPermissionRequest = createPermissionRequestRunner();
	const { isYoloEnabled } = registerYoloMode(pi);
	const reloadConfigs = async (ctx: any) => {
		invalidateConfigCache();
		return loadConfigs(ctx);
	};
	const sessionWarnings = () => [...sessionRuleErrors, ...legacyBashWarnings("Session rule snapshot", legacyBashRules)];
	const saveSessionRules = () => {
		const snapshot = persistedSessionRules(bashAllowRules, bashDenyRules, writeAllowDirectories, gitDenyTargets, writeAllowPaths, legacyBashRules);
		pi.appendEntry(SESSION_RULES_ENTRY_TYPE, snapshot);
		legacyBashRules.splice(0, legacyBashRules.length, ...findLegacyBashRules(snapshot));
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

	const directoryPolicy = (ctx: ExtensionContext): DirectoryPolicy => ({
		decision: (workspace, target, config) => directoryDecision(workspace, target, config, writeAllowDirectories),
		save: (action, directory) => saveGlobalDirectoryDecision(ctx, action, directory),
	});
	const allowsWritePath = (cwd: string, target: string, config: LoadedConfigState) => {
		const directory = directoryDecision(cwd, target, config, writeAllowDirectories);
		if (directory.type === "denied") return false;
		return directory.type !== "ask" || writeAllowPaths.some((rule) => matchesWritePathRule(rule, target)) ||
			(config.writeAllowPaths?.some((rule) => matchesWritePathRule(rule, target)) ?? false);
	};

	registerGuardCommands(pi, {
		bashAllowRules,
		bashDenyRules,
		writeAllowDirectories,
		writeAllowPaths,
		gitDenyTargets,
		saveSessionRules,
		getSessionRuleErrors: sessionWarnings,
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
		try {
			if (ctx.mode === "tui" && ctx.hasUI) {
				parent = await listenForApprovals((payload, signal) => authorizeRemote(ctx, payload, signal));
				process.env[APPROVAL_ENDPOINT] = parent.endpoint;
				process.env[APPROVAL_TOKEN] = parent.token;
			} else if (ctx.mode === "rpc") {
				worker = await connectToApprovals(process.env[APPROVAL_ENDPOINT], process.env[APPROVAL_TOKEN]);
				connectionError = "connection closed";
			}
		} catch (error) {
			connectionError = error instanceof Error ? error.message : "connection failed";
			if (ctx.hasUI) ctx.ui.notify(`Tool Guard parent approval: ${connectionError}`, "error");
			if (ctx.mode === "rpc") return;
		}
		pausedSystemSets.clear();
		for (const id of loadPausedSystemSets(ctx)) pausedSystemSets.add(id);
		const session = loadSessionRules(ctx);
		const writeAllowDirectoryRules = await Promise.all(
			session.writeAllowDirectories.map((path) => canonicalizeForPolicy(resolve(ctx.cwd, stripAtPrefix(path)))),
		);
		replaceSessionRules(session.allowRules, session.denyRules, writeAllowDirectoryRules, session.gitDenyTargets);
		writeAllowPaths.splice(0, writeAllowPaths.length, ...(session.writeAllowPaths ?? []));
		legacyBashRules.splice(0, legacyBashRules.length, ...(session.legacyBashRules ?? []));
		sessionRuleErrors = session.errors;
		const config = await loadConfigs(ctx);
		if (!ctx.hasUI) return;
		const warnings = [...sessionRuleErrors, ...config.errors];
		if (warnings.length > 0) {
			ctx.ui.notify(`tool-guard warnings:\n${warnings.join("\n")}`, "warning");
		}
		const legacy = [...legacyBashRules, ...[config.directory, config.repo, config.global].flatMap((file) => file?.legacyBashRules ?? [])];
		const regexCount = legacy.filter(({ entry }) => isLegacyRegexRule(entry)).length;
		if (regexCount > 0) {
			const rules = regexCount === 1 ? "Bash rule is" : "Bash rules are";
			ctx.ui.notify(`Tool Guard: ${regexCount} ${rules} unsupported because full-command regex support ended.`, "warning");
		}
		const setCount = legacy.length - regexCount;
		if (setCount > 0) ctx.ui.notify(`Tool Guard: ${setCount} unsupported tool-specific Bash argument-set ${setCount === 1 ? "rule" : "rules"}.`, "warning");
	});

	pi.on("session_shutdown", async () => {
		worker?.close();
		worker = undefined;
		const endpoint = parent;
		parent = undefined;
		if (endpoint) {
			if (process.env[APPROVAL_ENDPOINT] === endpoint.endpoint) delete process.env[APPROVAL_ENDPOINT];
			if (process.env[APPROVAL_TOKEN] === endpoint.token) delete process.env[APPROVAL_TOKEN];
			await endpoint.close();
		}
	});

	pi.on("before_agent_start", async (event) => ({
		systemPrompt: event.systemPrompt + POLICY_PROMPT +
			(isYoloEnabled() ? YOLO_PROMPT : STRICT_PROMPT),
	}));

	const authorizeBash = async (ctx: ExtensionContext, command: string, source?: BashDecisionSource, startupEnv?: NodeJS.ProcessEnv,
		signal?: AbortSignal, expectedFingerprint?: string) => {
		if (ctx.mode === "rpc") {
			return requestRemote(ctx, async () => {
				if (!startupEnv) throw new Error("Bash requires the controlled launcher in RPC mode");
				const analysis = await analyzeBash(command, ctx.cwd, true, startupEnv);
				return { kind: "bash", command, fingerprint: approvalFingerprint(ctx.cwd, ctx.isProjectTrusted?.() === true, analysis), startupEnv };
			}, signal);
		}
		const history = source ? captureBashDecision(source, command) : undefined;
		const session = history ? ctx.sessionManager : undefined;
		try {
			if (!expectedFingerprint && isYoloEnabled()) {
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
				{ startupEnv, directory: directoryPolicy(ctx), legacySessionRules: legacyBashRules, signal, expectedFingerprint },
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

	function blockedReply(reply: ApprovalReply) {
		return reply.decision === "allow" ? undefined : { block: true, reason: reply.reason } as const;
	}

	async function requestRemote(ctx: ExtensionContext, payload: () => Promise<object>, signal?: AbortSignal) {
		const connection = worker;
		if (!connection?.connected) return blockedReply(approvalError(connectionError));
		try {
			return blockedReply(await connection.request({
				...await payload(), cwd: ctx.cwd, trusted: ctx.isProjectTrusted?.() === true,
				worker: `RPC ${process.pid}`,
			}, signal));
		} catch (error) {
			return blockedReply(approvalError(error instanceof Error ? error.message : "request failed"));
		}
	}

	async function authorizeRemote(ctx: ExtensionContext, payload: unknown, signal: AbortSignal): Promise<ApprovalReply> {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return approvalError("invalid request");
		const request = payload as Record<string, unknown>;
		if (request.cwd !== ctx.cwd || request.trusted !== (ctx.isProjectTrusted?.() === true)) return approvalError("worker directory or trust does not match the parent session");
		const pid = typeof request.worker === "string" ? /^RPC ([0-9]+)$/.exec(request.worker)?.[1] : undefined;
		if (!pid) return approvalError("invalid worker identity");
		const view = workerApprovalContext(ctx, pid, signal);
		let result: { block: true; reason: string } | undefined;
		if (request.kind === "bash" && typeof request.command === "string" &&
			typeof request.fingerprint === "string" && /^[a-f0-9]{64}$/.test(request.fingerprint) &&
			request.startupEnv && typeof request.startupEnv === "object" && !Array.isArray(request.startupEnv) &&
			Object.values(request.startupEnv).every((value) => typeof value === "string")) {
			result = await authorizeBash(view, request.command, { requestId: randomUUID() }, request.startupEnv as NodeJS.ProcessEnv, signal, request.fingerprint);
		} else if (request.kind === "write" && typeof request.path === "string" && typeof request.target === "string") {
			result = await authorizeWrite(view, request.path, signal, request.target);
		} else return approvalError("invalid request");
		if (signal.aborted) return approvalError("request cancelled");
		if (result?.reason === APPROVAL_CONTEXT_MISMATCH) return approvalError(result.reason);
		return result ? { decision: "deny", reason: result.reason } : { decision: "allow" };
	}

	async function authorizeWrite(ctx: ExtensionContext, inputPath: string, signal?: AbortSignal, expectedTarget?: string) {
		if (expectedTarget === undefined && isYoloEnabled()) return undefined;
		const absolutePath = resolve(ctx.cwd, stripAtPrefix(inputPath));
		return runPermissionRequest(async () => {
			if (signal?.aborted) return { block: true, reason: "Write approval cancelled" } as const;
			if (!expectedTarget && isYoloEnabled()) return undefined;
			const [config, cwdReal, targetReal] = await Promise.all([
				reloadConfigs(ctx), realpathOrResolve(ctx.cwd), canonicalizeForPolicy(absolutePath),
			]);
			if (expectedTarget !== undefined && targetReal !== expectedTarget) return { block: true, reason: APPROVAL_CONTEXT_MISMATCH } as const;
			if (signal?.aborted) return { block: true, reason: "Write approval cancelled" } as const;
			if (isYoloEnabled()) return undefined;
			const directory = directoryPolicy(ctx);
			const access = directory.decision(cwdReal, targetReal, config);
			if (access.type === "denied") return { block: true, reason: directoryDenial(targetReal, access.root) } as const;
			if (allowsWritePath(cwdReal, targetReal, config)) return undefined;

			return confirmFileMutation(ctx, targetReal, config, (scope, entry) => addWriteAllowPath(ctx, scope, entry),
				undefined, { save: directory.save, isBypassed: isYoloEnabled });
		});
	}

	installControlledBash(pi, async ({ ctx, command, toolCallId, env, signal }) => {
		const parentToolCallId = /^(.*)\/\d+$/.exec(toolCallId)?.[1];
		const result = await authorizeBash(ctx, command, { toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}) }, env, signal);
		return result?.reason;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash") {
			if (usesControlledBash(pi)) return undefined;
			const { toolCallId, parentToolCallId } = event;
			const source = toolCallId ? { toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}) } : undefined;
			return authorizeBash(ctx, String((event.input as any).command ?? ""), source);
		}
		if (!WRITING_TOOLS.has(event.toolName)) return undefined;
		const inputPath = (event.input as any).path;
		if (typeof inputPath !== "string") return undefined;
		if (ctx.mode === "rpc") {
			return requestRemote(ctx, async () => ({
				kind: "write", path: inputPath,
				target: await canonicalizeForPolicy(resolve(ctx.cwd, stripAtPrefix(inputPath))),
			}));
		}
		return authorizeWrite(ctx, inputPath);
	});
}
