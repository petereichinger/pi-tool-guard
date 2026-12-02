import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { compileStoredBashRule, exactInvocationRule, matchingBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { compileBashArgumentPattern, createBashArgumentPattern, parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";
import { createPermissionRequestRunner } from "../extensions/tool-guard/permission-queue.ts";
import { bashTui, control, ctrlEnter, esc, tab, paste, enter } from "./fixtures/rule-tui.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

async function exactRule(command: string, list: "allow" | "deny" = "deny", cwd = process.cwd()) {
	const facts = (await analyzeBash(command, cwd)).commands[0]?.cliFacts;
	const entry = exactInvocationRule(facts);
	assert.ok(entry);
	return compileStoredBashRule(entry, "session", list);
}

async function listRule(command: string): Promise<BashRule> {
	const parsed = (await parseBashArgumentCommand(command))!;
	return { scope: "session", list: "allow", description: "Approved fields",
		argumentPattern: compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed))) };
}

test("list additions require explicit approval and update only the affected option", async () => {
	const rules = [await listRule("custom-tool view 12 --left a,b --right=a,b")];
	const command = "custom-tool view 12 --left a,c --right=b";
	const approvals = ["Save allow rule…", "Deny", "Save allow rule…"];
	let changes = 0;
	let editors = 0;
	const ctx = { cwd: process.cwd(), hasUI: true, mode: "tui" as const, ui: {
		...bashTui(approvals, (screen) => {
			assert.equal(changes, 0);
			const { view, press } = control(screen);
			assert.match(view(), /--left/);
			assert.match(view(), /Add:.*c/);
			if (editors++ === 0) press(esc);
			else press(ctrlEnter);
		}),
		notify: () => {},
	} };
	const run = (source: string, hasUI = false, denies: BashRule[] = []) =>
		confirmShell({ ...ctx, hasUI }, source, rules, denies, config, () => changes++);
	const before = JSON.stringify(rules);
	assert.equal((await run(command))?.block, true);
	assert.equal((await run(command, true, [await exactRule(command)]))?.block, true);
	assert.equal((await run(command, true))?.block, true);
	assert.equal(JSON.stringify(rules), before);
	assert.equal(await run(command, true), undefined);
	assert.deepEqual(approvals, []);
	assert.equal(editors, 2);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	assert.equal(rules[0]!.scope, "session");
	assert.equal(rules[0]!.description, "Approved fields");
	assert.equal(await run("custom-tool view 12 --left c,b --right=b,a"), undefined);
	assert.equal((await run("custom-tool view 12 --left c,b --right=c"))?.block, true);
});

for (const scenario of ["changed option layout", "changed operand", "ambiguous rules"] as const) {
	test(`list additions use the normal editor for ${scenario}`, async () => {
		const rules = [await listRule("custom-tool view 12 --fields a,b")];
		if (scenario === "ambiguous rules") rules.push(await listRule("custom-tool view 12 --fields a,d"));
		const before = JSON.stringify(rules);
		const approvals = ["Save allow rule…", "Deny"];
		const command = `custom-tool view ${scenario === "changed operand" ? 13 : 12} --fields a,c${scenario === "changed option layout" ? " --extra" : ""}`;
		const result = await confirmShell({ cwd: process.cwd(), hasUI: true, mode: "tui", ui: {
			...bashTui(approvals, (screen) => {
				const { view, press } = control(screen);
				assert.doesNotMatch(view(), /Update rule · Session/);
				press(esc);
			}),
			notify: () => {},
		} }, command, rules, [], config);
		assert.equal(result?.block, true);
		assert.deepEqual(approvals, []);
		assert.equal(JSON.stringify(rules), before);
	});
}

test("queued permission requests recheck rules saved by an earlier agent", async () => {
	const allowRules: BashRule[] = [];
	const runPermissionRequest = createPermissionRequestRunner();
	let prompts = 0;
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			select: async () => { prompts++; return "Allow for this session"; },
			notify: () => {},
		},
	};

	const request = () => confirmShell(
		ctx,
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
	assert.equal(prompts, 1);
	assert.equal(allowRules.length, 1);
});

test("Bash session approval saves exact commands", async () => {
	const allowRules: BashRule[] = [];
	let prompts = 0;
	let changes = 0;
	const command = "# comment\nnpm install foo; npm test";
	const ctx = {
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				prompts++;
				assert.ok(options.includes("Allow for this session"));
				return "Allow for this session";
			},
			notify: () => {},
		},
	};
	assert.equal(await confirmShell(ctx, command, allowRules, [], config, () => changes++), undefined);
	assert.equal(prompts, 2);
	assert.equal(changes, 2);
	const expected = ["npm install foo", "npm test"];
	assert.equal(allowRules.length, expected.length);
	for (const [index, rule] of allowRules.entries()) {
		assert.equal(rule.scope, "session");
		assert.equal(rule.list, "allow");
		assert.ok(rule.invocation);
		const original = (await analyzeBash(expected[index]!, process.cwd())).commands[0]!;
		const extended = (await analyzeBash(`${expected[index]} extra`, process.cwd())).commands[0]!;
		assert.ok(matchingBashRule([rule], undefined, original.cliFacts));
		assert.equal(matchingBashRule([rule], undefined, extended.cliFacts), undefined);
	}
	assert.equal(await confirmShell(ctx, command, allowRules, [], config), undefined);
	assert.equal(prompts, 2);
});

test("default session approval remembers only the highlighted sub-command", async () => {
	const rules: BashRule[] = [];
	let prompts = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				assert.deepEqual(options, ["Allow for this session", "Allow once", "Deny", "Inspect command…"]);
				return options[prompts++ === 0 ? 0 : 1];
			},
			notify: () => {},
		},
	}, "npm install foo; npm test", rules, [], config);
	assert.equal(result, undefined);
	assert.equal(prompts, 2);
	assert.deepEqual(rules.map((rule) => rule.invocation), [
		{ executable: "npm", argv: ["install", "foo"] },
	]);
});

for (const mode of ["rpc", undefined] as const) {
	test(`Bash approval in ${mode ?? "missing"} mode does not offer the rule editor`, async () => {
		const rules: BashRule[] = [];
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true, mode,
			ui: { select: async (_title: string, options: string[]) => {
				assert.deepEqual(options, ["Allow for this session", "Allow once", "Deny", "Inspect command…"]);
				return "Allow for this session";
			}, notify: () => {} },
		}, "review-tool inspect", rules, [], config);
		assert.equal(result, undefined);
		assert.deepEqual(rules[0]?.invocation, { executable: "review-tool", argv: ["inspect"] });
	});
}

test("allow once does not remember pending commands", async () => {
	const rules: BashRule[] = [];
	let changes = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: { select: async () => "Allow once", notify: () => {} },
	}, "npm install foo; npm test", rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(rules, []);
	assert.equal(changes, 0);
});

test("argument editor saves a numeric and a path choice without broadening the rest of the command", async () => {
	const rules: BashRule[] = [];
	let changes = 0;
	const cwd = process.cwd();
	const command = "review-tool --limit 123 -- docs/blabla.md";
	const result = await confirmShell({
		cwd, hasUI: true, mode: "tui",
		ui: {
			...bashTui(["Save allow rule…"], (screen) => {
				const { select, press, view } = control(screen);
				select("[Exact] 123");
				select("Any number");
				select("[Any path] docs/blabla.md");
				select("Path pattern…");
				press("\x15", "\x0b", paste("other/<anypath>.md"), enter);
				assert.match(view(), /must match/i);
				press("\x15", "\x0b", paste("docs/<anypath>.md"), enter);
				press(ctrlEnter);
			}),
			notify: () => {},
		},
	}, command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);

	const check = (next: string, denies: BashRule[] = []) => confirmShell({ cwd, hasUI: false }, next, rules, denies, config);
	const match = "review-tool --limit 456 -- docs/subdir/topic.md";
	assert.equal(await check(match), undefined);
	for (const next of [
		"review-tool --limit x -- docs/topic.md",
		"review-tool --limit 456 -- docs/subdir/topic.txt",
		"review-tool --limit 456 -- docs/../topic.md",
		"review-tool --limit 456 -- docs/topic.md --extra",
		"review-tool --limit 456 -- docs/topic.md > output",
	]) assert.equal((await check(next))?.block, true, next);
	const denied = await check(match, [await exactRule(match, "deny", cwd)]);
	assert.match(denied?.reason ?? "", /denied by/);
});

test("cancelling the argument editor returns to approval without saving a rule", async () => {
	const rules: BashRule[] = [];
	const approvals = ["Save allow rule…", "Deny"];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true, mode: "tui",
		ui: { ...bashTui(approvals, (screen) => control(screen).press(esc)) },
	}, "gh run view 123", rules, [], config);
	assert.equal(result?.block, true);
	assert.deepEqual(approvals, []);
	assert.deepEqual(rules, []);
});

test("custom argument regex fixes the executable and surrounding parsed arguments", async () => {
	const rules: BashRule[] = [];
	const command = 'review-tool inspect "--run-id=123" "release notes" --json';
	let changes = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true, mode: "tui",
		ui: {
			...bashTui(["Save allow rule…"], (screen) => {
				const { select, press } = control(screen);
				select('[Exact] "--run-id=123"');
				select("Custom regex…");
				press("\x15", "\x0b", paste("--run-id=[0-9]+"), enter, ctrlEnter);
			}),
			notify: () => {},
		},
	}, command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	assert.ok(rules[0]!.argumentPattern);
	assert.equal(rules[0]!.regex, undefined);
	const check = (next: string) =>
		confirmShell({ cwd: process.cwd(), hasUI: false }, next, rules, [], config);
	assert.equal(await check('review-tool inspect --run-id=456 "release notes" --json'), undefined);
	assert.equal(await check(`review-tool inspect '--run-id=789' "release notes" --json`), undefined);
	for (const next of [
		'other-tool inspect --run-id=456 "release notes" --json',
		'review-tool delete --run-id=456 "release notes" --json',
		'review-tool inspect --run-id=456 "other notes" --json',
		`review-tool inspect --run-id=456 'release notes' --json`,
		'review-tool inspect --run-id=456 release notes --json',
		'review-tool inspect --run-id=abc "release notes" --json',
		'review-tool inspect --run-id=456suffix "release notes" --json',
		'review-tool inspect prefix--run-id=456 "release notes" --json',
		'review-tool inspect --run-id=456 "release notes" --yaml',
		'review-tool inspect --run-id=456 "release notes" --json --extra',
		'review-tool inspect --run-id=456 "release notes" --json > output',
		'review-tool inspect "--run-id=$RUN_ID" "release notes" --json',
		'review-tool inspect --run-id=$(echo 456) "release notes" --json',
	]) assert.equal((await check(next))?.block, true, next);
});

for (const expansion of ['"$tmp"', '"${tmp}"']) {
	test(`argument editor matches literals and the shell spelling of ${expansion}`, async () => {
		const rules: BashRule[] = [];
		const command = `review-tool -n '^alpha$' ${expansion}`;
		const literalRegex = String.raw`\^(?:alpha|beta)\$`;
		const expansionRegex = String.raw`"\$.*"`;
		let changes = 0;
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true, mode: "tui",
			ui: {
				...bashTui(["Save allow rule…"], (screen) => {
					const { select, press } = control(screen);
					select("[Exact] '^alpha$'");
					select("Custom regex…");
					press("\x15", "\x0b", paste(literalRegex), enter);
					select(`[Exact] ${expansion}`);
					select("Custom regex…");
					press("\x15", "\x0b", paste(expansionRegex), enter, ctrlEnter);
				}),
				notify: () => {},
			},
		}, command, rules, [], config, () => changes++);
		assert.equal(result, undefined);
		assert.equal(changes, 1);
		assert.equal(rules.length, 1);
		assert.ok(rules[0]!.argumentPattern);
		assert.equal(rules[0]!.regex, undefined);

		const check = (next: string) => confirmShell({ cwd: process.cwd(), hasUI: false }, next, rules, [], config);
		for (const next of [command, `review-tool -n '^beta$' "$other"`, `review-tool -n '^beta$' "\${other}"`]) {
			assert.equal(await check(next), undefined, next);
		}
		for (const next of [
			`other-tool -n '^alpha$' ${expansion}`,
			`review-tool -i '^alpha$' ${expansion}`,
			`review-tool -n '^gamma$' ${expansion}`,
			`review-tool -n '^alphasuffix$' ${expansion}`,
			`review-tool -n '^alpha$' ${expansion} --extra`,
			`review-tool -n '^alpha$' ${expansion} > output`,
			`review-tool -n '^alpha$' $tmp`,
			`review-tool -n '^alpha$' \${tmp}`,
			`review-tool -n '^alpha$' '$tmp'`,
			`review-tool -n '^alpha$' "resolved-value"`,
			`review-tool -n '^alpha$' "$(echo tmp)"`,
			"review-tool -n '^alpha$' \"`echo tmp`\"",
			`review-tool -n '^alpha$' "$tmp/suffix"`,
			`review-tool -n '^alpha$' "\${tmp:-fallback}"`,
			`review-tool -n '^alpha$' "$1"`,
		]) assert.equal((await check(next))?.block, true, next);
	});
}

test("whole-command regex creation is not offered", async () => {
	const rules: BashRule[] = [];
	assert.equal(await confirmShell({
		cwd: process.cwd(), hasUI: true, mode: "tui",
		ui: {
			...bashTui(["Save allow rule…"], (screen) => {
				const { select, rows, press } = control(screen);
				select("Advanced…");
				assert.equal(rows().some((option) => /full-command regex/i.test(option)), false);
				press(esc, ctrlEnter);
			}),
			notify: () => {},
		},
	}, "review-tool inspect", rules, [], config), undefined);
	assert.deepEqual(rules[0]?.invocation, { executable: "review-tool", argv: ["inspect"] });
});

for (const command of ["review-tool inspect", "review-tool inspect; review-tool update"]) {
	test(`session saves roll back when persistence fails: ${command}`, async () => {
		const previous: BashRule = { scope: "session", list: "allow", invocation: { executable: "other-tool", argv: [] } };
		const rules = [previous];
		let changes = 0;
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true,
			ui: { select: async () => "Allow for this session", notify: () => {} },
		}, command, rules, [], config, () => {
			if (++changes === 1) throw new Error("Session storage failed");
		});
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /Session storage failed/);
		assert.deepEqual(rules, [previous]);
		assert.equal(changes, 2);
	});
}

test("an unsavable highlighted command defaults to Allow once and saves no rules", async () => {
	const rules: BashRule[] = [];
	let changes = 0;
	assert.equal(await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				assert.deepEqual(options, ["Allow once", "Deny", "Inspect command…"]);
				return options[0];
			},
			notify: () => {},
		},
	}, "ENV=value review-tool update; review-tool inspect", rules, [], config, () => changes++), undefined);
	assert.deepEqual(rules, []);
	assert.equal(changes, 0);
});

test("session invocation approval ignores quote spelling and literal stderr duplication", async () => {
	const rules: BashRule[] = [];
	let prompts = 0;
	const ctx = { cwd: process.cwd(), hasUI: true, ui: {
		select: async () => { prompts++; return "Allow for this session"; }, notify: () => {},
	} };
	assert.equal(await confirmShell(ctx, "npm test", rules, [], config), undefined);
	assert.equal(await confirmShell({ ...ctx, hasUI: false }, 'npm "test" 2>&1', rules, [], config), undefined);
	assert.equal((await confirmShell({ ...ctx, hasUI: false }, "npm test -- extra", rules, [], config))?.block, true);
	assert.equal((await confirmShell({ ...ctx, hasUI: false }, "npm test 2>&3", rules, [], config))?.block, true);
	assert.equal(prompts, 1);
	assert.deepEqual(rules[0]?.invocation, { executable: "npm", argv: ["test"] });
});

test("session invocation approval leaves output redirects for separate file approval", async () => {
	const rules: BashRule[] = [];
	let prompts = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				if (++prompts === 1) {
					assert.match(title, /File redirects are checked separately/);
					assert.equal(options[0], "Allow for this session");
					return options[0];
				}
				assert.ok(options.includes("Deny"));
				return "Deny";
			},
			notify: () => {},
		},
	}, "review-tool inspect > guard-redirect-test.txt", rules, [], config,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined,
		{ allows: () => false, save: async () => { assert.fail("File permission must not be saved"); } });
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /Bash redirect blocked by user/);
	assert.equal(prompts, 2);
	assert.deepEqual(rules[0]?.invocation, { executable: "review-tool", argv: ["inspect"] });
});

test("an unsupported persistent exact save blocks instead of allowing once", async () => {
	const rules: BashRule[] = [];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true, mode: "tui",
		ui: {
			...bashTui(["Save allow rule…"], (screen) => control(screen).press(tab, enter)),
			notify: () => {},
		},
	}, "ENV=value review-tool inspect", rules, [], config);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /cannot be safely saved/);
	assert.deepEqual(rules, []);
});

test("a permission request reloads persistent rules before prompting", async () => {
	const refreshedConfig = {
		...config,
		allowRules: [{ invocation: { executable: "reload-tool", argv: ["inspect"] }, scope: "global", list: "allow" }],
		denyRules: [],
	} as unknown as LoadedConfigState;
	const result = await confirmShell(
		{ cwd: process.cwd(), hasUI: true, ui: { select: () => { throw new Error("permission UI should not open"); } } },
		"reload-tool inspect",
		[],
		[],
		config,
		undefined,
		undefined,
		async () => refreshedConfig,
	);

	assert.equal(result, undefined);
});
