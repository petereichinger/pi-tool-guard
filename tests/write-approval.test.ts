import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import toolGuard from "../extensions/tool-guard.ts";
import { invalidateConfigCache } from "../extensions/tool-guard/config-store.ts";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";

type Entry = { type: "custom"; customType: string; data: any };
type Selection = { title: string; options: string[]; config: unknown };
const approvalOptions = ["Allow for session", "Create allow rule…", "Allow once", "Deny"];

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "tool-guard-write-approval-"));
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	const agentDir = join(root, "agent");
	await Promise.all([cwd, outside, agentDir].map((path) => mkdir(path)));
	const environment = {
		PI_CODING_AGENT_DIR: agentDir,
		PI_TOOL_GUARD_YOLO: "0",
		PI_TOOL_GUARD_YOLO_STATE: join(root, "yolo-state"),
	};
	const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
	await writeFile(environment.PI_TOOL_GUARD_YOLO_STATE, "0");
	Object.assign(process.env, environment);
	invalidateConfigCache();
	t.after(async () => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	});

	async function start(initialEntries: Entry[] = [], hasUI = true) {
		const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
		const entries = structuredClone(initialEntries);
		const selections: Selection[] = [];
		let enterPattern: (prefill?: string) => string | undefined = () => assert.fail("Unexpected path pattern prompt");
		let choose: (options: string[]) => string | undefined = () => {
			assert.fail("Unexpected permission prompt");
		};
		const pi = {
			on(name: string, handler: (event: any, ctx: any) => any) {
				const handlers = hooks.get(name) ?? [];
				handlers.push(handler);
				hooks.set(name, handlers);
			},
			registerCommand() {},
			registerTool() {},
			events: { on() {} },
			appendEntry(customType: string, data: unknown) {
				entries.push({ type: "custom", customType, data: structuredClone(data) });
			},
		};
		const ctx = {
			cwd,
			hasUI,
			mode: "rpc",
			isProjectTrusted: () => false,
			sessionManager: { getEntries: () => entries },
			ui: {
				async select(title: string, options: string[], config: unknown) {
					selections.push({ title, options: [...options], config });
					return choose(options);
				},
				async input(_title: string, prefill?: string) { return enterPattern(prefill); },
				notify() {},
				setWorkingMessage() {},
				setWorkingIndicator() {},
			},
		};
		toolGuard(pi as unknown as ExtensionAPI);
		for (const handler of hooks.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
		assert.ok(hooks.get("tool_call")?.length, "extension registers the tool_call hook");
		return {
			entries,
			selections,
			selectUsing(handler: typeof choose) { choose = handler; },
			inputUsing(handler: typeof enterPattern) { enterPattern = handler; },
			async call(path: string, toolName = "write") {
				let result;
				for (const handler of hooks.get("tool_call")!) {
					result = await handler({ toolName, toolCallId: "write-approval-test", input: { path } }, ctx);
					if (result?.block) return result;
				}
				return result;
			},
		};
	}
	return { root, cwd, outside, agentDir, start };
}

test("outside-CWD approval offers the exact actions, with session approval first", async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	guard.selectUsing((options) => {
		assert.deepEqual(options, approvalOptions);
		return options[0];
	});
	assert.equal(await guard.call(join(f.outside, "file.txt")), undefined);
	assert.equal(guard.selections.length, 1);
	assert.deepEqual(guard.selections[0].config, { blockedKind: "permission" });
});

test("default session approval saves and resumes only the exact canonical file path", async (t) => {
	const f = await fixture(t);
	const alias = join(f.cwd, "outside-link");
	await symlink(f.outside, alias, process.platform === "win32" ? "junction" : "dir");
	const requested = join(alias, "new.txt");
	const canonical = join(await realpath(f.outside), "new.txt");
	const guard = await f.start();
	guard.selectUsing((options) => options[0]);
	assert.equal(await guard.call(requested), undefined);
	assert.equal(guard.selections.length, 1, "a symlink in CWD must not bypass approval");
	assert.ok(guard.selections[0].title.includes(canonical));
	const snapshot = guard.entries.filter((entry) => entry.customType === SESSION_RULES_ENTRY_TYPE).at(-1);
	assert.ok(snapshot, "session approval appends a session snapshot");
	assert.deepEqual(snapshot.data.write.allowPaths, [{ kind: "exact", pattern: canonical }]);
	assert.deepEqual(snapshot.data.write.allowDirectories, []);

	guard.selectUsing(() => "Deny");
	assert.equal(await guard.call(canonical, "edit"), undefined);
	assert.equal(await guard.call(requested), undefined);
	assert.equal(guard.selections.length, 1, "both spellings of the approved file are allowed");
	assert.equal((await guard.call(join(alias, "sibling.txt")))?.block, true);
	assert.equal(guard.selections.length, 2, "a sibling still needs approval");

	const resumed = await f.start([snapshot]);
	resumed.selectUsing(() => "Deny");
	assert.equal(await resumed.call(requested, "edit"), undefined);
	assert.equal(await resumed.call(canonical), undefined);
	assert.equal(resumed.selections.length, 0);
	assert.equal((await resumed.call(join(f.outside, "sibling.txt")))?.block, true);
	assert.equal(resumed.selections.length, 1);
});

test("legacy session and global folder rules still allow descendants, not sibling folders", async (t) => {
	const f = await fixture(t);
	const allowed = join(f.outside, "allowed");
	await mkdir(allowed);
	for (const scope of ["session", "global"] as const) {
		const data = { version: 1, write: { allowDirectories: [{ path: allowed }] } };
		if (scope === "global") {
			await mkdir(join(f.agentDir, "extensions"));
			await writeFile(join(f.agentDir, "extensions", "tool-guard.json"), JSON.stringify(data));
			invalidateConfigCache();
		}
		const guard = await f.start(scope === "session" ? [{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data }] : []);
		guard.selectUsing(() => "Deny");
		assert.equal(await guard.call(join(allowed, "one.txt")), undefined, scope);
		assert.equal(await guard.call(join(allowed, "nested", "two.txt"), "edit"), undefined, scope);
		assert.equal(guard.selections.length, 0, scope);
		assert.equal((await guard.call(join(f.outside, "allowed-sibling", "file.txt")))?.block, true, scope);
		assert.equal(guard.selections.length, 1, scope);
	}
});

test("custom glob saves only after matching the requested path", async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	const target = join(f.outside, "notes.md");
	const directory = await realpath(f.outside);
	const pattern = `${process.platform === "win32" ? directory.replace(/\\/g, "/") : directory}/*.md`;
	const choose = () => {
		const answers = ["Create allow rule…", "Glob", "Global"];
		guard.selectUsing((options) => {
			const answer = answers.shift()!;
			assert.ok(options.includes(answer));
			if (answer === "Global") assert.deepEqual(options, ["Session", "Global"]);
			return answer;
		});
	};
	choose();
	guard.inputUsing(() => `${pattern}.bak`);
	assert.match((await guard.call(target))?.reason, /must match the requested path/);
	assert.equal(guard.entries.length, 0);
	choose();
	guard.inputUsing(() => pattern);
	assert.equal(await guard.call(target), undefined);
	const saved = JSON.parse(await readFile(join(f.agentDir, "extensions", "tool-guard.json"), "utf8"));
	assert.deepEqual(saved.write.allowPaths, [{ kind: "glob", pattern }]);
	guard.selectUsing(() => "Deny");
	assert.equal(await guard.call(join(f.outside, "another.md"), "edit"), undefined);
	assert.equal((await guard.call(join(f.outside, "nested", "another.md")))?.block, true);
});

test("allow once does not persist; non-UI outside writes remain blocked", async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	const path = join(f.outside, "once.txt");
	guard.selectUsing(() => "Allow once");
	assert.equal(await guard.call(path), undefined);
	guard.selectUsing(() => "Deny");
	assert.equal((await guard.call(path, "edit"))?.block, true);
	assert.equal(guard.selections.length, 2);
	assert.equal(guard.entries.length, 0);
	const headless = await f.start([], false);
	assert.equal((await headless.call(path))?.block, true);
	assert.equal(headless.selections.length, 0);
	assert.equal(await headless.call(join(f.cwd, "inside.txt")), undefined);
});
