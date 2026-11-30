import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBashHistoryExport, exportBashHistory } from "../extensions/tool-guard/bash-history-export.ts";

import { literalControls } from "../extensions/tool-guard/rule-editor-tui.ts";

const ENTRY_TYPE = "tool-guard:bash-decision";
function decision(id: string, manual = false, extra = {}) {
	return {
		type: "custom", customType: ENTRY_TYPE,
		data: {
			version: 1, source: { toolCallId: id }, outcome: "allowed",
			items: [{ index: 0, decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "read" } }],
			actions: manual ? [{ type: "allow-once", indexes: [0] }] : [], ...extra,
		},
	};
}
function transcript(id: string, command = "echo PRIVATE_RAW_COMMAND", name = "bash") {
	return { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name, id, arguments: { command } }] } };
}
function runtime(branch: unknown[] = [], hasUI = true) {
	const uiCalls: string[] = [];
	const notifications: { message: string; level: string }[] = [];
	const ctx = {
		mode: "rpc", hasUI, cwd: "",
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => { throw new Error("Must not read other branches"); },
		},
		ui: {
			confirm: async () => { uiCalls.push("confirm"); assert.fail("Export must not request confirmation"); },
			custom: async () => { uiCalls.push("custom"); assert.fail("Export must not open custom UI"); },
			notify: (message: string, level: string) => { notifications.push({ message, level }); },
		},
	};
	return { ctx: ctx as any, uiCalls, notifications };
}
function captured(id: string, command: string, extra = {}) {
	return decision(id, true, {
		version: 2, command,
		items: [{ index: 0, command, decision: "approved-once" }], ...extra,
	});
}
async function temporary(t: any, ctx: any) {
	const cwd = await mkdtemp(join(tmpdir(), "bash-history-export-"));
	ctx.cwd = cwd;
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}
async function report(ctx: any) {
	const files = await readdir(ctx.cwd);
	assert.equal(files.length, 1);
	return readFile(join(ctx.cwd, files[0]!), "utf8");
}

test("synchronous default export includes all manual current-branch records newest-first", () => {
	const { ctx, uiCalls } = runtime([transcript("one"), decision("one"), decision("two", true), decision("three", true)]);
	const result = buildBashHistoryExport(ctx, {});
	assert.equal(typeof result, "string");
	const parsed = JSON.parse(result);
	assert.deepEqual(Object.keys(parsed).sort(), ["limit", "nextOffset", "notice", "offset", "records"]);
	assert.deepEqual(parsed.records.map((r: any) => r.source.toolCallId), ["three", "two"]);
	assert.equal(parsed.offset, 0);
	assert.equal(parsed.limit, null);
	assert.equal(parsed.nextOffset, null);
	assert.match(parsed.notice, /Authorization decisions only/);
	assert.match(parsed.notice, /secret/i);
	assert.deepEqual(uiCalls, []);
	assert.equal(JSON.parse(buildBashHistoryExport(ctx, { all: true })).records.length, 3);
});

test("explicit ID includes automatic records and matches exactly, never parent IDs", () => {
	const { ctx } = runtime([
		decision("call"), decision("call-extra"),
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "call" } }),
		decision("unused", false, { source: { requestId: "request" } }),
	]);
	assert.equal(JSON.parse(buildBashHistoryExport(ctx, { id: "call" })).records.length, 1);
	assert.deepEqual(JSON.parse(buildBashHistoryExport(ctx, { id: "request" })).records[0].source, { requestId: "request" });
	assert.equal(JSON.parse(buildBashHistoryExport(ctx, { id: "missing" })).records.length, 0);
});

test("malformed records are skipped and unknown properties cannot escape", () => {
	const entry = decision("safe", true, { command: "SECRET", extra: "SECRET" });
	Object.assign(entry.data.source, { secret: "SECRET" });
	Object.assign(entry.data.items[0], { command: "SECRET" });
	Object.assign(entry.data.items[0].rule, { regex: "SECRET" });
	Object.assign(entry.data.actions[0], { command: "SECRET" });
	const { ctx } = runtime([
		{ ...decision("wrong-type"), customType: "other" },
		decision("future", false, { version: 3 }),
		decision("missing-command", false, { version: 2 }),
		captured("bad-command", "echo ok", { command: 123 }),
		captured("missing-item-command", "echo ok", { items: [{ index: 0, decision: "pending" }] }),
		captured("bad-item-command", "echo ok", { items: [{ index: 0, command: 123, decision: "pending" }] }),
		decision("bad", false, { items: [null] }),
		decision("bad", false, { source: { toolCallId: "x", requestId: "y" } }),
		decision("bad", false, { actions: [{ type: "allow-once", indexes: [-1] }] }),
		decision("bad", false, { actions: null }),
		{ type: "custom", customType: ENTRY_TYPE, data: null }, entry,
	]);
	const result = buildBashHistoryExport(ctx, { all: true });
	assert.equal(JSON.parse(result).records.length, 1);
	assert.ok(!result.includes("SECRET"));
});

test("history preserves legacy regex and new invocation rule kinds", () => {
	const items = ["regex", "invocation"].map((kind, index) => ({
		index, command: "fixture check", decision: "allowed-rule", rule: { scope: "session", kind },
	}));
	const { ctx } = runtime([
		decision("legacy", true, { items: items.map(({ command, ...item }) => item) }),
		captured("structured", "fixture check", { items }),
	]);
	const { records } = JSON.parse(buildBashHistoryExport(ctx, {}));
	assert.equal(records.length, 2);
	for (const record of records) assert.deepEqual(record.items.map(({ rule }: any) => rule.kind), ["regex", "invocation"]);
});

test("limits are uncapped and only explicit pagination slices filtered records", () => {
	const { ctx } = runtime(Array.from({ length: 25 }, (_, i) => decision(String(i), i % 2 === 0)));
	const full = JSON.parse(buildBashHistoryExport(ctx, {}));
	assert.equal(full.records.length, 13);
	assert.equal(full.limit, null);
	assert.equal(full.nextOffset, null);
	const uncapped = JSON.parse(buildBashHistoryExport(ctx, { limit: 9999 }));
	assert.equal(uncapped.records.length, 13);
	assert.equal(uncapped.limit, 9999);
	assert.equal(uncapped.nextOffset, null);
	const page = JSON.parse(buildBashHistoryExport(ctx, { offset: 1, limit: 10 }));
	assert.deepEqual(page.records.map((r: any) => r.source.toolCallId), ["22", "20", "18", "16", "14", "12", "10", "8", "6", "4"]);
	assert.equal(page.offset, 1);
	assert.equal(page.limit, 10);
	assert.equal(page.nextOffset, 11);
	const last = JSON.parse(buildBashHistoryExport(ctx, { offset: page.nextOffset }));
	assert.deepEqual(last.records.map((r: any) => r.source.toolCallId), ["2", "0"]);
	assert.equal(last.limit, null);
	assert.equal(last.nextOffset, null);
	const empty = JSON.parse(buildBashHistoryExport(ctx, { offset: 100, limit: 20 }));
	assert.deepEqual(empty.records, []);
	assert.equal(empty.nextOffset, null);
});

test("v1 joins only exact top-level assistant Bash transcript calls", () => {
	const { ctx } = runtime([
		transcript("nested"), transcript("request"), transcript("other", "PRIVATE_OTHER", "powershell"),
		{ type: "message", message: { role: "user", content: (transcript("user") as any).message.content } },
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "parent" } }),
		decision("request", true, { source: { requestId: "request" } }),
		decision("other"), decision("user"), decision("off-branch"),
	]);
	const result = JSON.parse(buildBashHistoryExport(ctx, { all: true }));
	assert.ok(result.records.every((r: any) => r.availability === "metadata_only" && r.command === undefined && r.review === undefined));
});

test("v1 exports exact transcript commands and preserves the old truncated flag", () => {
	const command = "printf '%s' 'token=SECRET'";
	const { ctx } = runtime([
		transcript("exact", command), transcript("exact-extra", "WRONG"),
		decision("exact", true, { command: "UNTRUSTED_V1_COMMAND", truncated: true }),
	]);
	const [record] = JSON.parse(buildBashHistoryExport(ctx, {})).records;
	assert.equal(record.command, command);
	assert.equal(record.availability, "command");
	assert.equal(record.truncated, true);
	assert.equal(record.review, undefined);
	assert.equal(record.items[0].command, undefined);
});

test("ambiguous transcript IDs stay metadata-only even when commands are identical", () => {
	const { ctx } = runtime([
		transcript("duplicate"), transcript("duplicate", "DIFFERENT"),
		transcript("identical"), transcript("identical"),
		decision("duplicate"), decision("identical"),
	]);
	const result = JSON.parse(buildBashHistoryExport(ctx, { all: true }));
	assert.ok(result.records.every((r: any) => r.availability === "metadata_only" && r.command === undefined));
});

test("v2 exports captured nested and delegated commands with per-item command mapping", () => {
	const command = "printf nested | grep nested";
	const items = [
		{ index: 0, command: "printf nested", decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "read", extra: "STRIP_ME" } },
		{ index: 1, command: "grep nested", decision: "approved-once", extra: "STRIP_ME" },
	];
	const { ctx } = runtime([
		transcript("nested", "WRONG_TRANSCRIPT"),
		captured("nested", command, { source: { toolCallId: "nested", parentToolCallId: "parent" }, items, extra: "STRIP_ME" }),
		captured("delegated", "echo delegated", { source: { requestId: "delegated" } }),
	]);
	const result = buildBashHistoryExport(ctx, {});
	const [delegated, nested] = JSON.parse(result).records;
	assert.equal(delegated.command, "echo delegated");
	assert.deepEqual(delegated.source, { requestId: "delegated" });
	assert.equal(nested.command, command);
	assert.deepEqual(nested.source, { toolCallId: "nested", parentToolCallId: "parent" });
	assert.deepEqual(nested.items, [
		{ index: 0, command: "printf nested", decision: "allowed-rule", rule: { scope: "system", kind: "declarative", id: "read" } },
		{ index: 1, command: "grep nested", decision: "approved-once" },
	]);
	assert.ok([delegated, nested].every((r) => r.version === 2 && r.availability === "command" && r.review === undefined));
	assert.ok(!result.includes("STRIP_ME"));
	assert.ok(!result.includes("WRONG_TRANSCRIPT"));
});

test("terminal control and direction characters are escaped without changing decoded commands", () => {
	const command = "printf '%s' '\u001b\u009b\u202e'";
	const { ctx } = runtime([captured("control", command)]);
	const result = buildBashHistoryExport(ctx, {});
	assert.doesNotMatch(result, /[\u001b\u009b\u202e]/);
	assert.equal(JSON.parse(result).records[0].command, command);
});

test("large commands export in full without byte caps, implicit pages or review fields", () => {
	for (const command of ["x".repeat(100_000), "界".repeat(40_000)]) {
		const { ctx } = runtime([
			transcript("legacy", command), decision("legacy", true),
			...Array.from({ length: 20 }, (_, i) => captured(String(i), `${command}${i}`)),
		]);
		const result = buildBashHistoryExport(ctx, {});
		assert.ok(Buffer.byteLength(result) > 32_768);
		const page = JSON.parse(result);
		assert.equal(page.records.length, 21);
		assert.equal(page.limit, null);
		assert.equal(page.nextOffset, null);
		assert.deepEqual(page.records.map((r: any) => r.command), [
			...Array.from({ length: 20 }, (_, i) => `${command}${19 - i}`), command,
		]);
		assert.ok(page.records.every((r: any) => r.availability === "command" && r.truncated === undefined &&
			r.review === undefined && r.reviewOmitted === undefined && r.omittedItems === undefined && r.omittedActions === undefined));
	}
});

test("large decision metadata saves directly without omissions", async (t) => {
	const { ctx, uiCalls } = runtime([decision("older", true), decision("large", true, {
		actions: Array.from({ length: 64 }, () => ({ type: "allow-once", indexes: Array.from({ length: 128 }, (_, i) => i) })),
	})]);
	await temporary(t, ctx);
	const expected = buildBashHistoryExport(ctx, {});
	await exportBashHistory(ctx, "");
	const saved = await report(ctx);
	assert.equal(saved, expected);
	assert.deepEqual(uiCalls, []);
	assert.ok(Buffer.byteLength(saved) > 32_768);
	const [large, older] = JSON.parse(saved).records;
	assert.equal(large.source.toolCallId, "large");
	assert.equal(large.outcome, "allowed");
	assert.equal(large.truncated, undefined);
	assert.equal(large.omittedActions, undefined);
	assert.equal(large.actions.length, 64);
	assert.ok(large.actions.every((action: any) => action.indexes.length === 128));
	assert.equal(JSON.parse(saved).nextOffset, null);
	assert.equal(older.source.toolCallId, "older");
});

for (const mode of ["rpc", "tui"]) {
	test(`${mode} command saves exact full JSON directly to unique owner-only paths`, async (t) => {
		const command = "PRIVATE_RAW_COMMAND".repeat(5000);
		const { ctx, uiCalls, notifications } = runtime([captured("one", command)]);
		ctx.mode = mode;
		await temporary(t, ctx);
		const expected = buildBashHistoryExport(ctx, {});
		const paths = new Set<string>();
		for (let i = 0; i < 2; i++) {
			assert.equal(await exportBashHistory(ctx, ""), undefined);
			const files = await readdir(ctx.cwd);
			assert.equal(files.length, i + 1);
			const newFiles = files.map((file) => join(ctx.cwd, file)).filter((path) => !paths.has(path));
			assert.equal(newFiles.length, 1);
			const path = newFiles[0]!;
			paths.add(path);
			assert.equal(await readFile(path, "utf8"), expected);
			if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
			assert.deepEqual(notifications[i], {
				message: `Bash history export saved: ${literalControls(path)}\nReports are not redacted. Review before sharing.`,
				level: "info",
			});
		}
		assert.equal(notifications.length, 2);
		assert.deepEqual(uiCalls, []);
	});
}

test("success notification escapes control characters in the saved path", { skip: process.platform === "win32" }, async (t) => {
	const { ctx, uiCalls, notifications } = runtime([captured("one", "PRIVATE_RAW_COMMAND")]);
	const root = await temporary(t, ctx);
	ctx.cwd = join(root, "path\n\u001b\u009b\u202e");
	await mkdir(ctx.cwd);
	await exportBashHistory(ctx, "");
	const path = join(ctx.cwd, (await readdir(ctx.cwd))[0]!);
	assert.equal(await report(ctx), buildBashHistoryExport(ctx, {}));
	assert.deepEqual(notifications, [{
		message: `Bash history export saved: ${literalControls(path)}\nReports are not redacted. Review before sharing.`,
		level: "info",
	}]);
	assert.doesNotMatch(notifications[0]!.message, /[\u001b\u009b\u202e]/);
	assert.deepEqual(uiCalls, []);
});

test("command parses --all, --id, --limit and --offset", async (t) => {
	const { ctx, uiCalls } = runtime([decision("one"), decision("two", true), decision("three")]);
	await temporary(t, ctx);
	for (const [args, input] of [
		["--all --limit 1 --offset 1", { all: true, limit: 1, offset: 1 }],
		["--id one", { id: "one" }],
		["--all --limit 999", { all: true, limit: 999 }],
	] as const) {
		const before = new Set(await readdir(ctx.cwd));
		await exportBashHistory(ctx, args);
		const added = (await readdir(ctx.cwd)).filter((file) => !before.has(file));
		assert.equal(added.length, 1);
		assert.equal(await readFile(join(ctx.cwd, added[0]!), "utf8"), buildBashHistoryExport(ctx, input));
	}
	assert.deepEqual(uiCalls, []);
});

test("invalid arguments never read history, open UI or write", async (t) => {
	const { ctx, uiCalls, notifications } = runtime([decision("one", true)]);
	ctx.sessionManager.getBranch = () => assert.fail("Invalid arguments must not read history");
	await temporary(t, ctx);
	for (const args of ["--unknown", "--id", "--limit", "--offset -1", "--limit 0", "--limit 1.5", "--limit Infinity", "--offset 9007199254740992", "--all --all", "--id one --id two", "extra"]) {
		await exportBashHistory(ctx, args);
	}
	assert.deepEqual(uiCalls, []);
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.equal(notifications.length, 11);
	assert.ok(notifications.every((n) => n.message === "Usage: /guard export [--all] [--id ID] [--limit N] [--offset N]" && n.level === "warning"));
});

test("missing UI never reads history, writes or exposes a report", async (t) => {
	const { ctx, uiCalls, notifications } = runtime([transcript("one"), decision("one", true)], false);
	await temporary(t, ctx);
	ctx.sessionManager.getBranch = () => assert.fail("No-UI export must not read history");
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.deepEqual(uiCalls, []);
	assert.deepEqual(notifications, []);
});

test("pre-aborted commands never read history, open UI or write", async (t) => {
	const { ctx, uiCalls, notifications } = runtime([decision("one", true)]);
	await temporary(t, ctx);
	const controller = new AbortController();
	controller.abort();
	ctx.signal = controller.signal;
	ctx.sessionManager.getBranch = () => assert.fail("Pre-aborted export must not read history");
	await exportBashHistory(ctx, "");
	assert.deepEqual(uiCalls, []);
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.deepEqual(notifications, []);
});

test("history read failures report no transcript or private error", async (t) => {
	const { ctx, uiCalls, notifications } = runtime([transcript("one"), decision("one", true)]);
	await temporary(t, ctx);
	ctx.sessionManager.getBranch = () => { throw new Error("PRIVATE_HISTORY_ERROR PRIVATE_RAW_COMMAND"); };
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.deepEqual(uiCalls, []);
	assert.deepEqual(notifications, [{ message: "Could not read Bash decision history for this session.", level: "error" }]);
});

test("save failures report no transcript, private path or error", async (t) => {
	const { ctx, uiCalls, notifications } = runtime([transcript("one"), decision("one", true)]);
	const root = await temporary(t, ctx);
	ctx.cwd = join(root, "PRIVATE_MISSING_DIRECTORY");
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(root), []);
	assert.deepEqual(uiCalls, []);
	assert.deepEqual(notifications, [{ message: "Could not save Bash history export.", level: "error" }]);
});
