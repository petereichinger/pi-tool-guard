import { createHash } from "node:crypto";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { literalControls } from "./rule-editor-tui.ts";
import type { BashAnalysis } from "./types.ts";

export const PARENT_BASH_APPROVAL = "tool-guard:parent-bash:v1";
export const APPROVAL_CONTEXT_MISMATCH = "Parent and worker Bash approval contexts differ";
export type ParentBashDecision = "allow" | "deny" | "unavailable";

export function approvalFingerprint(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">, env: NodeJS.ProcessEnv, analysis: BashAnalysis): string {
	const environment = Object.entries(env).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	const snapshot = JSON.stringify([ctx.cwd, ctx.isProjectTrusted?.() === true, environment, analysis], (_, value) => value instanceof Set ? [...value].sort() : value);
	return createHash("sha256").update(snapshot).digest("hex");
}

const shellSessionKeys = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];
const pathKey = (env: NodeJS.ProcessEnv) => Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";

export function applyShellEnvironmentPatch(env: NodeJS.ProcessEnv, patch: unknown): NodeJS.ProcessEnv | undefined {
	if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return undefined;
	const names = [pathKey(env), ...shellSessionKeys];
	const entries = Object.entries(patch);
	if (entries.length !== names.length || entries.some(([name, value]) => !names.includes(name) || (value !== null && typeof value !== "string"))) {
		return undefined;
	}
	const result = { ...env };
	for (const [name, value] of entries) {
		if (value === null) delete result[name];
		else result[name] = value;
	}
	return result;
}

export async function forwardBashApproval(ctx: ExtensionContext, command: string, environment: string, startupEnv: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ParentBashDecision> {
	// Pi adjusts PATH and session variables after starting its RPC process.
	const shellEnvironment = Object.fromEntries([pathKey(startupEnv), ...shellSessionKeys].map((key) => [key, startupEnv[key] ?? null]));
	const response = await ctx.ui.select(`${PARENT_BASH_APPROVAL}\n${JSON.stringify({ command, environment, shellEnvironment })}`,
		["allow", "deny", "unavailable"], { blockedKind: "permission", signal });
	if (signal?.aborted) return "deny";
	return response === "allow" || response === "unavailable" ? response : "deny";
}

export function workerApprovalContext(ctx: ExtensionContext, worker: string, signal: AbortSignal): ExtensionContext {
	const label = literalControls(`Worker ${worker} · ${ctx.cwd} · Session rules are saved in the parent`);
	const original = ctx.ui;
	const ui: ExtensionUIContext = Object.create(original, {
		select: { value: (title: string, choices: string[], options?: Parameters<ExtensionUIContext["select"]>[2]) => original.select(
			`${label}\n${title}`, choices, { ...options, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal },
		) },
		custom: { value: async <T>(factory: Parameters<typeof original.custom<T>>[0], options: Parameters<typeof original.custom<T>>[1]) => {
			if (signal.aborted) return undefined;
			let cancel: (() => void) | undefined;
			try {
				return await original.custom<T>((tui, theme, keys, done) => {
					cancel = () => done(undefined as T);
					signal.addEventListener("abort", cancel, { once: true });
					if (signal.aborted) cancel();
					const decorate = (component: Awaited<ReturnType<typeof factory>>) => {
						if (options?.overlay) return component;
						return Object.create(component, { render: { value: (width: number) => [
							truncateToWidth(theme.fg("muted", label), width), ...component.render(width),
						] } });
					};
					const component = factory(tui, theme, keys, (result) => done(signal.aborted ? undefined as T : result));
					return component instanceof Promise ? component.then(decorate) : decorate(component);
				}, options);
			} finally {
				if (cancel) signal.removeEventListener("abort", cancel);
			}
		} },
	});
	return Object.create(ctx, { ui: { value: ui } });
}
