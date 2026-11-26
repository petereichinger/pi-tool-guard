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
