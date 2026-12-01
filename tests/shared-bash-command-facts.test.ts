import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { captureBashDecision } from "../extensions/tool-guard/bash-decision-history.ts";
import { directoryDecision } from "../extensions/tool-guard/directory-policy.ts";
import { compileStoredBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { getBashParser } from "../extensions/tool-guard/tree-sitter.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

async function trackParses(t: TestContext, failingText?: string) {
	const { parser } = await getBashParser();
	assert.ok(parser);
	const parse = parser.parse.bind(parser);
	const texts: string[] = [];
	t.mock.method(parser, "parse", (source: string) => {
		texts.push(source);
		if (source === failingText) throw new Error("mock parser error");
		return parse(source);
	});
	return texts;
}

test("argument snapshots agree with standalone parsing of final analysis rows", async (t) => {
	const texts = await trackParses(t);
	const cwd = await mkdtemp(join(tmpdir(), "guard-argument-facts-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await mkdir(join(cwd, ".git", "objects"), { recursive: true });
	await mkdir(join(cwd, ".git", "refs"));
	await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
	const cases = [
		["  'to'ol 'a b' 12 docs/a.md café  ", [["'to'ol 'a b' 12 docs/a.md café", ["a b", "12", "docs/a.md", "café"]]]],
		['tool "$UNSET" ~/docs', [['tool "$UNSET" ~/docs', ['"$UNSET"', "~/docs"]]]],
		["tool *.md", [["tool *.md", undefined]]],
		["MODE=sample tool 12", [["MODE=sample tool 12", undefined]]],
		["MODE=sample", [["MODE=sample", undefined]]],
		["tool 12 | wc -l > output", [["tool 12", ["12"]], ["wc -l", ["-l"]]]],
		["tool > output", [["tool", []]], ["tool"]],
		["tool < input", [["tool < input", undefined]]],
		["tool < input > output", [["tool < input", undefined]], ["tool < input"]],
		["tool > /dev/null", [["tool > /dev/null", undefined]]],
		["git -C . log -1 --oneline", [["git log -1 --oneline", ["log", "-1", "--oneline"]]], ["git log -1 --oneline"]],
		["GIT_DIR=.git git log -1", [["git log -1", ["log", "-1"]]], ["git log -1"]],
		["ssh -p 2222 host 'tool \"a b\" | wc -l'", [["ssh -p 2222 host", ["-p", "2222", "host"]], ['tool "a b"', ["a b"]], ["wc -l", ["-l"]]],
			['tool "a b" | wc -l', "ssh -p 2222 host"]],
		["(tool 12); (tool 12)", [["tool 12", ["12"]], ["tool 12", ["12"]]], ["tool 12", "tool 12"]],
		["tool 12 >", [["tool 12", ["12"]], ["tool 12 >", undefined]], ["tool 12"]],
	] as const;
	for (const [source, expected, otherParses = []] of cases) {
		texts.length = 0;
		const analysis = await analyzeBash(source, cwd, true, {});
		assert.equal(analysis.parserAvailable, true, source);
		assert.deepEqual(analysis.commands.map(({ command }) => command), expected.map(([command]) => command), source);
		const snapshots = analysis.commands.map((item) => {
			const snapshot = item.getArgumentCommand?.();
			assert.equal(item.getArgumentCommand?.(), snapshot, item.command);
			return snapshot;
		});
		assert.deepEqual(texts, [source, ...otherParses], source);
		for (const [index, [command, values]] of expected.entries()) {
			const standalone = await parseBashArgumentCommand(command);
			assert.deepEqual(snapshots[index], standalone, command);
			assert.deepEqual(standalone?.arguments.map(({ value }) => value), values, command);
		}
	}
});

test("argument rule precedence and redirect approval remain separate in history", async (t) => {
	const texts = await trackParses(t);
	const command = 'tool "a b" 12 > output';
	const entry = { argumentPattern: { executable: "tool", arguments: [{ kind: "exact", raw: '"a b"' }, { kind: "number" }] } };
	const allow = compileStoredBashRule(entry, "session", "allow");
	const globalAllow = compileStoredBashRule(entry, "global", "allow");
	const deny = compileStoredBashRule({ bashInvocation: { executable: "tool", argv: ["a b", "12"] } }, "global", "deny");
	for (const denyRules of [[deny], []]) {
		texts.length = 0;
		const history = captureBashDecision({ toolCallId: "arguments" }, command);
		const prompts: string[] = [];
		const result = await confirmShell({ cwd: process.cwd(), hasUI: true, ui: {
			select: async (title: string) => { prompts.push(title); return "Allow once"; }, notify: () => {},
		} }, command, [allow], [], { ...config, allowRules: [globalAllow], denyRules },
		undefined, undefined, undefined, undefined, [], history, undefined, { allows: () => false, save: async () => assert.fail() });
		const denied = denyRules.length > 0;
		assert.deepEqual(texts, denied ? [command] : [command, 'tool "a b" 12']);
		assert.equal(result?.block, denied ? true : undefined);
		assert.equal(prompts.length, denied ? 0 : 1);
		if (!denied) assert.match(prompts[0]!, /Allow Bash redirect.*\n\n.*output/);
		assert.equal(history.record.outcome, denied ? "denied-rule" : "allowed");
		assert.deepEqual(history.record.items, [{ index: 0, command, decision: denied ? "denied-rule" : "allowed-rule",
			rule: denied ? { scope: "global", kind: "invocation" } : { scope: "session", kind: "arguments" } }]);
		assert.deepEqual(history.record.actions, denied ? [] : [{ type: "allow-once", indexes: [0], path: join(process.cwd(), "output") }]);
	}
});

test("a detached redirect leaves the same editor options and saved pattern", async (t) => {
	const texts = await trackParses(t);
	const command = 'tool "a b" 12 > output';
	const rules: BashRule[] = [];
	const history = captureBashDecision({ toolCallId: "save" }, command);
	const prompts = ["Save allow rule…", "Argument 2: 12  [Exact]", "Any number", "Save & allow", "Allow once"];
	const result = await confirmShell({ cwd: process.cwd(), hasUI: true, ui: {
		select: async (title: string, options: string[]) => {
			const action = prompts.shift()!;
			assert.ok(options.includes(action), `${action} not in ${options}`);
			if (action === "Save allow rule…") assert.match(title, /Approval required: no matching Bash allow rule/);
			if (action === "Allow once") assert.match(title, /Allow Bash redirect/);
			return action;
		}, notify: () => {},
	} }, command, rules, [], config,
	undefined, undefined, undefined, undefined, [], history, undefined, { allows: () => false, save: async () => assert.fail() });
	assert.equal(result, undefined);
	assert.deepEqual(prompts, []);
	assert.deepEqual(texts, [command, 'tool "a b" 12']);
	assert.deepEqual(rules.map(storedBashRule), [{ argumentPattern: { executable: "tool", arguments: [
		{ kind: "exact", raw: '"a b"' }, { kind: "number" },
	] } }]);
	assert.deepEqual(history.record.items, [{ index: 0, command, decision: "allowed-rule",
		rule: { scope: "session", kind: "arguments" }, approvalReason: "no matching Bash allow rule" }]);
	assert.deepEqual(history.record.actions, [{ type: "save-rule", scope: "session", indexes: [0] },
		{ type: "allow-once", indexes: [0], path: join(process.cwd(), "output") }]);
});

test("exact approval does not parse detached command text", async (t) => {
	const texts = await trackParses(t);
	const command = "tool 12 > output";
	const rules: BashRule[] = [];
	assert.equal(await confirmShell({ cwd: process.cwd(), hasUI: true, ui: {
		select: async () => "Allow for this session", notify: () => {},
	} }, command, rules, [], config, undefined, undefined, undefined, undefined, [], undefined, undefined,
	{ allows: () => true, save: async () => assert.fail() }), undefined);
	assert.deepEqual(rules.map(storedBashRule), [{ bashInvocation: { executable: "tool", argv: ["12"] } }]);
	assert.deepEqual(texts, [command]);
});

test("a failed fallback parse is not retried on editor reopening", async (t) => {
	const texts = await trackParses(t, "tool 12");
	const command = "tool 12 > output";
	const responses = ["Save allow rule…", "Cancel", "Save allow rule…", "Cancel", "Deny"];
	const result = await confirmShell({ cwd: process.cwd(), hasUI: true, ui: {
		select: async (title: string, actions: string[]) => {
			const action = responses.shift()!;
			assert.ok(actions.includes(action));
			if (action === "Cancel") assert.match(title, /No editable Bash arguments/);
			return action;
		}, notify: () => {},
	} }, command, [], [], config, undefined, undefined, undefined, undefined, [], undefined, undefined,
	{ allows: () => true, save: async () => assert.fail() });
	assert.equal(result?.block, true);
	assert.deepEqual(responses, []);
	assert.deepEqual(texts, [command, "tool 12"]);
});

test("an unavailable parser provides no argument snapshot", async () => {
	const state = await getBashParser();
	const parser = state.parser;
	try {
		state.parser = null;
		const source = "tool 12";
		const analysis = await analyzeBash(source);
		assert.equal(analysis.parserAvailable, false);
		assert.equal(analysis.commands[0]?.getArgumentCommand?.(), await parseBashArgumentCommand(source));
		assert.equal(analysis.commands[0]?.getArgumentCommand?.(), undefined);
	} finally {
		state.parser = parser;
	}
});

test("a policy reload reuses the item's fallback snapshot", async (t) => {
	const texts = await trackParses(t);
	const root = await realpath(await mkdtemp(join(tmpdir(), "guard-argument-reload-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	const other = join(root, "other");
	await mkdir(cwd);
	await mkdir(other);
	const command = "cd ../other && ssh host 'tool 12'";
	const rules = [
		compileStoredBashRule({ argumentPattern: { executable: "ssh", arguments: [{ kind: "regex", source: "host" }] } }, "session", "allow"),
		compileStoredBashRule({ argumentPattern: { executable: "tool", arguments: [{ kind: "number" }] } }, "session", "allow"),
	];
	let reloads = 0;
	let approved = false;
	const result = await confirmShell({ cwd, hasUI: true, ui: {
		select: async (title: string) => { assert.match(title, /Allow Bash directory access/); return "Allow directory globally"; },
		notify: () => {},
	} }, command, rules, [], config, undefined, undefined, async () => {
		reloads++;
		return { ...config, writeAllowDirectories: approved ? [{ path: other, scope: "global" }] : [] };
	}, undefined, [], undefined, undefined, undefined, {
		startupEnv: {}, directory: {
			decision: (workspace, target, active) => directoryDecision(workspace, target, active, []),
			save: async (action, path) => { assert.equal(action, "allow"); assert.equal(path, other); approved = true; },
		},
	});
	assert.equal(result, undefined);
	assert.equal(reloads, 2);
	assert.deepEqual(texts, [command, "tool 12", "ssh host"]);
});
