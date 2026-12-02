import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import toolGuard from "../extensions/tool-guard.ts";
import { buildBashHistoryExport } from "../extensions/tool-guard/bash-history-export.ts";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { exactWriteGlob } from "../extensions/tool-guard/write-path-rules.ts";
import { escapeRegExp } from "../extensions/tool-guard/regex.ts";

type Entry = { type: "custom"; customType: string; data: any };
type Selection = { title: string; options: string[]; config: unknown };
const approvalOptions = ["Allow for session", "Create allow rule…", "Allow once", "Deny", "Allow directory globally", "Deny directory globally"];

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

	async function start(initialEntries: Entry[] = [], hasUI = true, controlled = false) {
		const tools = new Map<string, any>();
		const hooks = new Map<string, Array<(event: any, ctx: any) => any>>();
		const entries = structuredClone(initialEntries);
		const selections: Selection[] = [];
		const notices: { message: string; level: string }[] = [];
		let enterPattern: (prefill?: string) => string | undefined = () => assert.fail("Unexpected path pattern prompt");
		let choose: (options: string[], title: string) => string | undefined = () => {
			assert.fail("Unexpected permission prompt");
		};
		const events = new EventEmitter();
		const pi = {
			on(name: string, handler: (event: any, ctx: any) => any) {
				const handlers = hooks.get(name) ?? [];
				handlers.push(handler);
				hooks.set(name, handlers);
			},
			registerCommand() {},
			...(controlled ? {
				registerTool(tool: any) { tools.set(tool.name, tool); },
				getAllTools() { return [...tools.values()]; },
			} : {}),
			events,
			appendEntry(customType: string, data: unknown) {
				entries.push({ type: "custom", customType, data: structuredClone(data) });
			},
		};
		const ctx = {
			cwd,
			hasUI,
			mode: "print",
			isProjectTrusted: () => false,
			sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionId: () => "directory-policy-test", getSessionFile: () => undefined },
			ui: {
				async select(title: string, options: string[], config: unknown) {
					selections.push({ title, options: [...options], config });
					return choose(options, title);
				},
				async input(_title: string, prefill?: string) { return enterPattern(prefill); },
				notify(message: string, level: string) { notices.push({ message, level }); },
				setWorkingMessage() {},
				setWorkingIndicator() {},
			},
		};
		toolGuard(pi as unknown as ExtensionAPI);
		for (const handler of hooks.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
		assert.ok(hooks.get("tool_call")?.length, "extension registers the tool_call hook");
		async function callTool(toolName: string, input: { path?: string; command?: string }) {
			let result;
			for (const handler of hooks.get("tool_call")!) {
				result = await handler({ toolName, toolCallId: "write-approval-test", input }, ctx);
				if (result?.block) return result;
			}
			return result;
		}
		return {
			entries,
			ctx,
			selections,
			notices,
			selectUsing(handler: typeof choose) { choose = handler; },
			inputUsing(handler: typeof enterPattern) { enterPattern = handler; },
			call(path: string, toolName = "write") { return callTool(toolName, { path }); },
			bash(command: string) { return callTool("bash", { command }); },
			async executeBash(command: string) {
				const blocked = await callTool("bash", { command });
				if (blocked?.block) throw new Error(blocked.reason);
				return tools.get("bash").execute("nested/1", { command }, undefined, undefined, ctx);
			},
			replaceBash() { tools.set("bash", { name: "bash", parameters: {} }); },
			delegated(command: string) {
				return new Promise<string | null>((respond) => events.emit("tool-guard:authorize-shell:v1", {
					ctx, shell: "bash", command, respond,
				}));
			},
		};
	}
	return { root, cwd, outside, agentDir, start };
}

test("startup reports only the total number of unsupported full-command regex rules", async (t) => {
	const f = await fixture(t);
	const configDir = join(f.agentDir, "extensions");
	await mkdir(configDir);
	await writeFile(join(configDir, "tool-guard.json"), JSON.stringify({ bash: { allow: ["^ls$"], deny: ["^rm"] } }));
	const snapshot = sessionEntry({ bash: { allow: ["^pwd$"] } });
	const guard = await f.start([snapshot]);
	assert.deepEqual(guard.notices, [{
		message: "Tool Guard: 3 Bash rules are unsupported because full-command regex support ended.",
		level: "warning",
	}]);
	assert.deepEqual((await f.start([snapshot], false)).notices, []);
});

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

test("a global folder decision made for a write also covers Bash cd and redirects", async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	guard.selectUsing((options, title) => {
		assert.ok(title.includes(f.outside));
		assert.ok(options.includes("Allow directory globally"));
		return "Allow directory globally";
	});
	assert.equal(await guard.call(join(f.outside, "report.txt")), undefined);
	assert.equal(await guard.bash("cd ../outside && pwd"), undefined);
	assert.equal(await guard.bash("pwd > ../outside/another.txt"), undefined);
	assert.equal(guard.selections.length, 1);
	assert.equal(guard.entries.some((entry) => entry.customType === SESSION_RULES_ENTRY_TYPE), false);
	const reopened = await f.start([], false);
	assert.equal(await reopened.call(join(f.outside, "other.txt")), undefined);
	assert.equal(await reopened.bash("cd ../outside && pwd"), undefined);
});

test("saving a directory deny from cd blocks later Bash and file mutations without a prompt", async (t) => {
	const f = await fixture(t);
	const initial: Entry = { type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: {
		bash: { allow: [invocation("cd", "../outside")] }, write: { allowDirectories: [f.root] },
	} };
	const guard = await f.start();
	guard.selectUsing((options, title) => {
		assert.match(title, /Bash directory access/);
		assert.ok(options.includes("Deny directory globally"));
		return "Deny directory globally";
	});
	assert.match((await guard.bash("cd ../outside && pwd"))?.reason ?? "", /Directory denied/);
	assert.equal(guard.selections.length, 1);
	const reopened = await f.start([initial]);
	assert.match((await reopened.bash("unknown-command; cd ../outside && pwd"))?.reason ?? "", /Directory denied/);
	assert.match((await reopened.bash("pwd > ../outside/generated.txt"))?.reason ?? "", /Directory denied/);
	assert.match((await reopened.call(join(f.outside, "file.txt"), "edit"))?.reason ?? "", /Directory denied/);
	for (const tool of ["read", "ls", "grep", "find"]) assert.equal(await reopened.call(f.outside, tool), undefined);
	assert.equal(reopened.selections.length, 0);
	const records = JSON.parse(buildBashHistoryExport(reopened.ctx as any, { all: true })).records;
	assert.equal(records[0].outcome, "denied-directory");
	assert.ok(records[0].denial.path.endsWith("generated.txt"));
});

test("an in-workspace directory deny overrides workspace and exact file approvals", async (t) => {
	const f = await fixture(t);
	const denied = join(f.cwd, "blocked");
	const target = join(denied, "report.txt");
	await mkdir(denied);
	const snapshot: Entry = { type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: {
		write: { allowPaths: [{ kind: "exact", pattern: target }] },
	} };
	const directory = join(f.agentDir, "extensions");
	await mkdir(directory);
	await writeFile(join(directory, "tool-guard.json"), JSON.stringify({ directory: { deny: [denied] } }));
	const guard = await f.start([snapshot]);
	assert.match((await guard.call(target))?.reason ?? "", /Directory denied/);
	assert.match((await guard.bash("pwd > blocked/report.txt"))?.reason ?? "", /Directory denied/);
	guard.ctx.cwd = denied;
	assert.match((await guard.bash("pwd"))?.reason ?? "", /Bash working directory/);
	assert.equal(await guard.call(target, "read"), undefined);
});

test("the controlled launcher allows a second pipeline, but delegated or replaced Bash stays conservative", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, "input.txt"), "first\nsecond\n");
	const guard = await f.start([], false, true);
	const command = "cat input.txt | wc -l; cat input.txt | head -45";
	const result = await guard.executeBash(command);
	assert.match(result.structuredContent.output, /first\nsecond/);
	assert.equal(result.structuredContent.exit_code, 0);
	const records = JSON.parse(buildBashHistoryExport(guard.ctx as any, { all: true })).records;
	assert.equal(records.length, 1);
	assert.equal(records[0].source.parentToolCallId, "nested");
	assert.equal(records[0].items.at(-1).rule.id, "head.legacy-lines");
	assert.match(await guard.delegated(command) ?? "", /no UI/);
	guard.replaceBash();
	assert.match((await guard.bash(command))?.reason ?? "", /no UI/);
});

test("shell-state builtin denies beat exact command approvals", async (t) => {
	const f = await fixture(t);
	const guard = await f.start([sessionEntry({ bash: { allow: [
		invocation("source", "startup"), invocation(".", "startup"), invocation("builtin", "eval", "true"),
		invocation("command", "shopt", "-s", "lastpipe"), invocation("bash", "script.sh"),
	] } })]);
	for (const command of ["source startup", ". startup", "builtin eval true", "command shopt -s lastpipe"]) {
		assert.match((await guard.bash(command))?.reason ?? "", /Bash builtin denied/);
	}
	assert.equal(await guard.bash("bash script.sh"), undefined);
	assert.equal(guard.selections.length, 0);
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

const posixRedirects = { skip: process.platform === "win32" };

function sessionEntry(data: unknown): Entry {
	return { type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: { version: 1, ...data as object } };
}

test("POSIX rm uses workspace and scoped folder approvals for every literal target", posixRedirects, async (t) => {
	const f = await fixture(t);
	const allowed = join(f.outside, "allowed");
	await mkdir(allowed);
	const guard = await f.start([sessionEntry({ write: {
		allowDirectories: [allowed],
		allowPaths: [{ kind: "exact", pattern: join(f.outside, "exact") }],
	} })], false);
	for (const command of ["rm file", "rm -rf dir", "rm -f -- 'space name' ../outside/allowed/file", "cd ../outside/allowed && rm file"]) {
		assert.equal(await guard.bash(command), undefined, command);
	}
	for (const command of ["rm ../outside/exact", "rm file ../outside/other", "rm -rf ../outside/allowed", "rm -rf ../outside/allowed ../outside/other"]) {
		assert.equal((await guard.bash(command))?.block, true, command);
	}
	const { records } = JSON.parse(buildBashHistoryExport(guard.ctx as any, { all: true }));
	assert.deepEqual(records.find(({ command }: { command: string }) => command === "rm file")?.items[0]?.rule, { scope: "workspace", kind: "directory" });
});

test("POSIX rm directory and Bash denies override automatic and exact command allows", posixRedirects, async (t) => {
	const f = await fixture(t);
	const denied = join(f.cwd, "tree", "blocked");
	await mkdir(denied, { recursive: true });
	await mkdir(join(f.agentDir, "extensions"));
	await writeFile(join(f.agentDir, "extensions", "tool-guard.json"), JSON.stringify({ directory: { deny: [denied] } }));
	invalidateConfigCache();
	const guard = await f.start([sessionEntry({ bash: {
		allow: [invocation("rm", "-rf", "tree"), invocation("rm", "tree/blocked/file")],
		deny: [invocation("rm", "other")],
	} })], false);
	for (const command of ["rm -rf tree", "rm tree/blocked/file", "rm missing-parent/file tree/blocked/file"]) {
		assert.match((await guard.bash(command))?.reason ?? "", /Directory denied/, command);
	}
	assert.match((await guard.bash("rm other"))?.reason ?? "", /denied by/);
	assert.equal(guard.selections.length, 0);
});

test("POSIX rm does not automatically approve unknown targets or unsupported options", posixRedirects, async (t) => {
	const f = await fixture(t);
	const guard = await f.start([], false);
	for (const command of ["rm *.txt", "rm \"$TARGET\"", "rm {a,b}", "rm --unknown file", "rm file -f", "rm -rf /", "rm -rf .", "rm", "command rm file", "/bin/rm file"]) {
		assert.equal((await guard.bash(command))?.block, true, command);
	}
});

test("POSIX rm resolves symlink parents but unlinks final symlinks without traversing them", posixRedirects, async (t) => {
	const f = await fixture(t);
	await symlink(f.outside, join(f.cwd, "link"));
	await symlink(f.cwd, join(f.outside, "inside-link"));
	const guard = await f.start([], false);
	assert.equal(await guard.bash("rm link"), undefined);
	assert.equal((await guard.bash("rm link/file"))?.block, true);
	assert.equal((await guard.bash("rm -rf link/"))?.block, true);
	assert.equal(await guard.bash("rm ../outside/inside-link/file"), undefined);
	assert.equal(await guard.bash("rm link/../project/file"), undefined);
	assert.equal((await guard.bash("rm ../outside/inside-link"))?.block, true);
});

test("POSIX rm automatic approval does not approve output redirects", posixRedirects, async (t) => {
	const f = await fixture(t);
	const guard = await f.start([], false);
	assert.equal(await guard.bash("rm file > report"), undefined);
	assert.equal((await guard.bash("rm file > ../outside/report"))?.block, true);
	const allowed = await f.start([sessionEntry({ write: { allowPaths: [{ kind: "exact", pattern: join(f.outside, "report") }] } })], false);
	assert.equal(await allowed.bash("rm file > ../outside/report"), undefined);
	assert.equal((await allowed.bash("rm ../outside/report > report"))?.block, true);
});

test("Windows does not automatically approve rm from directory policy", { skip: process.platform !== "win32" }, async (t) => {
	const f = await fixture(t);
	const guard = await f.start([], false);
	assert.equal((await guard.bash("rm -rf file"))?.block, true);
});

test("Bash command and redirect approvals are independent", async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	assert.equal(await guard.bash("head -n 20 input > report.txt"), undefined);
	assert.equal(await guard.bash("head -n 20 input >> report.txt"), undefined);
	assert.equal(await guard.bash("pwd >/dev/null"), undefined);
	assert.equal(guard.selections.length, 0);

	const path = join(await realpath(f.outside), "report.txt");
	guard.selectUsing((_options, title) => title.startsWith("Allow bash command?") ? "Allow once" : "Deny");
	assert.match((await guard.bash("custom-tool > ../outside/report.txt"))?.reason, /redirect blocked by user/);
	assert.equal(guard.selections.length, 2);
	assert.match(guard.selections[0].title, /custom-tool/);
	assert.deepEqual(guard.selections[1].options, approvalOptions);
	assert.ok(guard.selections[1].title.includes(path));
	assert.ok(guard.selections[1].title.includes("custom-tool > ../outside/report.txt"));

	guard.selectUsing(() => "Allow for session");
	assert.equal(await guard.bash("pwd > ../outside/report.txt"), undefined);
	assert.equal(await guard.call(path, "edit"), undefined);
	assert.equal(guard.selections.length, 3);
	const snapshot = guard.entries.filter((entry) => entry.customType === SESSION_RULES_ENTRY_TYPE).at(-1);
	assert.deepEqual(snapshot?.data.write.allowPaths, [{ kind: "exact", pattern: path }]);

	const resumed = await f.start([snapshot!]);
	resumed.selectUsing(() => "Deny");
	assert.equal(await resumed.bash("pwd >> ../outside/report.txt"), undefined);
	assert.equal((await resumed.bash("custom-tool > ../outside/report.txt"))?.block, true);
	assert.equal(resumed.selections.length, 1);
	assert.match(resumed.selections[0].title, /^Allow bash command\?/);
});

test("Bash applies existing folder, glob, and regex write rules without requiring UI", async (t) => {
	const f = await fixture(t);
	const outside = await realpath(f.outside);
	await mkdir(join(outside, "reports"));
	const guard = await f.start([sessionEntry({
		write: {
			allowDirectories: [join(outside, "reports")],
			allowPaths: [
				{ kind: "glob", pattern: `${exactWriteGlob(outside)}/*.md` },
				{ kind: "regex", pattern: `${escapeRegExp(outside.replaceAll("\\", "/"))}/number-[0-9]+` },
			],
		},
	})], false);
	for (const file of ["reports/one", "two.md", "number-3"]) {
		assert.equal(await guard.bash(`pwd > ../outside/${file}`), undefined, file);
	}
	assert.match((await guard.bash("pwd > ../outside/other"))?.reason, /no UI.*other/);
	assert.match((await guard.bash("custom-tool > allowed.txt"))?.reason, /no UI.*potentially harmful/s);
});

test("structured Bash command allows do not authorize the output file", async (t) => {
	const f = await fixture(t);
	const command = "custom-tool > ../outside/report";
	const guard = await f.start([sessionEntry({ bash: { allow: [{ bashInvocation: { executable: "custom-tool", argv: [] } }] } })]);
	guard.selectUsing(() => "Deny");
	assert.match((await guard.bash(command))?.reason, /redirect blocked by user/);
	assert.equal(guard.selections.length, 1);
	assert.match(guard.selections[0].title, /^Allow Bash redirect/);
});

test("multiple stage and pipeline redirects prompt once per canonical target", async (t) => {
	const f = await fixture(t);
	await symlink(f.outside, join(f.cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
	const guard = await f.start();
	guard.selectUsing(() => "Allow once");
	const command = "head input > alias/same | wc -l >> ../outside/same > ../outside/other";
	assert.equal(await guard.delegated(command), null);
	assert.equal(guard.selections.length, 2);
	const outside = await realpath(f.outside);
	assert.ok(guard.selections[0].title.includes(join(outside, "same")));
	assert.ok(guard.selections[0].title.includes("> alias/same"));
	assert.ok(guard.selections[0].title.includes(">> ../outside/same"));
	assert.ok(guard.selections[1].title.includes(join(outside, "other")));
	const report = JSON.parse(buildBashHistoryExport(guard.ctx as unknown as Parameters<typeof buildBashHistoryExport>[0], {}));
	assert.equal(report.records[0].command, command);
	assert.equal(report.records[0].outcome, "allowed");
	assert.deepEqual(report.records[0].items.map(({ command }: { command: string }) => command), [
		"head input > alias/same", "wc -l >> ../outside/same > ../outside/other",
	]);
	assert.deepEqual(report.records[0].actions, [
		{ type: "allow-once", indexes: [0, 1], path: join(outside, "same") },
		{ type: "allow-once", indexes: [1], path: join(outside, "other") },
	]);
	assert.ok(report.records[0].items.every(({ decision }: { decision: string }) => decision === "allowed-rule"));
	assert.equal(await guard.delegated("pwd > ../outside/same"), null);
	assert.equal(guard.selections.length, 3, "file allow-once must not persist");
});

test("redirects use the incoming Bash directory, physical symlink traversal, and literal names", posixRedirects, async (t) => {
	const f = await fixture(t);
	const sub = join(f.cwd, "sub");
	const nested = join(f.outside, "nested");
	await Promise.all([mkdir(sub), mkdir(nested)]);
	await symlink(nested, join(f.cwd, "alias"));
	const cwd = await realpath(f.cwd);
	const outside = await realpath(f.outside);
	const analysis = await analyzeBash("cd sub > @before && pwd > 'after file'", f.cwd, true);
	assert.deepEqual(analysis.commands.flatMap(({ writeRedirects }) => writeRedirects?.map(({ target }) => target) ?? []),
		[join(cwd, "@before"), join(cwd, "sub", "after file")]);
	const guard = await f.start();
	guard.selectUsing(() => "Deny");
	assert.equal(await guard.bash("cd sub && pwd > '../@inside'"), undefined);
	assert.match((await guard.bash("cd sub && pwd | wc -l > ../../outside/conditional"))?.reason, /redirect blocked by user/);
	assert.ok(guard.selections[0].title.includes(join(outside, "conditional")));
	assert.match((await guard.bash("pwd > alias/../new"))?.reason, /redirect blocked by user/);
	assert.ok(guard.selections[1].title.includes(join(outside, "new")));
	await writeFile(join(outside, "existing"), "");
	await symlink(join(outside, "existing"), join(cwd, "file-link"));
	assert.match((await guard.bash("pwd >> file-link"))?.reason, /redirect blocked by user/);
	assert.ok(guard.selections[2].title.includes(join(outside, "existing")));
});

test("unsupported Bash redirects never offer write-path rules", posixRedirects, async (t) => {
	const f = await fixture(t);
	await symlink(join(f.outside, "missing"), join(f.cwd, "dangling"));
	await symlink("/dev/null", join(f.cwd, "device"));
	await mkdir(join(f.cwd, "directory"));
	execFileSync("mkfifo", [join(f.cwd, "pipe")]);
	const guard = await f.start();
	guard.selectUsing(() => "Deny");
	const unsupported = [
		"pwd > dangling", "pwd > device", "pwd > directory", "pwd > pipe", "pwd > missing/file", "pwd > /dev/stdout",
		"pwd > \"$TARGET\"", "pwd &> unsupported", "pwd >| unsupported", "pwd {fd}> new", "pwd > a --unsupported",
		"cd .; cd missing; pwd > unknown", "(pwd) > compound", "pwd | wc -l > after operand",
	];
	for (const command of unsupported) assert.equal((await guard.bash(command))?.block, true, command);
	assert.equal(guard.selections.length, unsupported.length);
	for (const [index, command] of unsupported.entries()) {
		const { title, options } = guard.selections[index]!;
		if (command.startsWith("cd ")) {
			assert.match(title, /Destination could not be resolved/);
			assert.deepEqual(options, ["Allow once", "Deny"]);
		} else assert.match(title, /^Allow bash command\?/);
	}
	assert.ok(!guard.entries.some((entry) => entry.customType === SESSION_RULES_ENTRY_TYPE));
});

test("raw, normalized, pipeline redirect, and Git-target denies precede every prompt", async (t) => {
	const f = await fixture(t);
	execFileSync("git", ["init", "-q", f.cwd]);
	const cwd = await realpath(f.cwd);
	const cases = [
		[{ bash: { deny: [invocation("git", "-C", ".", "status")] } }, "git -C . status > ../outside/report", /denied by/],
		[{ bash: { deny: [invocation("git", "status")] } }, "git -C . status > ../outside/report", /denied by/],
		[{ bash: { deny: [invocation("wc", "-l")] } }, "custom-tool | wc -l > ../outside/report", /denied by/],
		[{ bash: { deny: [invocation("wc", "-l")] } }, "pwd | wc -l > report 2>/dev/null", /denied by/],
		[{ bash: { deny: [invocation("git", "-C", ".", "status")] } }, "pwd | git -C . status > report", /denied by/],
		[{ bash: { deny: ["^> \\.\\./outside/report$"] } }, "custom-tool | wc -l > ../outside/report", /blocked by unsupported full-command regex denies \(session\)/],
		[{ git: { denyTargets: [{ gitDir: join(cwd, ".git"), workTree: cwd }] } }, "git status > ../outside/report", /Git target denied/],
	] as const;
	for (const [rule, command, reason] of cases) {
		const guard = await f.start([sessionEntry(rule)]);
		assert.match((await guard.bash(command))?.reason, reason, command);
		assert.equal(guard.selections.length, 0);
	}
});

test("queued Bash redirects resolve again before any automatic path approval", posixRedirects, async (t) => {
	const f = await fixture(t);
	const inside = join(f.cwd, "inside");
	const alias = join(f.cwd, "alias");
	const command = "pwd > alias/report.txt";
	await mkdir(inside);
	await symlink(inside, alias);
	const guard = await f.start([], false);
	const config = await loadConfigs(guard.ctx);
	const permission = await confirmShell(guard.ctx, command, [], [], config, undefined, async (run) => {
		await rm(alias);
		await symlink(f.outside, alias);
		return run();
	}, undefined, undefined, undefined, undefined, undefined, {
		allows: (cwd, target) => target.startsWith(`${cwd}/`),
		save: async () => assert.fail("unexpected rule save"),
	});
	assert.ok(permission?.block);
	assert.ok(permission.reason.includes(join(await realpath(f.outside), "report.txt")));
});

test("Windows Bash checks ordinary drive paths but discards to bare NUL", { skip: process.platform !== "win32" }, async (t) => {
	const f = await fixture(t);
	const guard = await f.start();
	const cwd = (await realpath(f.cwd)).replaceAll("\\", "/");
	const msysCwd = cwd.replace(/^([a-z]):\//i, (_match, drive: string) => `/${drive.toLowerCase()}/`);
	for (const command of ["pwd > report.txt", `pwd >> "${cwd}/report.txt"`, `pwd 2> "${msysCwd}/report.txt"`, "pwd > NUL", "pwd 2>>nul"]) {
		assert.equal(await guard.bash(command), undefined, command);
	}
	assert.equal(guard.selections.length, 0);
	guard.selectUsing(() => "Deny");
	assert.match((await guard.bash("pwd > ../outside/report.txt"))?.reason, /redirect blocked by user/);
	assert.match(guard.selections[0].title, /^Allow Bash redirect/);
	for (const target of ["NUL.txt", "CON", "COM1", "report.txt:stream", "/tmp/report.txt"]) {
		assert.equal((await guard.bash(`pwd > ${target}`))?.block, true, target);
		assert.match(guard.selections.at(-1)?.title ?? "", /^Allow bash command\?/);
	}
});
