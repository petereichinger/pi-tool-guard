import assert from "node:assert/strict";
import test from "node:test";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { createPermissionRequestRunner } from "../extensions/tool-guard/permission-queue.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

test("PowerShell tool calls are blocked when approval UI is unavailable", async () => {
	const result = await confirmShell(
		{ hasUI: false },
		"powershell",
		"Get-ChildItem",
		[],
		[],
		config,
	);

	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /PowerShell command blocked/);
});

test("PowerShell tool calls honor command allow rules", async () => {
	const allowRules: BashRule[] = [
		{ source: "^Get-ChildItem$", regex: /^Get-ChildItem$/, scope: "session", list: "allow" },
	];
	const result = await confirmShell(
		{ hasUI: false },
		"powershell",
		"Get-ChildItem",
		allowRules,
		[],
		config,
	);

	assert.equal(result, undefined);
});

test("queued permission requests recheck rules saved by an earlier agent", async () => {
	const allowRules: BashRule[] = [];
	const runPermissionRequest = createPermissionRequestRunner();
	const selections: string[] = [];
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			select: async (title: string) => {
				selections.push(title);
				if (title.startsWith("Allow bash command?")) return "Save allow rule…";
				if (title.startsWith("Save bash allow rule scope")) return "session";
				if (title.startsWith("Save bash allow rule mode")) return "Exact command";
				throw new Error(`Unexpected selection: ${title}`);
			},
			notify: () => {},
		},
	};

	const request = () => confirmShell(
		ctx,
		"bash",
		"npm install queued-package",
		allowRules,
		[],
		config,
		undefined,
		runPermissionRequest,
		async () => config,
	);
	const [first, second] = await Promise.all([request(), request()]);

	assert.equal(first, undefined);
	assert.equal(second, undefined);
	assert.equal(selections.filter((title) => title.startsWith("Allow bash command?")).length, 1);
	assert.equal(allowRules.length, 1);
});

for (const shell of ["bash", "powershell"] as const) {
	test(`${shell} first-screen session approval saves exact pending commands`, async () => {
		const allowRules: BashRule[] = [];
		let prompts = 0;
		let changes = 0;
		const command = shell === "bash" ? "pwd; npm install foo; npm test" : "Get-Item foo; Get-Item bar";
		const ctx = {
			cwd: process.cwd(), hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					prompts++;
					return shell === "bash" ? "Allow all pending for session (exact commands)" : options[0];
				},
				notify: () => {},
			},
		};
		assert.equal(await confirmShell(ctx, shell, command, allowRules, [], config, () => changes++), undefined);
		assert.equal(prompts, 1);
		assert.equal(changes, 1);
		const expected = shell === "bash" ? ["npm install foo", "npm test"] : [command];
		assert.equal(allowRules.length, expected.length);
		for (const [index, rule] of allowRules.entries()) {
			assert.equal(rule.scope, "session");
			assert.equal(rule.list, "allow");
			assert.ok(rule.regex.test(expected[index]!));
			assert.equal(rule.regex.test(`${expected[index]} extra`), false);
		}
		assert.equal(await confirmShell(ctx, shell, command, allowRules, [], config), undefined);
		assert.equal(prompts, 1);
	});
}

test("default session approval remembers only the highlighted sub-command", async () => {
	const rules: BashRule[] = [];
	let prompts = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				assert.deepEqual(options.slice(0, 2), ["Allow for session (exact command)", "Allow once"]);
				return options[prompts++ === 0 ? 0 : 1];
			},
			notify: () => {},
		},
	}, "bash", "npm install foo; npm test", rules, [], config);
	assert.equal(result, undefined);
	assert.equal(prompts, 2);
	assert.deepEqual(rules.map((rule) => rule.source), ["^npm install foo$"]);
});

test("allow once does not remember pending commands", async () => {
	const rules: BashRule[] = [];
	let changes = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: { select: async () => "Allow once", notify: () => {} },
	}, "bash", "npm install foo; npm test", rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(rules, []);
	assert.equal(changes, 0);
});

test("argument editor saves a numeric and a path choice without broadening the rest of the command", async () => {
	const rules: BashRule[] = [];
	const script = [
		[/^Allow bash command/, "Allow with variable arguments…"],
		[/^Save Bash argument rule/, "Argument 2: 123  [Exact]"],
		[/^Argument 2:/, "Any number"],
		[/^Save Bash argument rule/, "Argument 4: docs/blabla.md  [Exact]"],
		[/^Argument 4:/, "Path pattern…"],
		[/^Save Bash argument rule/, "Save & allow"],
	] as const;
	let selected = 0;
	let edits = 0;
	let changes = 0;
	const cwd = process.cwd();
	const command = "review-tool --limit 123 -- docs/blabla.md";
	const result = await confirmShell({
		cwd, hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				const [expectedTitle, choice] = script[selected++]!;
				assert.match(title, expectedTitle);
				assert.ok(options.includes(choice), `Missing ${choice} in ${options.join(", ")}`);
				if (choice === "Save & allow") {
					assert.ok(options.includes("Argument 2: 123  [Any number]"));
					assert.ok(options.includes("Argument 4: docs/blabla.md  [docs/<anypath>.md]"));
				}
				return choice;
			},
			editor: async (title: string, prefill: string) => {
				assert.match(title, /^Edit Bash path pattern\n\nOriginal: docs\/blabla\.md/);
				assert.equal(prefill, edits++ === 0 ? "<anypath>" : "other/<anypath>.md");
				return edits === 1 ? "other/<anypath>.md" : "docs/<anypath>.md";
			},
			notify: () => {},
		},
	}, "bash", command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(selected, script.length);
	assert.equal(edits, 2);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);

	const check = (next: string, denies: BashRule[] = []) => confirmShell({ cwd, hasUI: false }, "bash", next, rules, denies, config);
	const match = "review-tool --limit 456 -- docs/subdir/topic.md";
	assert.equal(await check(match), undefined);
	for (const next of [
		"review-tool --limit x -- docs/topic.md",
		"review-tool --limit 456 -- docs/subdir/topic.txt",
		"review-tool --limit 456 -- docs/../topic.md",
		"review-tool --limit 456 -- docs/topic.md --extra",
		"review-tool --limit 456 -- docs/topic.md > output",
	]) assert.equal((await check(next))?.block, true, next);
	const denied = await check(match, [{ source: "subdir", regex: /subdir/, scope: "session", list: "deny" }]);
	assert.match(denied?.reason ?? "", /denied by/);
});

test("cancelling the argument editor returns to approval without saving a rule", async () => {
	const rules: BashRule[] = [];
	const responses = ["Allow with variable arguments…", "Cancel", "Deny"];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: { select: async (_title: string, options: string[]) => {
			const response = responses.shift()!;
			assert.ok(options.includes(response));
			return response;
		} },
	}, "bash", "gh run view 123", rules, [], config);
	assert.equal(result?.block, true);
	assert.deepEqual(responses, []);
	assert.deepEqual(rules, []);
});

test("a permission request reloads persistent rules before prompting", async () => {
	const refreshedConfig = {
		allowRules: [{ source: "^Get-Item$", regex: /^Get-Item$/, scope: "global", list: "allow" }],
		denyRules: [],
	} as unknown as LoadedConfigState;
	const result = await confirmShell(
		{ hasUI: true, ui: { select: () => { throw new Error("permission UI should not open"); } } },
		"powershell",
		"Get-Item",
		[],
		[],
		config,
		undefined,
		undefined,
		async () => refreshedConfig,
	);

	assert.equal(result, undefined);
});
