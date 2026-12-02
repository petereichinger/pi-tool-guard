import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { approvalFingerprint, forwardBashApproval, PARENT_BASH_APPROVAL, type ParentBashDecision } from "../extensions/tool-guard/bash-parent-approval.ts";
import { invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import toolGuard from "../extensions/tool-guard/main.ts";
import { bashTui, control, down, enter } from "./fixtures/rule-tui.ts";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
	const cwd = await mkdtemp(join(tmpdir(), "guard-parent-approval-"));
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(async () => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		await rm(cwd, { force: true, recursive: true });
	});
	const events = new EventEmitter();
	const entries: unknown[] = [];
	const hooks = new Map<string, Function>();
	toolGuard({ events, registerCommand() {}, on: (name: string, handler: Function) => hooks.set(name, handler),
		appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
	} as unknown as ExtensionAPI);
	const ctx = { cwd, mode: "tui", hasUI: true, isProjectTrusted: () => false, sessionManager: { getEntries: () => [] },
		ui: { notify() {} } } as unknown as ExtensionContext;
	const env = { PI_TOOL_GUARD_PARENT_BASH_V1: "1", PATH: "/bin", PI_SESSION_ID: "worker-session", PI_MODEL: "worker-model" };
	const shellEnvironment = { PATH: env.PATH, PI_SESSION_ID: env.PI_SESSION_ID, PI_SESSION_FILE: null, PI_PROVIDER: null, PI_MODEL: env.PI_MODEL, PI_REASONING_LEVEL: null };
	const send = (command: string, environment: string, overrides = {}) => new Promise<ParentBashDecision>((respond) => {
		events.emit(PARENT_BASH_APPROVAL, { ctx, command, environment, cwd, worker: "w1", signal: new AbortController().signal,
			startupEnv: { PI_TOOL_GUARD_PARENT_BASH_V1: "1", PATH: "/original" }, shellEnvironment, respond, ...overrides });
	});
	const fingerprint = async (command: string) => approvalFingerprint(ctx, env, await analyzeBash(command, cwd, true, env));
	return { cwd, ctx, env, entries, hooks, send, fingerprint };
}

test("worker Bash uses the parent terminal editor and saves rules in the parent session", async (t) => {
	const f = await fixture(t);
	const command = "tool --fields a,b";
	Object.assign(f.ctx.ui, bashTui(["Save allow rule…"], (screen) => {
		const { view, select } = control(screen);
		assert.match(view(), /Worker w1 · /);
		select("[Exact] a,b");
		select("Match as unordered list");
		select("Save & allow · Session");
	}));
	assert.equal(await f.send(command, await f.fingerprint(command)), "allow");
	f.ctx.ui.custom = async () => assert.fail("Parent session rule should have matched");
	assert.equal(await f.send("tool --fields b", await f.fingerprint("tool --fields b")), "allow");
	assert.match(JSON.stringify(f.entries), /unordered-list/);
	assert.equal(await f.send(command, "a".repeat(64)), "unavailable");
	assert.equal(await f.send(command, await f.fingerprint(command), { cwd: join(f.cwd, "other") }), "unavailable");
});

test("a cancelled worker dialog releases the parent's approval queue", async (t) => {
	const f = await fixture(t);
	const aborter = new AbortController();
	const first = "custom-tool first";
	const second = "custom-tool second";
	const opened = Promise.withResolvers<void>();
	let prompts = 0;
	f.ctx.ui.custom = (async (factory: Function) => {
		const closed = Promise.withResolvers<unknown>();
		const keys = { matches: (data: string, action: string) => data === enter && action === "tui.select.confirm" || data === down && action === "tui.select.down" };
		const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_: string, text: string) => text }, keys, closed.resolve);
		if (++prompts === 1) opened.resolve();
		else { for (const key of [down, down, enter]) screen.handleInput(key); }
		return closed.promise;
	}) as ExtensionContext["ui"]["custom"];
	const firstReply = f.send(first, await f.fingerprint(first), { signal: aborter.signal });
	await opened.promise;
	const secondReply = f.send(second, await f.fingerprint(second));
	assert.equal(prompts, 1);
	aborter.abort();
	assert.equal(await firstReply, "deny");
	assert.equal(await secondReply, "allow");
	assert.equal(prompts, 2);
});

test("worker rechecks newly saved denies before using a parent approval", async (t) => {
	const f = await fixture(t);
	const config = await loadConfigs(f.ctx);
	const command = "custom-tool item";
	const ctx = { ...f.ctx, mode: "rpc", ui: { select: async (title: string, options: string[]) => {
		assert.ok(title.startsWith(`${PARENT_BASH_APPROVAL}\n`));
		assert.deepEqual(options, ["allow", "deny", "unavailable"]);
		const parsed = JSON.parse(title.slice(PARENT_BASH_APPROVAL.length + 1));
		assert.equal(parsed.command, command);
		assert.equal(parsed.environment, await f.fingerprint(command));
		await mkdir(join(f.cwd, "extensions"));
		await writeFile(join(f.cwd, "extensions", "tool-guard.json"), JSON.stringify({ bash: { deny: [{ bashInvocation: { executable: "custom-tool", argv: ["item"] } }] } }));
		invalidateConfigCache();
		return "allow";
	} } } as unknown as ExtensionContext;
	const result = await confirmShell(ctx, command, [], [], config, undefined, undefined, () => loadConfigs(ctx), undefined,
		[], undefined, undefined, { allows: () => true, save: async () => assert.fail() }, {
			startupEnv: f.env, requestParent: (digest) => forwardBashApproval(ctx, command, digest, f.env),
		});
	assert.match(result?.reason ?? "", /denied by global/);
});
