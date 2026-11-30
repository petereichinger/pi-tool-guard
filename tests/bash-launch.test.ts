import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { controlledBashEnv, installControlledBash, type ControlledBashAuthorization } from "../extensions/tool-guard/bash-launch.ts";

function environment(t: TestContext, values: NodeJS.ProcessEnv) {
	const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
	for (const [name, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	t.after(() => {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
}

function install(authorize?: ControlledBashAuthorization) {
	const tools: any[] = [];
	const api = { registerTool: (tool: unknown) => tools.push(tool) } as unknown as ExtensionAPI;
	assert.equal(installControlledBash(api, authorize), true);
	assert.equal(tools.length, 1);
	assert.equal(tools[0].name, "bash");
	return tools[0];
}

function context(cwd = process.cwd()): ExtensionContext {
	return {
		cwd,
		sessionManager: { getSessionId: () => "controlled-bash-test", getSessionFile: () => undefined },
	} as unknown as ExtensionContext;
}

function output(result: any): string {
	return result.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
}

test("controlledBashEnv removes startup controls and modern and legacy imported functions without mutation", () => {
	const env = {
		BASH_ENV: "startup", ENV: "startup", BASHOPTS: "lastpipe", SHELLOPTS: "noexec",
		"BASH_FUNC_printf%%": "() { echo replaced; }",
		"BASH_FUNC_old()": "() { echo replaced; }",
		legacy: "() { echo replaced; }", bash_env: "startup",
		PATH: "/bin", HOME: "/home/test", PI_SESSION_ID: "session", EMPTY: "", UNSET: undefined,
	};
	const snapshot = { ...env };
	assert.deepEqual(controlledBashEnv(env), {
		PATH: "/bin", HOME: "/home/test", PI_SESSION_ID: "session", EMPTY: "", UNSET: undefined,
	});
	assert.deepEqual(env, snapshot);
	assert.notEqual(controlledBashEnv(env), env);
});

test("controlledBashEnv defaults to the current process environment", (t) => {
	environment(t, { BASH_ENV: "startup", guard_launcher_kept: "retained" });
	const env = controlledBashEnv();
	assert.equal(env.BASH_ENV, undefined);
	assert.equal(env.guard_launcher_kept, "retained");
	assert.equal(process.env.BASH_ENV, "startup");
});

test("hosts without tool registration retain compatibility", () => {
	assert.equal(installControlledBash({} as ExtensionAPI), false);
});

test("installation only registers an agent Bash tool and retains the built-in schema and prompt", () => {
	const tool = install();
	assert.equal(tool.parameters.properties.command.type, "string");
	assert.equal(tool.parameters.properties.timeout.type, "number");
	assert.ok(tool.promptSnippet);
	assert.ok(tool.outputSchema);
});

function withMockSdk(source: string, assertion: string) {
	const sdkUrl = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
	const launcherUrl = new URL("../extensions/tool-guard/bash-launch.ts", import.meta.url).href;
	execFileSync(process.execPath, ["--input-type=module", "--eval", `
		import assert from "node:assert/strict";
		import { registerHooks } from "node:module";
		registerHooks({ resolve(specifier, context, next) {
			return specifier === "@earendil-works/pi-coding-agent"
				? { url: ${JSON.stringify(sdkUrl)}, shortCircuit: true } : next(specifier, context);
		} });
		const { installControlledBash } = await import(${JSON.stringify(launcherUrl)});
		${assertion}
	`], { encoding: "utf8", timeout: 10_000 });
}

test("an unavailable or incomplete SDK does not claim installation", () => {
	for (const source of ["throw new Error('SDK unavailable');", "export const createBashToolDefinition = () => ({});"]) {
		withMockSdk(source, "assert.equal(installControlledBash({ registerTool() { throw new Error('must not register'); } }), false);");
	}
});

test("an SDK that ignores spawnHook cannot reach the local backend", () => {
	withMockSdk(`
		export const getShellConfig = () => ({ shell: ${JSON.stringify(process.platform === "win32" ? "C:\\Git\\bin\\bash.exe" : "/bin/bash")} });
		export const createLocalBashOperations = () => ({ exec() { throw new Error('UNSAFE BACKEND REACHED'); } });
		export const createBashToolDefinition = (_cwd, options) => ({
			name: 'bash', execute: (_id, params) => options.operations.exec(params.command, '.', { env: {} })
		});
	`, `
		let tool;
		assert.equal(installControlledBash({ registerTool(value) { tool = value; } }), true);
		await assert.rejects(tool.execute('call', { command: 'printf unsafe' }, undefined, undefined, { cwd: '.' }), /did not apply.*spawn hook/);
	`);
});

test("a non-Bash fallback is rejected before authorization or execution", () => {
	withMockSdk(`
		export const getShellConfig = () => ({ shell: '/bin/sh' });
		export const createLocalBashOperations = () => { throw new Error('must not execute'); };
		export const createBashToolDefinition = () => ({ name: 'bash' });
	`, `
		let tool;
		installControlledBash({ registerTool(value) { tool = value; } }, async () => { throw new Error('must not authorize'); });
		await assert.rejects(tool.execute('call', { command: 'printf unsafe' }, undefined, undefined, { cwd: '.' }), /known platform Bash/);
	`);
});

test("controlled Bash suppresses startup files, imported functions, inherited options, and lastpipe", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "guard-bash-launch-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const startup = join(dir, "startup.bash");
	await writeFile(startup, "printf 'UNSAFE STARTUP\\n'\nshopt -s lastpipe\n");
	environment(t, {
		BASH_ENV: startup, ENV: startup, BASHOPTS: "lastpipe", SHELLOPTS: "noexec:nounset",
		"BASH_FUNC_printf%%": "() { builtin printf 'UNSAFE FUNCTION\\n'; }",
		guard_launcher_kept: "retained",
	});
	const result = await install().execute("scrub", {
		command: 'printf "%s\\n" "$guard_launcher_kept" "$PI_SESSION_ID"; shopt -q lastpipe; result=$?; printf "lastpipe=%s\\n" "$result"',
	}, undefined, undefined, context(dir));
	assert.equal(result.isError, undefined, output(result));
	assert.equal(output(result).trim(), "retained\ncontrolled-bash-test\nlastpipe=1");
});

test("pipeline tail assignments cannot alter the parent shell", async () => {
	const result = await install().execute("pipeline", {
		command: "guard_launcher_value=before; printf 'ignored' | guard_launcher_value=after; printf '%s\\n' \"$guard_launcher_value\"",
	}, undefined, undefined, context());
	assert.equal(output(result).trim(), "before");
});

test("authorization is tied to override execution and preserves the exact requested command", async () => {
	const requests: any[] = [];
	const command = "printf '%s\\n' '# literal; command'\n";
	const ctx = context();
	const tool = install(async (request) => { requests.push(request); return null; });
	assert.deepEqual(requests, []);
	const result = await tool.execute("nested-or-direct", { command }, undefined, undefined, ctx);
	assert.equal(output(result).trim(), "# literal; command");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].toolCallId, "nested-or-direct");
	assert.equal(requests[0].command, command);
	assert.equal(requests[0].ctx, ctx);
});

test("authorization denial and callback errors prevent command execution", async () => {
	for (const authorize of [
		async () => "launch denied",
		async () => { throw new Error("launch denied"); },
	]) {
		await assert.rejects(install(authorize).execute("denied", { command: "printf 'must not run'" },
			undefined, undefined, context()), /launch denied/);
	}
});

test("command snapshot cannot be replaced while authorization is pending", async () => {
	const params = { command: "printf original" };
	const tool = install(async () => { params.command = "printf replacement"; return null; });
	const result = await tool.execute("snapshot", params, undefined, undefined, context());
	assert.equal(output(result), "original");
});

test("controlled Bash retains exit status, cwd, cancellation, and timeout behavior", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "guard-bash-launch-cwd-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const tool = install();
	const result = await tool.execute("status", { command: "pwd; exit 7" }, undefined, undefined, context(dir));
	assert.equal(result.isError, true);
	assert.equal(result.structuredContent.exit_code, 7);
	assert.ok(output(result).includes(dir));
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(tool.execute("cancel", { command: "printf 'must not run'" },
		controller.signal, undefined, context()), /aborted/i);
	await assert.rejects(tool.execute("timeout", { command: "sleep 5", timeout: 0.05 },
		undefined, undefined, context()), /timed out/);
});
