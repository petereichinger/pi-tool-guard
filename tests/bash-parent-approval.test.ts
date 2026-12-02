import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { APPROVAL_ENDPOINT, APPROVAL_TOKEN, connectToApprovals, listenForApprovals } from "../extensions/tool-guard/approval-ipc.ts";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { approvalFingerprint } from "../extensions/tool-guard/bash-parent-approval.ts";
import { canonicalizeForPolicy } from "../extensions/tool-guard/path-policy.ts";
import toolGuard from "../extensions/tool-guard/main.ts";
import { bashApprovalWithEditor, bashTui, control, customUI, down, enter } from "./fixtures/rule-tui.ts";

function runtime(cwd: string, mode: "rpc" | "tui") {
	const hooks = new Map<string, Function[]>();
	const entries: unknown[] = [];
	const notices: string[] = [];
	const tools = new Map<string, any>();
	const ctx = { cwd, mode, hasUI: true, isProjectTrusted: () => false, sessionManager: { getEntries: () => [], getSessionId: () => "test", getSessionFile: () => undefined },
		ui: { notify: (message: string) => notices.push(message), setWorkingMessage() {}, setWorkingIndicator() {} },
	} as unknown as ExtensionContext;
	toolGuard({ events: new EventEmitter(), registerCommand() {}, on: (name: string, handler: Function) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
		...(mode === "rpc" ? { registerTool: (tool: any) => tools.set(tool.name, tool), getAllTools: () => [...tools.values()] } : {}),
	} as unknown as ExtensionAPI);
	const lifecycle = async (name: string) => {
		for (const handler of hooks.get(name) ?? []) await handler({ reason: "startup" }, ctx);
	};
	return { ctx, entries, notices, start: () => lifecycle("session_start"), stop: () => lifecycle("session_shutdown"),
		call: (toolName: string, input: object) => hooks.get("tool_call")![0]({ toolName, input }, ctx),
		executeBash: (command: string) => tools.get("bash").execute("worker-bash", { command }, undefined, undefined, ctx) };
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const cwd = await mkdtemp(join(tmpdir(), "guard-parent-approval-"));
	const names = ["PI_CODING_AGENT_DIR", "PI_TOOL_GUARD_YOLO", "PI_TOOL_GUARD_YOLO_STATE", APPROVAL_ENDPOINT, APPROVAL_TOKEN];
	const saved = names.map((key) => [key, process.env[key]] as const);
	for (const key of names) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = cwd;
	const parent = runtime(cwd, "tui");
	const worker = runtime(cwd, "rpc");
	const connections: Awaited<ReturnType<typeof connectToApprovals>>[] = [];
	t.after(async () => {
		for (const connection of connections) connection.close();
		await worker.stop();
		await parent.stop();
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(cwd, { force: true, recursive: true });
	});
	const connect = async () => {
		const connection = await connectToApprovals(process.env[APPROVAL_ENDPOINT], process.env[APPROVAL_TOKEN]);
		connections.push(connection);
		return connection;
	};
	const bash = async (command: string) => {
		const startupEnv = { PATH: "/bin", PI_MODEL: "worker-model" };
		const analysis = await analyzeBash(command, cwd, true, startupEnv);
		return { cwd, trusted: false, worker: "RPC 123", kind: "bash", command, startupEnv, fingerprint: approvalFingerprint(cwd, false, analysis) };
	};
	return { cwd, parent, worker, connect, bash };
}

test("authenticated RPC Bash uses the parent terminal editor and saves rules in the parent session", async (t) => {
	const f = await fixture(t);
	await f.parent.start();
	await assert.rejects(connectToApprovals(process.env[APPROVAL_ENDPOINT], "a".repeat(64)), /authenticate/);
	const worker = await f.connect();
	const editor = customUI((screen) => {
		const { view, select } = control(screen);
		assert.match(view(), /^Worker · PID 123$/m);
		assert.match(view(), /Session rules are saved in the parent\./);
		select("[Exact] a,b");
		select("Match as unordered list");
		select("Save & allow · Session");
	});
	Object.assign(f.parent.ctx.ui, bashApprovalWithEditor(editor, (screen) => {
		const { view, press } = control(screen);
		assert.match(view(), /^Worker · PID 123$/m);
		assert.doesNotMatch(view(), /Session rules are saved|guard-parent-approval-/);
		press(down, enter);
	}));
	const payload = await f.bash("tool --fields a,b");
	assert.deepEqual(await worker.request(payload), { decision: "allow" });
	f.parent.ctx.ui.custom = async () => assert.fail("Parent session rule should have matched");
	assert.deepEqual(await worker.request(await f.bash("tool --fields b")), { decision: "allow" });
	assert.match(JSON.stringify(f.parent.entries), /unordered-list/);
	assert.equal((await worker.request({ ...payload, fingerprint: "a".repeat(64) })).decision, "error");
	assert.equal((await worker.request({ ...payload, cwd: join(f.cwd, "other") })).decision, "error");
});

test("RPC startup and later requests fail closed without a parent; write and edit use the parent", async (t) => {
	const f = await fixture(t);
	await f.worker.start();
	assert.match(f.worker.notices.at(-1)!, /PI_TOOL_GUARD_APPROVAL_ENDPOINT/);
	assert.match((await f.worker.call("write", { path: "test" }))?.reason, /parent approval/);
	if (process.platform !== "win32") await assert.rejects(f.worker.executeBash("pwd"), /parent approval/);
	assert.equal(await f.worker.call("read", { path: "test" }), undefined);

	await f.parent.start();
	await f.worker.start();
	assert.equal(await f.worker.call("edit", { path: "test" }), undefined);
	const outside = join(f.cwd, "..", "unapproved.txt");
	f.parent.ctx.ui.select = async (title) => {
		assert.match(title, /^Worker · PID \d+\n/);
		assert.doesNotMatch(title, /Session rules are saved/);
		assert.ok(title.includes(await canonicalizeForPolicy(outside)));
		return "Deny";
	};
	assert.match((await f.worker.call("write", { path: outside }))?.reason, /Blocked by user/);
	await f.parent.stop();
	assert.match((await f.worker.call("edit", { path: "test" }))?.reason, /connection closed/);
	assert.equal(process.env[APPROVAL_ENDPOINT], undefined);
	assert.equal(process.env[APPROVAL_TOKEN], undefined);
});

test("the controlled RPC Bash launcher executes only on a parent allow", { skip: process.platform === "win32" }, async (t) => {
	const f = await fixture(t);
	await f.parent.start();
	await f.worker.start();
	Object.assign(f.parent.ctx.ui, bashTui(["Deny"], () => assert.fail("No rule editor expected")));
	await assert.rejects(f.worker.executeBash("printf '%s' rpc-marker; printf '%s' rpc-tail >&2"), /Blocked by user/);
	Object.assign(f.parent.ctx.ui, bashTui(["Allow once"], () => assert.fail("No rule editor expected")));
	const result = await f.worker.executeBash("printf '%s' rpc-marker; printf '%s' rpc-tail >&2");
	assert.match(JSON.stringify(result), /rpc-marker/);
});

test("a disconnected RPC worker dismisses its dialog and releases the parent queue", async (t) => {
	const f = await fixture(t);
	await f.parent.start();
	const first = await f.connect();
	const second = await f.connect();
	const opened = Promise.withResolvers<void>();
	let prompts = 0;
	f.parent.ctx.ui.custom = (async (factory: Function) => {
		const closed = Promise.withResolvers<unknown>();
		const keys = { matches: (data: string, action: string) => data === enter && action === "tui.select.confirm" || data === down && action === "tui.select.down" };
		const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_: string, text: string) => text }, keys, closed.resolve);
		if (++prompts === 1) opened.resolve();
		else for (const key of [down, down, enter]) screen.handleInput(key);
		return closed.promise;
	}) as ExtensionContext["ui"]["custom"];
	const firstReply = first.request(await f.bash("custom-tool first"));
	await opened.promise;
	const secondReply = second.request(await f.bash("custom-tool second"));
	assert.equal(prompts, 1);
	first.close();
	assert.equal((await firstReply).decision, "error");
	assert.deepEqual(await secondReply, { decision: "allow" });
	assert.equal(prompts, 2);
});

test("an explicit request cancel does not close the RPC connection", async (t) => {
	const controller = new AbortController();
	const opened = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<void>();
	const server = await listenForApprovals(async (value, signal) => {
		if (value === "first") {
			signal.addEventListener("abort", () => stopped.resolve(), { once: true });
			opened.resolve();
			await stopped.promise;
		}
		return { decision: "allow" };
	});
	t.after(() => server.close());
	const client = await connectToApprovals(server.endpoint, server.token);
	const first = client.request("first", controller.signal);
	await opened.promise;
	controller.abort();
	assert.equal((await first).decision, "error");
	assert.deepEqual(await client.request("second"), { decision: "allow" });
	await stopped.promise;
});
