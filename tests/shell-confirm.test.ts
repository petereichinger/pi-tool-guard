import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { compileStoredBashRule, exactInvocationRule, matchingBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { compileBashArgumentPattern, createBashArgumentPattern, parseBashArgumentCommand, type BashArgumentChoice } from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";
import { createPermissionRequestRunner } from "../extensions/tool-guard/permission-queue.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

async function exactRule(command: string, list: "allow" | "deny" = "deny", cwd = process.cwd()) {
	const facts = (await analyzeBash(command, cwd)).commands[0]?.cliFacts;
	const entry = exactInvocationRule(facts);
	assert.ok(entry);
	return compileStoredBashRule(entry, "session", list);
}

function savedArgumentPattern(rule: BashRule) {
	assert.ok(rule.argumentPattern && "pattern" in rule.argumentPattern);
	return rule.argumentPattern.pattern;
}

test("recognized field sets update one session rule only after explicit approval", async () => {
	const rules: BashRule[] = [];
	const prompts: { title: string; options: string[] }[] = [];
	let action = "Save allow rule…";
	let changes = 0;
	let cancelledEditor = false;
	const ctx = { cwd: process.cwd(), hasUI: true, ui: {
		select: async (title: string, options: string[]) => {
			prompts.push({ title, options });
			if (title.startsWith("Save Bash allow rule")) {
				if (action === "Deny") { cancelledEditor = true; return "Cancel"; }
				return action === "Save allow rule…" ? "Save & allow" : action;
			}
			if (cancelledEditor) { cancelledEditor = false; return "Deny"; }
			return "Save allow rule…";
		},
		notify: () => {},
	} };
	const run = (args: string, denies: BashRule[] = []) => confirmShell(ctx, `gh pr view 13310 ${args}`, rules, denies, config, () => { changes++; });
	assert.equal(await run("--json isDraft,headRefOid,state --jq '{state,isDraft}'"), undefined);
	assert.equal(rules.length, 1);
	assert.equal(changes, 1);
	assert.equal(prompts.length, 2);
	rules[0]!.description = "Approved PR fields";
	assert.equal(await run("--json state,isDraft --jq '{isDraft,state}'"), undefined);
	assert.equal(prompts.length, 2);
	const changed = "--json title,state --jq '{state,title}'";
	action = "Deny";
	assert.equal((await run(changed))?.block, true);
	assert.deepEqual(prompts.at(-3)?.options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny", "Inspect command…"]);
	assert.ok(prompts.at(-2)?.options.includes("Update rule · Session"));
	assert.ok(prompts.at(-2)?.options.includes("Scope: session"));
	assert.equal(prompts.at(-2)?.options.some((option) => /Save & allow|Save as new rule|Advanced|Allow all pending|Allow and update/.test(option)), false);
	assert.match(prompts.at(-2)?.title ?? "", /--json: add title\n--jq: add title/);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	action = "Update rule · Session";
	const deny = await exactRule(`gh pr view 13310 ${changed}`);
	assert.equal((await run(changed, [deny]))?.block, true);
	assert.equal(prompts.length, 5);
	assert.equal(await run(changed), undefined);
	assert.equal(changes, 2);
	assert.equal(rules.length, 1);
	assert.equal(rules[0]!.scope, "session");
	assert.equal(rules[0]!.description, "Approved PR fields");
	assert.equal(await run("--json isDraft,headRefOid,state --jq '{state,isDraft}'"), undefined);
	assert.equal(await run("--json headRefOid,title --jq '{title}'"), undefined);
	assert.equal(prompts.length, 7);
	action = "Deny";
	assert.equal((await run("--json headRefOid,title --jq '{headRefOid}'"))?.block, true);
	assert.match(prompts.at(-2)?.title ?? "", /--jq: add headRefOid/);
	assert.doesNotMatch(prompts.at(-2)?.title ?? "", /--json: add/);
});

for (const scenario of ["changed option layout", "ambiguous rules", "ambiguous similar rules"] as const) {
	test(`set additions use the normal editor for ${scenario}`, async () => {
		const parsed = (await parseBashArgumentCommand("gh pr view 13310 --json state"))!;
		const pattern = createBashArgumentPattern(parsed, suggestArgumentSets(parsed));
		const rules: BashRule[] = [{ scope: "session", list: "allow", description: "Keep this rule", argumentPattern: compileBashArgumentPattern(pattern) }];
		if (scenario === "ambiguous rules") rules.push({ ...rules[0]! });
		if (scenario === "ambiguous similar rules") {
			const other = { ...pattern, arguments: [...pattern.arguments] };
			other.arguments[2] = { kind: "exact", raw: "13312" };
			rules.push({ scope: "session", list: "allow", argumentPattern: compileBashArgumentPattern(other) });
		}
		const before = JSON.stringify(rules);
		let prompts = 0;
		let changes = 0;
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					prompts++;
					if (prompts === 1) return "Save allow rule…";
					if (prompts === 2) {
						assert.ok(options.includes("Save & allow"));
						assert.equal(options.some((option) => /full-command regex/i.test(option)), false);
						assert.equal(options.some((label) => /Update rule|Move and update rule/.test(label)), false);
						return "Cancel";
					}
					assert.equal(prompts, 3);
					return "Deny";
				},
				notify: () => {},
			},
		}, `gh pr view ${scenario === "ambiguous similar rules" ? "13311" : "13310"} --json state,title${scenario === "changed option layout" ? " --comments" : ""}`, rules, [], config, () => changes++);
		assert.equal(result?.block, true);
		assert.equal(prompts, 3);
		assert.equal(changes, 0);
		assert.equal(JSON.stringify(rules), before);
	});
}

test("edited set update persists the changed numeric condition through real confirmation", async () => {
	const parsed = (await parseBashArgumentCommand("gh pr view 13310 --json state,body --repo org/repo --jq '{state}'"))!;
	const pattern = createBashArgumentPattern(parsed, new Map<number, BashArgumentChoice>([
		...suggestArgumentSets(parsed),
		[6, { kind: "regex", source: "org/[a-z]+" } as const],
	]));
	const rules: BashRule[] = [{ scope: "session", list: "allow", description: "Approved PR fields", argumentPattern: compileBashArgumentPattern(pattern) }];
	const before = structuredClone(pattern);
	const responses = ["Save allow rule…", "Argument 3: 13310  [Exact]", "Any number", "Update rule · Session"];
	let changes = 0;
	const command = "gh pr view 13310 --json state,title --repo org/repo --jq '{state}'";
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				const response = responses.shift()!;
				assert.ok(options.includes(response), `${response} not in ${options}`);
				assert.equal(changes, 0);
				assert.deepEqual(savedArgumentPattern(rules[0]!), before);
				if (response === "Update rule · Session") assert.ok(options.includes("Argument 3: 13310  [Any number]"));
				return response;
			},
			notify: () => {},
		},
	}, command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(responses, []);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	assert.equal(rules[0]!.description, "Approved PR fields");
	const saved = savedArgumentPattern(rules[0]!);
	assert.deepEqual(saved.arguments[2], { kind: "number" });
	assert.deepEqual(saved.arguments.slice(5), before.arguments.slice(5));
	const check = (next: string, denies: BashRule[] = []) => confirmShell({ cwd: process.cwd(), hasUI: false }, next, rules, denies, config);
	for (const next of [
		"gh pr view 999 --json body,title --repo org/other --jq '{state}'",
		"gh pr view 13310 --json state,body --repo org/repo --jq '{state}'",
	]) assert.equal(await check(next), undefined, next);
	for (const next of [
		"gh pr view text --json title --repo org/repo --jq '{state}'",
		"gh pr view 999 --json title --repo other/repo --jq '{state}'",
		"gh pr view 999 --json title --repo org/repo --jq '{title}'",
		"gh pr view 999 --json unknown --repo org/repo --jq '{state}'",
	]) assert.equal((await check(next))?.block, true, next);
	assert.equal((await check(command, [await exactRule(command)]))?.block, true);
});

test("similar PR rules require review and an explicit numeric edit before updating in place", async () => {
	const parsed = (await parseBashArgumentCommand("gh pr view 13310 --json state --jq '{state}'"))!;
	const pattern = createBashArgumentPattern(parsed, suggestArgumentSets(parsed));
	const rules: BashRule[] = [{ scope: "session", list: "allow", argumentPattern: compileBashArgumentPattern(pattern) }];
	const responses = ["Save allow rule…", "Review existing rule…", "Argument 3: 13311  [Exact]", "Any number", "Update rule · Session"];
	let changes = 0;
	const result = await confirmShell({ cwd: process.cwd(), hasUI: true, ui: {
		select: async (title: string, options: string[]) => {
			assert.equal(changes, 0);
			assert.deepEqual(savedArgumentPattern(rules[0]!), pattern);
			const response = responses.shift()!;
			assert.ok(options.includes(response), `${response} not in ${options}`);
			if (response === "Review existing rule…") assert.match(title, /PR number: 13310 → 13311/);
			if (response === "Argument 3: 13311  [Exact]") {
				assert.ok(!options.includes("Update rule · Session"));
				assert.match(title, /--json: add title\n--jq: add title/);
			}
			return response;
		},
		notify: () => {},
	} }, "gh pr view 13311 --json state,title --jq '{state,title}'", rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(changes, 1);
	assert.deepEqual(responses, []);
	assert.equal(rules.length, 1);
	assert.deepEqual(savedArgumentPattern(rules[0]!).arguments[2], { kind: "number" });
	assert.equal(await confirmShell({ cwd: process.cwd(), hasUI: false }, "gh pr view 13312 --json title --jq '{state,title}'", rules, [], config), undefined);
});

test("set additions cannot update a rule without approval UI", async () => {
	const parsed = (await parseBashArgumentCommand("gh pr view 13310 --json state"))!;
	const rules: BashRule[] = [{
		scope: "session", list: "allow",
		argumentPattern: compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed))),
	}];
	const before = JSON.stringify(rules);
	let changes = 0;
	const result = await confirmShell({ cwd: process.cwd(), hasUI: false }, "gh pr view 13310 --json state,title", rules, [], config, () => changes++);
	assert.equal(result?.block, true);
	assert.equal(changes, 0);
	assert.equal(JSON.stringify(rules), before);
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
				if (title.startsWith("Save Bash allow rule")) return "Save & allow";
				throw new Error(`Unexpected selection: ${title}`);
			},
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
	assert.equal(selections.filter((title) => title.startsWith("Allow bash command?")).length, 1);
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
				if (prompts === 1) assert.deepEqual(options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny", "Inspect command…"]);
				return prompts === 1 ? "Save allow rule…" : "Allow all pending for this session (exact commands)";
			},
			notify: () => {},
		},
	};
	assert.equal(await confirmShell(ctx, command, allowRules, [], config, () => changes++), undefined);
	assert.equal(prompts, 2);
	assert.equal(changes, 1);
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
				assert.deepEqual(options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny", "Inspect command…"]);
				return options[prompts++ === 0 ? 0 : 2];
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
	const script = [
		[/^Allow bash command/, "Save allow rule…"],
		[/^Save Bash allow rule/, "Argument 2: 123  [Exact]"],
		[/^Argument 2:/, "Any number"],
		[/^Save Bash allow rule/, "Argument 4: docs/blabla.md  [Exact]"],
		[/^Argument 4:/, "Path pattern…"],
		[/^Save Bash allow rule/, "Save & allow"],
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
	}, command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(selected, script.length);
	assert.equal(edits, 2);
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
	const responses = ["Save allow rule…", "Cancel", "Deny"];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: { select: async (_title: string, options: string[]) => {
			const response = responses.shift()!;
			assert.ok(options.includes(response));
			return response;
		} },
	}, "gh run view 123", rules, [], config);
	assert.equal(result?.block, true);
	assert.deepEqual(responses, []);
	assert.deepEqual(rules, []);
});

test("custom argument regex fixes the executable and surrounding parsed arguments", async () => {
	const rules: BashRule[] = [];
	const command = 'review-tool inspect "--run-id=123" "release notes" --json';
	const responses = ["Save allow rule…", 'Argument 2: "--run-id=123"  [Exact]', "Custom regex…", "Save & allow"];
	let changes = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				if (title.startsWith("Save Bash allow rule")) {
					assert.match(title, /Executable: review-tool \(fixed\)/);
					assert.ok(options.includes('Argument 3: "release notes"  [Exact]'));
					assert.equal(options.some((option) => option.startsWith("Argument 5:")), false);
				}
				if (title.startsWith("Argument 2:")) assert.deepEqual(options, ["Exact", "Custom regex…", "Back"]);
				const response = responses.shift()!;
				assert.ok(options.includes(response), `${response} not in ${options}`);
				return response;
			},
			editor: async (title: string, prefill: string) => {
				assert.match(title, /^Custom regex · Argument 2\n\nOriginal: --run-id=123/);
				assert.match(title, /Matches the entire argument value/);
				assert.equal(prefill, "--run-id=123");
				return "--run-id=[0-9]+";
			},
			notify: () => {},
		},
	}, command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(responses, []);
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
		const responses = [
			"Save allow rule…",
			"Argument 2: '^alpha$'  [Exact]", "Custom regex…",
			`Argument 3: ${expansion}  [Exact]`, "Custom regex…",
			"Save & allow",
		];
		let edits = 0;
		let changes = 0;
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true,
			ui: {
				select: async (title: string, options: string[]) => {
					if (title.startsWith("Save Bash allow rule")) {
						assert.match(title, /Executable: review-tool \(fixed\)/);
						assert.ok(options.includes("Argument 1: -n  [Exact]"));
						assert.equal(options.some((option) => option.startsWith("Argument 4:")), false);
					}
					if (title.startsWith("Argument 2:") || title.startsWith("Argument 3:")) {
						assert.deepEqual(options, ["Exact", "Custom regex…", "Back"]);
					}
					const response = responses.shift()!;
					assert.ok(options.includes(response), `${response} not in ${options}`);
					if (response === "Save & allow") {
						assert.ok(options.includes(`Argument 2: '^alpha$'  [Regex: /${literalRegex}/]`));
						assert.ok(options.includes(`Argument 3: ${expansion}  [Expansion regex: /${expansionRegex}/]`));
					}
					return response;
				},
				editor: async (title: string, prefill: string) => {
					if (edits++ === 0) {
						assert.match(title, /^Custom regex · Argument 2\n\nOriginal: \^alpha\$/);
						assert.match(title, /Matches the entire argument value/);
						assert.equal(prefill, String.raw`\^alpha\$`);
						return literalRegex;
					}
					assert.match(title, /^Custom regex · Argument 3/);
					assert.ok(title.includes(`Original: ${expansion}`));
					assert.match(title, /shell spelling/i);
					assert.ok(new RegExp(`^(?:${prefill})$`).test(expansion));
					return expansionRegex;
				},
				notify: () => {},
			},
		}, command, rules, [], config, () => changes++);
		assert.equal(result, undefined);
		assert.deepEqual(responses, []);
		assert.equal(edits, 2);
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
	const responses = ["Save allow rule…", "Save & allow"];
	assert.equal(await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				assert.equal(options.some((option) => /full-command regex/i.test(option)), false);
				const response = responses.shift()!;
				assert.ok(options.includes(response));
				return response;
			},
			editor: async () => { assert.fail("Exact approval must not open a regex editor"); },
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
				assert.deepEqual(options, ["Allow once", "Save allow rule…", "Deny", "Inspect command…"]);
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
	const responses = ["Save allow rule…", "Scope: session", "global", "Save & allow"];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				const response = responses.shift()!;
				assert.ok(options.includes(response));
				return response;
			},
			notify: () => {},
		},
	}, "ENV=value review-tool inspect", rules, [], config);
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /cannot be safely saved/);
	assert.deepEqual(rules, []);
	assert.deepEqual(responses, []);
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
