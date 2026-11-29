import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import toolGuard from "../extensions/tool-guard/main.ts";
import { BASH_HISTORY_ENTRY_TYPE } from "../extensions/tool-guard/bash-decision-history.ts";

function start(t: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "pi-guard-history-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	let manager = SessionManager.create(root, root);
	const hooks = new Map<string, Function>();
	const events = new EventEmitter();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const choices: string[] = [];
	const previews: string[] = [];
	const ctx = {
		cwd: root, mode: "rpc", hasUI: true, isProjectTrusted: () => false,
		get sessionManager() { return manager; },
		ui: {
			select: async () => choices.shift(), notify() {},
			confirm: async (_title: string, preview: string) => { previews.push(preview); return true; },
		},
	};
	toolGuard({
		events, on: (name: string, hook: Function) => hooks.set(name, hook),
		registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
		appendEntry: (kind: string, data: unknown) => manager.appendCustomEntry(kind, data),
	} as unknown as ExtensionAPI);
	return {
		choices, previews, ctx, events,
		get manager() { return manager; },
		reopen() { manager = SessionManager.open(manager.getSessionFile()!); },
		async call(id: string, command: string, name = "bash") {
			manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: { command } }],
				api: "openai-completions", provider: "openai", model: "test", stopReason: "toolUse", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			});
			return hooks.get("tool_call")!({ toolName: name, toolCallId: id, input: { command } }, ctx);
		},
		async exportReport(args = "") {
			const before = new Set(readdirSync(root));
			const leaf = manager.getLeafId();
			await commands.get("guard")!.handler(`export ${args}`, ctx as unknown as ExtensionCommandContext);
			assert.equal(manager.getLeafId(), leaf, "export must not enter the transcript");
			const files = readdirSync(root).filter((name) => !before.has(name) && name.endsWith(".json"));
			assert.equal(files.length, 1);
			return JSON.parse(readFileSync(join(root, files[0]!), "utf8"));
		},
	};
}

test("reopened session distinguishes pipeline System matches from one-time approval and exports only redacted syntax", async (t) => {
	const r = start(t);
	r.choices.push("Allow once");
	assert.equal(await r.call("pipe", "pwd | npm run PRIVATE_SCRIPT | sed 'PRIVATE_EXPRESSION'"), undefined);
	r.reopen();
	const exported = await r.exportReport("--id pipe");
	assert.equal(exported.records[0].outcome, "allowed");
	assert.deepEqual(exported.records[0].items, [
		{ index: 0, decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "pwd.print" } },
		{ index: 1, decision: "approved-once" }, { index: 2, decision: "approved-once" },
	]);
	assert.deepEqual(exported.records[0].actions, [{ type: "allow-once", indexes: [1, 2] }]);
	const audit = r.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === BASH_HISTORY_ENTRY_TYPE);
	assert.equal(audit.length, 1);
	assert.doesNotMatch(JSON.stringify(audit), /PRIVATE_/);
	assert.deepEqual(JSON.parse(r.previews[0]!), exported);
	assert.match(JSON.stringify(exported.records[0].review), /"executable":"npm"/);
	assert.doesNotMatch(JSON.stringify(exported), /PRIVATE_/);
});

test("a saved session rule remains distinct from the user blocking the rest of the pipeline", async (t) => {
	const r = start(t);
	r.choices.push("Allow for this session", "Deny");
	assert.equal((await r.call("blocked", "pwd | custom-alpha PRIVATE_FIRST | custom-beta PRIVATE_SECOND"))?.block, true);
	const { records } = await r.exportReport();
	assert.equal(records[0].outcome, "denied-user");
	assert.deepEqual(records[0].actions, [
		{ type: "save-rule", scope: "session", indexes: [1] }, { type: "deny", indexes: [2] },
	]);
	assert.deepEqual(records[0].items.slice(1), [
		{ index: 1, decision: "allowed-rule", rule: { scope: "session", kind: "regex" } }, { index: 2, decision: "pending" },
	]);
	assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});

test("PowerShell calls are outside Tool Guard's policy and history", async (t) => {
	const r = start(t);
	r.ctx.hasUI = false;
	assert.equal(await r.call("ps", "Get-Item PRIVATE_ARGUMENT", "powershell"), undefined);
	assert.ok(!r.manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === BASH_HISTORY_ENTRY_TYPE));
	let responded = false;
	r.events.emit("tool-guard:authorize-shell:v1", {
		ctx: r.ctx, shell: "powershell", command: "Get-Item PRIVATE_ARGUMENT", respond: () => { responded = true; },
	});
	assert.equal(responded, false);
});

test("delegated Bash calls have generated request IDs and no transcript summary", async (t) => {
	const r = start(t);
	r.ctx.hasUI = false;
	const result = await new Promise<string | null>((resolve) => r.events.emit("tool-guard:authorize-shell:v1", {
		ctx: r.ctx, shell: "bash", command: "custom-tool PRIVATE_ARGUMENT", respond: resolve,
	}));
	assert.match(result!, /no UI/);
	r.ctx.hasUI = true;
	const exported = await r.exportReport("--all");
	const [{ source, outcome }] = exported.records;
	assert.equal(outcome, "blocked-no-ui");
	assert.match(source.requestId, /^[a-f0-9-]{36}$/);
	assert.equal(exported.records[0].availability, "metadata_only");
	assert.doesNotMatch(JSON.stringify(exported), /PRIVATE_/);
});
