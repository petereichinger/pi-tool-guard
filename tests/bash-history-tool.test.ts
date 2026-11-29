import assert from "node:assert/strict";
import test from "node:test";
import { queryBashHistory, registerBashHistoryTool } from "../extensions/tool-guard/bash-history-tool.ts";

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
	const ctx = {
		hasUI,
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => { throw new Error("Must not read other branches"); },
		},
		ui: { confirm: async (_title: string, preview: string) => { previews.push(preview); return approve; } },
	};
	return { ctx: ctx as any, previews };
}
const review = async () => ({ executable: "echo", arguments: [{ kind: "literal", value: "<redacted>" }] });

test("registers exactly one read-only tool and no command", async () => {
	const tools: any[] = [];
	registerBashHistoryTool({ registerTool: (tool: unknown) => tools.push(tool) } as any);
	assert.equal(tools.length, 1);
	assert.equal(tools[0].name, "bash_decision_history");
	assert.equal(tools[0].annotations.readOnlyHint, true);
	const { ctx, previews } = runtime([decision("one")]);
	const result = await tools[0].execute("query", {}, undefined, undefined, ctx);
	assert.equal(JSON.parse(result.content[0].text).records[0].source.toolCallId, "one");
	assert.deepEqual(previews, []);
});

test("metadata uses the current branch, newest first, and never prompts or describes commands", async () => {
	const { ctx, previews } = runtime([transcript("one"), decision("one"), decision("two", true)]);
	const result = await queryBashHistory(ctx, {}, async () => { throw new Error("Metadata must not describe"); });
	assert.deepEqual(JSON.parse(result).records.map((r: any) => r.source.toolCallId), ["two", "one"]);
	assert.match(result, /Authorization decisions only/);
	assert.ok(!result.includes("PRIVATE_RAW_COMMAND"));
	assert.deepEqual(previews, []);
});

test("one exact id filter matches toolCallId or requestId, not parent ids or prefixes", async () => {
	const { ctx } = runtime([
		decision("call"), decision("call-extra"),
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "call" } }),
		decision("unused", true, { source: { requestId: "request" } }),
	]);
	assert.equal(JSON.parse(await queryBashHistory(ctx, { id: "call" })).records.length, 1);
	const request = JSON.parse(await queryBashHistory(ctx, { id: "request" }));
	assert.deepEqual(request.records[0].source, { requestId: "request" });
	assert.equal(JSON.parse(await queryBashHistory(ctx, { id: "missing" })).records.length, 0);
	const manual = JSON.parse(await queryBashHistory(ctx, { manualOnly: true }));
	assert.equal(manual.records.length, 2);
});

test("unsupported and malformed entries are skipped; unknown properties never escape", async () => {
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
	const result = await queryBashHistory(ctx, {});
	assert.equal(JSON.parse(result).records.length, 1);
	assert.ok(!result.includes("SECRET"));
});

test("limits are bounded and pagination follows the filtered newest-first selection", async () => {
	const { ctx } = runtime(Array.from({ length: 65 }, (_, i) => decision(String(i))));
	assert.equal(JSON.parse(await queryBashHistory(ctx, {})).records.length, 20);
	const page = JSON.parse(await queryBashHistory(ctx, { limit: 9999 }));
	assert.equal(page.records.length, 50);
	assert.equal(page.nextOffset, 50);
	const last = JSON.parse(await queryBashHistory(ctx, { limit: 50, offset: 50 }));
	assert.equal(last.records.length, 15);
	assert.equal(last.nextOffset, null);
	assert.equal(JSON.parse(await queryBashHistory(ctx, { limit: -3, offset: -2 })).records[0].source.toolCallId, "64");
	assert.equal(JSON.parse(await queryBashHistory(ctx, { limit: NaN })).limit, 20);
	assert.deepEqual(JSON.parse(await queryBashHistory(ctx, { offset: Infinity })).offset, 0);
});

test("export returns the exact confirmed preview, with no raw commands", async () => {
	const { ctx, previews } = runtime([transcript("one"), decision("one")]);
	const commands: string[] = [];
	const result = await queryBashHistory(ctx, { export: true }, async (command) => {
		commands.push(command);
		return review();
	});
	assert.deepEqual(commands, ["echo PRIVATE_RAW_COMMAND"]);
	assert.deepEqual(previews, [result]);
	assert.equal(JSON.parse(result).records[0].availability, "review");
	assert.ok(!result.includes("PRIVATE_RAW_COMMAND"));
});

test("interactive preview scrolls and requires explicit Ctrl+Enter", async () => {
	const { ctx } = runtime([transcript("one"), decision("one")]);
	ctx.mode = "interactive";
	ctx.ui.confirm = () => assert.fail("Interactive preview must be scrollable");
	ctx.ui.custom = (factory: any) => new Promise<boolean>((resolve) => {
		const view = factory({ terminal: { rows: 12 }, requestRender() {} }, { fg: (_: string, line: string) => line }, {}, resolve);
		assert.match(view.render(112).join("\n"), /Ctrl\+Enter/);
		assert.deepEqual(view.render(112).slice(1, 3), ["{", '  "notice": "Authorization decisions only; these findings do not prove execution, success, or command safety.",']);
		view.handleInput("\x1b[B");
		assert.match(view.render(112).at(-1), /^2–8\//);
		view.handleInput("\r");
		view.handleInput("\x1b[13;5u");
		view.dispose();
	});
	const result = JSON.parse(await queryBashHistory(ctx, { export: true }, review));
	assert.equal(result.records[0].availability, "review");
});

test("declined export never returns its preview or review data", async () => {
	const { ctx, previews } = runtime([transcript("one"), decision("one")], false);
	const result = await queryBashHistory(ctx, { export: true }, async () => ({ marker: "PREVIEW_ONLY" }));
	assert.match(previews[0], /PREVIEW_ONLY/);
	assert.ok(!result.includes("PREVIEW_ONLY"));
	assert.equal(JSON.parse(result).export, "declined");
});

test("non-UI export does not describe or return records", async () => {
	const { ctx, previews } = runtime([transcript("one"), decision("one")], true, false);
	let described = false;
	const result = await queryBashHistory(ctx, { export: true }, async () => { described = true; return review(); });
	assert.equal(described, false);
	assert.deepEqual(previews, []);
	assert.equal(JSON.parse(result).export, "unavailable_without_ui");
	assert.equal(JSON.parse(result).records, undefined);
});

test("export joins only matching top-level Bash calls on this branch", async () => {
	const { ctx } = runtime([
		transcript("nested"), transcript("request"), transcript("other", "PRIVATE_OTHER", "powershell"),
		{ type: "message", message: { role: "user", content: (transcript("user") as any).message.content } },
		decision("nested", true, { source: { toolCallId: "nested", parentToolCallId: "parent" } }),
		decision("request", true, { source: { requestId: "request" } }),
		decision("other"), decision("user"), decision("off-branch"),
	]);
	let described = 0;
	const result = JSON.parse(await queryBashHistory(ctx, { export: true }, async () => { described++; return review(); }));
	assert.equal(described, 0);
	assert.ok(result.records.every((r: any) => r.availability === "metadata_only" && r.review === undefined));
});

test("duplicate transcript ids and unavailable descriptions stay metadata-only", async () => {
	const { ctx } = runtime([
		transcript("duplicate"), transcript("duplicate", "DIFFERENT"), transcript("unavailable"), transcript("throws"),
		decision("duplicate"), decision("unavailable"), decision("throws"),
	]);
	const called: string[] = [];
	const result = JSON.parse(await queryBashHistory(ctx, { export: true }, async (command) => {
		called.push(command);
		if (called.length === 1) throw new Error("PRIVATE_ERROR");
		return undefined;
	}));
	assert.equal(called.length, 2);
	assert.ok(result.records.every((r: any) => r.availability === "metadata_only"));
	assert.ok(!JSON.stringify(result).includes("PRIVATE_ERROR"));
});

test("export selection and serialized artifact size are bounded", async () => {
	const { ctx, previews } = runtime(Array.from({ length: 25 }, (_, i) => decision(String(i))));
	const result = JSON.parse(await queryBashHistory(ctx, { export: true, limit: 50 }, review));
	assert.equal(result.records.length, 10);
	assert.equal(result.limit, 10);
	assert.equal(previews.length, 1);
	const large = runtime([transcript("large"), decision("large")]);
	const output = JSON.parse(await queryBashHistory(large.ctx, { export: true }, async () => ({ value: "x".repeat(40_000) })));
	assert.equal(output.export, "too_large");
	assert.deepEqual(large.previews, []);
});

test("UI errors and aborted requests cannot authorize export", async () => {
	const { ctx } = runtime([transcript("one"), decision("one")]);
	ctx.ui.confirm = async () => { throw new Error("PRIVATE_UI_ERROR"); };
	assert.equal(JSON.parse(await queryBashHistory(ctx, { export: true }, review)).export, "declined");
	const controller = new AbortController();
	controller.abort();
	assert.equal(JSON.parse(await queryBashHistory(ctx, { export: true }, review, controller.signal)).export, "cancelled");
	const during = new AbortController();
	ctx.ui.confirm = async () => { during.abort(); return true; };
	assert.equal(JSON.parse(await queryBashHistory(ctx, { export: true }, review, during.signal)).export, "declined");
});
