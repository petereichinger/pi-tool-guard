import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { bashTui, control, ctrlEnter } from "./fixtures/rule-tui.ts";
import toolGuard from "../extensions/tool-guard/main.ts";
import { BASH_HISTORY_ENTRY_TYPE, captureBashDecision } from "../extensions/tool-guard/bash-decision-history.ts";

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
	const notices: string[] = [];
	const ctx = {
		cwd: root, mode: "print", hasUI: true, isProjectTrusted: () => false,
		get sessionManager() { return manager; },
		ui: {
			select: async () => choices.shift(), notify: (message: string) => notices.push(message),
		},
	};
	toolGuard({
		events, on: (name: string, hook: Function) => hooks.set(name, hook),
		registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
		appendEntry: (kind: string, data: unknown) => manager.appendCustomEntry(kind, data),
	} as unknown as ExtensionAPI);
	return {
		choices, notices, ctx, events,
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

test("automatic Bash approval shows one summary and exports per-command rules", async (t) => {
	const r = start(t);
	const command = "cat PRIVATE_INPUT | wc -l";
	assert.equal(await r.call("automatic", command), undefined);
	assert.deepEqual(r.notices, ["Bash call allowed."]);

	const { records } = await r.exportReport("--all");
	assert.equal(records[0].outcome, "allowed");
	assert.equal(records[0].command, command);
	assert.deepEqual(records[0].items, [
		{ index: 0, command: "cat PRIVATE_INPUT", decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "cat.read" } },
		{ index: 1, command: "wc -l", decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "wc.count" } },
	]);
});

test("reopened session exports the exact pipeline and maps a one-time approval to its stages", async (t) => {
	const r = start(t);
	const command = "pwd | npm run PRIVATE_SCRIPT | MODE=private sed 'PRIVATE_EXPRESSION'";
	r.choices.push("Allow once");
	assert.equal(await r.call("pipe", command), undefined);
	r.reopen();
	const exported = await r.exportReport("--id pipe");
	assert.equal(exported.records[0].outcome, "allowed");
	assert.deepEqual(exported.records[0].items, [
		{ index: 0, command: "pwd", decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "pwd.print" } },
		{ index: 1, command: "npm run PRIVATE_SCRIPT", decision: "approved-once", approvalReason: "no matching Bash allow rule" },
		{ index: 2, command: "MODE=private sed 'PRIVATE_EXPRESSION'", decision: "approved-once", approvalReason: "inline shell environment assignment" },
	]);
	assert.deepEqual(exported.records[0].actions, [{ type: "allow-once", indexes: [1, 2] }]);
	const audit = r.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === BASH_HISTORY_ENTRY_TYPE);
	assert.equal(audit.length, 1);
	assert.match(JSON.stringify(audit), /PRIVATE_SCRIPT/);
	assert.match(r.notices.at(-1)!, /Reports are not redacted/);
	assert.doesNotMatch(r.notices.at(-1)!, /PRIVATE_SCRIPT|PRIVATE_EXPRESSION/);
	assert.equal(exported.records[0].command, command);
});

test("a saved session rule remains distinct from the user blocking the rest of the pipeline", async (t) => {
	const r = start(t);
	r.ctx.mode = "tui";
	Object.assign(r.ctx.ui, bashTui(r.choices, (screen) => control(screen).press(ctrlEnter)));
	r.choices.push("Save allow rule…", "Deny");
	assert.equal((await r.call("blocked", "pwd | custom-alpha PRIVATE_FIRST | custom-beta PRIVATE_SECOND"))?.block, true);
	const { records } = await r.exportReport();
	assert.equal(records[0].outcome, "denied-user");
	assert.deepEqual(records[0].actions, [
		{ type: "save-rule", scope: "session", indexes: [1] }, { type: "deny", indexes: [2] },
	]);
	assert.deepEqual(records[0].items.slice(1), [
		{ index: 1, command: "custom-alpha PRIVATE_FIRST", decision: "allowed-rule", rule: { scope: "session", kind: "invocation" }, approvalReason: "no matching Bash allow rule" },
		{ index: 2, command: "custom-beta PRIVATE_SECOND", decision: "pending", approvalReason: "no matching Bash allow rule" },
	]);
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

test("delegated Bash calls retain the full command without a transcript entry", async (t) => {
	const r = start(t);
	r.ctx.hasUI = false;
	const result = await new Promise<string | null>((resolve) => r.events.emit("tool-guard:authorize-shell:v1", {
		ctx: r.ctx, shell: "bash", command: "custom-tool PRIVATE_ARGUMENT", respond: resolve,
	}));
	assert.match(result!, /no UI/);
	assert.match(result!, /Approval required: no matching Bash allow rule/);
	r.ctx.hasUI = true;
	const exported = await r.exportReport("--all");
	const [{ source, outcome }] = exported.records;
	assert.equal(outcome, "blocked-no-ui");
	assert.match(source.requestId, /^[a-f0-9-]{36}$/);
	assert.equal(exported.records[0].availability, "command");
	assert.equal(exported.records[0].command, "custom-tool PRIVATE_ARGUMENT");
	assert.equal(exported.records[0].items[0].approvalReason, "no matching Bash allow rule");
});

test("capture keeps all items, actions, and action indexes", () => {
	const indexes = Array.from({ length: 129 }, (_, i) => i);
	const commands = indexes.map((index) => ({ index, command: "git status", originalCommand: "git -C . status",
		name: "git", reason: "test", allowedOnce: false }));
	const history = captureBashDecision({ toolCallId: "large" }, commands.map((item) => item.originalCommand).join("; "));
	history.evaluate({ commands, pendingDangerous: commands });
	for (let i = 0; i < 64; i++) history.act("save-rule", [i], "session");
	history.act("allow-once", indexes);
	assert.equal(history.record.items.length, 129);
	assert.deepEqual(history.record.items.at(-1), { index: 128, command: "git -C . status", decision: "approved-once", approvalReason: "test" });
	assert.equal(history.record.actions.length, 65);
	assert.deepEqual(history.record.actions.at(-1)?.indexes, indexes);
	assert.equal(history.record.truncated, undefined);
});
