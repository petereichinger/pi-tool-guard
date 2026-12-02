import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { basename, isAbsolute, win32 } from "node:path";
import { APPROVAL_TOKEN } from "./approval-ipc.ts";

let sdk: typeof import("@earendil-works/pi-coding-agent") | undefined;
try {
	sdk = await import("@earendil-works/pi-coding-agent");
} catch {
	// The guard also runs in hosts that do not provide the Pi tool SDK.
}

export function controlledBashEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name, value]) => {
		const key = name.toUpperCase();
		return !["BASH_ENV", "ENV", "BASHOPTS", "SHELLOPTS", APPROVAL_TOKEN].includes(key)
			&& !key.startsWith("BASH_FUNC_") && !/^\(\)\s*\{/.test(value ?? "");
	}));
}

export type ControlledBashAuthorization = (request: {
	ctx: ExtensionContext;
	toolCallId: string;
	command: string;
	env: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}) => Promise<string | null | undefined>;

const preamble = "if ! builtin shopt -u lastpipe; then\n"
	+ "  builtin printf '%s\\n' 'tool-guard: cannot disable Bash lastpipe; command not executed' >&2\n"
	+ "  exit 125\nfi\n";

const registrations = new WeakMap<ExtensionAPI, object>();

export function usesControlledBash(pi: ExtensionAPI): boolean {
	const parameters = registrations.get(pi);
	return parameters !== undefined && pi.getAllTools?.().find(({ name }) => name === "bash")?.parameters === parameters;
}

export function installControlledBash(pi: ExtensionAPI, authorize?: ControlledBashAuthorization): boolean {
	if (typeof pi.registerTool !== "function" || typeof sdk?.createBashToolDefinition !== "function"
		|| typeof sdk.createLocalBashOperations !== "function" || typeof sdk.getShellConfig !== "function") return false;

	const { createBashToolDefinition, createLocalBashOperations, getShellConfig } = sdk;
	const definition = createBashToolDefinition(process.cwd());
	const parameters = { ...definition.parameters };
	pi.registerTool({
		...definition,
		parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const command = params.command;
			const timeout = params.timeout;
			const shell = getShellConfig().shell;
			const name = process.platform === "win32" ? win32.basename(shell).toLowerCase() : basename(shell);
			const wslLauncher = process.platform === "win32" && /[\\/](?:system32|sysnative)[\\/]bash\.exe$/i.test(shell);
			if (!isAbsolute(shell) || (name !== "bash" && name !== "bash.exe") || wslLauncher) {
				throw new Error("tool-guard: a known platform Bash executable is required; command not executed");
			}
			let hooked = false;
			const local = createLocalBashOperations({ shellPath: shell });
			const controlled = createBashToolDefinition(ctx.cwd, {
				shellPath: shell,
				spawnHook: (context) => {
					hooked = true;
					return { ...context, command: preamble + command, env: controlledBashEnv(context.env) };
				},
				operations: {
					async exec(source, cwd, options) {
						if (!hooked || source !== preamble + command || !options.env) {
							throw new Error("tool-guard: Pi did not apply the controlled Bash spawn hook; command not executed");
						}
						if (signal?.aborted) throw new Error("aborted");
						const reason = await authorize?.({ ctx, toolCallId, command, env: options.env, signal });
						if (signal?.aborted) throw new Error("aborted");
						if (reason != null) throw new Error(reason);
						return local.exec(source, cwd, options);
					},
				},
			});
			return controlled.execute(toolCallId, { command, timeout }, signal, onUpdate, ctx);
		},
	});
	registrations.set(pi, parameters);
	return true;
}
