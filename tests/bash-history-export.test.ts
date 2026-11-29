import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBashHistoryExport, exportBashHistory } from "../extensions/tool-guard/bash-history-export.ts";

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
function runtime(branch: unknown[] = [], approve = true, hasUI = true) {
	const previews: string[] = [];
	const notifications: { message: string; level: string }[] = [];
	const ctx = {
		mode: "rpc", hasUI, cwd: "",
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => { throw new Error("Must not read other branches"); },
		},
		ui: {
			confirm: async (_title: string, preview: string) => { previews.push(preview); return approve; },
			notify: (message: string, level: string) => { notifications.push({ message, level }); },
		},
	};
	return { ctx: ctx as any, previews, notifications };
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
	const { ctx, previews } = runtime([transcript("one"), decision("one"), decision("two", true), decision("three", true)]);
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
	assert.deepEqual(previews, []);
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

test("large decision metadata reaches preview and save without omissions", async (t) => {
	const { ctx, previews } = runtime([decision("older", true), decision("large", true, {
		actions: Array.from({ length: 64 }, () => ({ type: "allow-once", indexes: Array.from({ length: 128 }, (_, i) => i) })),
	})]);
	await temporary(t, ctx);
	await exportBashHistory(ctx, "");
	const saved = await report(ctx);
	assert.deepEqual(previews, [saved]);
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

test("command saves exactly the RPC preview and announces only its unique path", async (t) => {
	const { ctx, previews, notifications } = runtime([transcript("one"), decision("one", true)]);
	await temporary(t, ctx);
	ctx.ui.confirm = async (_title: string, preview: string) => {
		assert.deepEqual(await readdir(ctx.cwd), []);
		previews.push(preview);
		return true;
	};
	assert.equal(await exportBashHistory(ctx, ""), undefined);
	const saved = await report(ctx);
	assert.deepEqual(previews, [saved]);
	assert.equal(JSON.parse(saved).records[0].availability, "command");
	assert.equal(JSON.parse(saved).records[0].command, "echo PRIVATE_RAW_COMMAND");
	assert.match(JSON.parse(saved).notice, /secret/i);
	const path = notifications[0]!.message;
	assert.equal(join(ctx.cwd, (await readdir(ctx.cwd))[0]!), path);
	if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
	ctx.ui.confirm = async () => true;
	await exportBashHistory(ctx, "");
	assert.equal((await readdir(ctx.cwd)).length, 2);
	assert.notEqual(notifications[1]!.message, path);
});

test("command parses --all, --id, --limit and --offset", async (t) => {
	const { ctx, previews } = runtime([decision("one"), decision("two", true), decision("three")]);
	await temporary(t, ctx);
	await exportBashHistory(ctx, "--all --limit 1 --offset 1");
	assert.equal(JSON.parse(previews[0]!).records[0].source.toolCallId, "two");
	await exportBashHistory(ctx, "--id one");
	assert.equal(JSON.parse(previews[1]!).records[0].source.toolCallId, "one");
	await exportBashHistory(ctx, "--all --limit 999");
	assert.equal(JSON.parse(previews[2]!).limit, 999);
});

test("invalid arguments never preview or write", async (t) => {
	const { ctx, previews, notifications } = runtime([decision("one", true)]);
	await temporary(t, ctx);
	for (const args of ["--unknown", "--id", "--limit", "--offset -1", "--limit 0", "--limit 1.5", "--limit Infinity", "--offset 9007199254740992", "--all --all", "--id one --id two", "extra"]) {
		await exportBashHistory(ctx, args);
	}
	assert.deepEqual(previews, []);
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.ok(notifications.every((n) => n.message.startsWith("Usage:")));
});

test("decline, UI failure and missing UI never write or expose a report", async (t) => {
	const { ctx, notifications } = runtime([transcript("one"), decision("one", true)], false);
	await temporary(t, ctx);
	await exportBashHistory(ctx, "");
	ctx.ui.confirm = async () => { throw new Error("PRIVATE_UI_ERROR"); };
	await exportBashHistory(ctx, "");
	ctx.hasUI = false;
	ctx.sessionManager.getBranch = () => assert.fail("No-UI export must not read history");
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(ctx.cwd), []);
	assert.deepEqual(notifications, []);
});

test("aborted commands do not write, including abort during confirmation", async (t) => {
	const { ctx, previews } = runtime([decision("one", true)]);
	await temporary(t, ctx);
	const controller = new AbortController();
	controller.abort();
	ctx.signal = controller.signal;
	await exportBashHistory(ctx, "");
	assert.deepEqual(previews, []);
	const during = new AbortController();
	ctx.signal = during.signal;
	ctx.ui.confirm = async () => { during.abort(); return true; };
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(ctx.cwd), []);
});

test("interactive preview scrolls; plain Enter cannot save", async (t) => {
	const { ctx } = runtime([transcript("one"), decision("one", true)]);
	await temporary(t, ctx);
	ctx.mode = "tui";
	ctx.ui.confirm = () => assert.fail("Interactive preview must be scrollable");
	ctx.ui.custom = (factory: any) => new Promise<boolean>((resolve) => {
		let completed = false;
		const view = factory({ terminal: { rows: 12 }, requestRender() {} }, { fg: (_: string, line: string) => line }, {}, (value: boolean) => { completed = true; resolve(value); });
		assert.match(view.render(112).join("\n"), /Ctrl\+Enter/);
		assert.equal(view.render(112)[1], "{");
		view.handleInput("\x1b[B");
		assert.match(view.render(112).at(-1), /^2–8\//);
		view.handleInput("\r");
		assert.equal(completed, false);
		view.handleInput("\x1b[13;5u");
		view.dispose();
	});
	await exportBashHistory(ctx, "");
	assert.equal(JSON.parse(await report(ctx)).records[0].availability, "command");
});

test("interactive Escape cancels without saving", async (t) => {
	const { ctx } = runtime([decision("one", true)]);
	await temporary(t, ctx);
	ctx.mode = "tui";
	ctx.ui.custom = (factory: any) => new Promise<boolean>((resolve) => {
		const view = factory({ terminal: { rows: 12 }, requestRender() {} }, {}, {}, resolve);
		view.handleInput("\x1b");
		view.dispose();
	});
	await exportBashHistory(ctx, "");
	assert.deepEqual(await readdir(ctx.cwd), []);
});

test("save failures report no transcript or private error", async (t) => {
	const { ctx, notifications } = runtime([transcript("one"), decision("one", true)]);
	await temporary(t, ctx);
	ctx.cwd = join(ctx.cwd, "missing");
	await exportBashHistory(ctx, "");
	assert.deepEqual(notifications, [{ message: "Could not save Bash history export.", level: "error" }]);
});
