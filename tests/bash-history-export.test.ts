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
const review = async () => ({ executable: "echo", arguments: [{ kind: "literal", value: "<redacted>" }] });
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

test("default selection is manual-only, current-branch, newest-first", async () => {
	const { ctx, previews } = runtime([transcript("one"), decision("one"), decision("two", true), decision("three", true)]);
	const result = await buildBashHistoryExport(ctx, {}, review);
	assert.deepEqual(JSON.parse(result).records.map((r: any) => r.source.toolCallId), ["three", "two"]);
	assert.match(result, /Authorization decisions only/);
	assert.ok(!result.includes("PRIVATE_RAW_COMMAND"));
	assert.deepEqual(previews, []);
	assert.equal(JSON.parse(await buildBashHistoryExport(ctx, { all: true })).records.length, 3);
});

test("explicit ID includes automatic records and matches exactly, never parent IDs", async () => {
	const { ctx } = runtime([
		decision("call"), decision("call-extra"),
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "call" } }),
		decision("unused", false, { source: { requestId: "request" } }),
	]);
	assert.equal(JSON.parse(await buildBashHistoryExport(ctx, { id: "call" })).records.length, 1);
	assert.deepEqual(JSON.parse(await buildBashHistoryExport(ctx, { id: "request" })).records[0].source, { requestId: "request" });
	assert.equal(JSON.parse(await buildBashHistoryExport(ctx, { id: "missing" })).records.length, 0);
});

test("malformed records are skipped and unknown properties cannot escape", async () => {
	const entry = decision("safe", true, { command: "SECRET", extra: "SECRET" });
	Object.assign(entry.data.source, { secret: "SECRET" });
	Object.assign(entry.data.items[0], { command: "SECRET" });
	Object.assign(entry.data.items[0].rule, { regex: "SECRET" });
	Object.assign(entry.data.actions[0], { command: "SECRET" });
	const { ctx } = runtime([
		{ ...decision("wrong-type"), customType: "other" },
		decision("future", false, { version: 2 }),
		decision("bad", false, { items: [null] }),
		decision("bad", false, { source: { toolCallId: "x", requestId: "y" } }),
		decision("bad", false, { actions: [{ type: "allow-once", indexes: [-1] }] }),
		decision("bad", false, { actions: null }),
		{ type: "custom", customType: ENTRY_TYPE, data: null }, entry,
	]);
	const result = await buildBashHistoryExport(ctx, { all: true });
	assert.equal(JSON.parse(result).records.length, 1);
	assert.ok(!result.includes("SECRET"));
});

test("limits and pagination are bounded after filtering", async () => {
	const { ctx } = runtime(Array.from({ length: 25 }, (_, i) => decision(String(i), i % 2 === 0)));
	assert.equal(JSON.parse(await buildBashHistoryExport(ctx, {})).records.length, 5);
	const page = JSON.parse(await buildBashHistoryExport(ctx, { limit: 9999 }));
	assert.equal(page.records.length, 10);
	assert.equal(page.nextOffset, 10);
	const last = JSON.parse(await buildBashHistoryExport(ctx, { offset: 10 }));
	assert.deepEqual(last.records.map((r: any) => r.source.toolCallId), ["4", "2", "0"]);
	assert.equal(last.nextOffset, null);
	assert.equal(JSON.parse(await buildBashHistoryExport(ctx, { offset: Infinity, limit: NaN })).limit, 5);
});

test("only matching top-level Bash transcript calls can supply reviews", async () => {
	const { ctx } = runtime([
		transcript("nested"), transcript("request"), transcript("other", "PRIVATE_OTHER", "powershell"),
		{ type: "message", message: { role: "user", content: (transcript("user") as any).message.content } },
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "parent" } }),
		decision("request", true, { source: { requestId: "request" } }),
		decision("other"), decision("user"), decision("off-branch"),
	]);
	let described = 0;
	const result = JSON.parse(await buildBashHistoryExport(ctx, { all: true }, async () => { described++; return review(); }));
	assert.equal(described, 0);
	assert.ok(result.records.every((r: any) => r.availability === "metadata_only" && r.review === undefined));
});

test("ambiguous transcript IDs and failed descriptions stay metadata-only", async () => {
	const { ctx } = runtime([
		transcript("duplicate"), transcript("duplicate", "DIFFERENT"), transcript("unavailable"), transcript("throws"),
		decision("duplicate"), decision("unavailable"), decision("throws"),
	]);
	let called = 0;
	const result = await buildBashHistoryExport(ctx, { all: true }, async () => {
		if (++called === 1) throw new Error("PRIVATE_ERROR");
		return undefined;
	});
	assert.equal(called, 2);
	assert.ok(JSON.parse(result).records.every((r: any) => r.availability === "metadata_only"));
	assert.ok(!result.includes("PRIVATE_ERROR"));
});

test("the byte budget automatically pages reviews instead of failing the export", async () => {
	const { ctx } = runtime([transcript("one"), decision("one", true), transcript("two"), decision("two", true)]);
	const describe = async () => ({ value: "界".repeat(6_000) });
	const first = await buildBashHistoryExport(ctx, {}, describe);
	const page = JSON.parse(first);
	assert.ok(Buffer.byteLength(first) <= 32_768);
	assert.equal(page.records.length, 1);
	assert.equal(page.records[0].source.toolCallId, "two");
	assert.equal(page.records[0].availability, "review");
	assert.equal(page.nextOffset, 1);
	const next = JSON.parse(await buildBashHistoryExport(ctx, { offset: page.nextOffset }, describe));
	assert.equal(next.records[0].source.toolCallId, "one");
	assert.equal(next.records[0].availability, "review");
	assert.equal(next.nextOffset, null);
});

test("a review too large to fit alone retains decision metadata", async () => {
	const { ctx } = runtime([transcript("large"), decision("large", true)]);
	for (const value of ["x".repeat(40_000), "界".repeat(12_000)]) {
		const report = await buildBashHistoryExport(ctx, {}, async () => ({ value }));
		assert.ok(Buffer.byteLength(report) <= 32_768);
		const [record] = JSON.parse(report).records;
		assert.equal(record.availability, "metadata_only");
		assert.equal(record.reviewOmitted, "size_limit");
		assert.equal(record.review, undefined);
		assert.deepEqual(record.actions, [{ type: "allow-once", indexes: [0] }]);
	}
});

test("oversized decisions still reach preview and save, with omissions marked", async (t) => {
	const { ctx, previews } = runtime([decision("older", true), decision("large", true, {
		actions: Array.from({ length: 64 }, () => ({ type: "allow-once", indexes: Array.from({ length: 128 }, (_, i) => i) })),
	})]);
	await temporary(t, ctx);
	await exportBashHistory(ctx, "");
	const saved = await report(ctx);
	assert.deepEqual(previews, [saved]);
	assert.ok(Buffer.byteLength(saved) <= 32_768);
	const [large, older] = JSON.parse(saved).records;
	assert.equal(large.source.toolCallId, "large");
	assert.equal(large.outcome, "allowed");
	assert.equal(large.truncated, true);
	assert.equal(large.omittedActions, 64);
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
	assert.equal(JSON.parse(saved).records[0].availability, "review");
	assert.ok(!saved.includes("PRIVATE_RAW_COMMAND"));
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
	assert.equal(JSON.parse(previews[2]!).limit, 10);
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
	assert.equal(JSON.parse(await report(ctx)).records[0].availability, "review");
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
