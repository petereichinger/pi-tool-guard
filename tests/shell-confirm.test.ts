import assert from "node:assert/strict";
import test from "node:test";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { compileBashArgumentPattern, createBashArgumentPattern, parseBashArgumentCommand, type BashArgumentChoice } from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";
import { createPermissionRequestRunner } from "../extensions/tool-guard/permission-queue.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;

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
	const run = (args: string, denies: BashRule[] = []) => confirmShell(ctx, "bash", `gh pr view 13310 ${args}`, rules, denies, config, () => { changes++; });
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
	assert.deepEqual(prompts.at(-3)?.options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny"]);
	assert.ok(prompts.at(-2)?.options.includes("Update rule · Session"));
	assert.ok(prompts.at(-2)?.options.includes("Scope: session"));
	assert.equal(prompts.at(-2)?.options.some((option) => /Save & allow|Save as new rule|Advanced|Allow all pending|Allow and update/.test(option)), false);
	assert.match(prompts.at(-2)?.title ?? "", /--json: add title\n--jq: add title/);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	action = "Update rule · Session";
	const deny: BashRule = { scope: "session", list: "deny", source: "title", regex: /title/ };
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
						assert.ok(options.includes("Advanced: Full-command regex…"));
						assert.equal(options.some((label) => /Update rule|Move and update rule/.test(label)), false);
						return "Cancel";
					}
					assert.equal(prompts, 3);
					return "Deny";
				},
				notify: () => {},
			},
		}, "bash", `gh pr view ${scenario === "ambiguous similar rules" ? "13311" : "13310"} --json state,title${scenario === "changed option layout" ? " --comments" : ""}`, rules, [], config, () => changes++);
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
	}, "bash", command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(responses, []);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	assert.equal(rules[0]!.description, "Approved PR fields");
	const saved = savedArgumentPattern(rules[0]!);
	assert.deepEqual(saved.arguments[2], { kind: "number" });
	assert.deepEqual(saved.arguments.slice(5), before.arguments.slice(5));
	const check = (next: string, denies: BashRule[] = []) => confirmShell({ cwd: process.cwd(), hasUI: false }, "bash", next, rules, denies, config);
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
	assert.equal((await check(command, [{ scope: "session", list: "deny", source: "title", regex: /title/ }]))?.block, true);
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
	} }, "bash", "gh pr view 13311 --json state,title --jq '{state,title}'", rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.equal(changes, 1);
	assert.deepEqual(responses, []);
	assert.equal(rules.length, 1);
	assert.deepEqual(savedArgumentPattern(rules[0]!).arguments[2], { kind: "number" });
	assert.equal(await confirmShell({ cwd: process.cwd(), hasUI: false }, "bash", "gh pr view 13312 --json title --jq '{state,title}'", rules, [], config), undefined);
});

test("set additions cannot update a rule without approval UI", async () => {
	const parsed = (await parseBashArgumentCommand("gh pr view 13310 --json state"))!;
	const rules: BashRule[] = [{
		scope: "session", list: "allow",
		argumentPattern: compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed))),
	}];
	const before = JSON.stringify(rules);
	let changes = 0;
	const result = await confirmShell({ cwd: process.cwd(), hasUI: false }, "bash", "gh pr view 13310 --json state,title", rules, [], config, () => changes++);
	assert.equal(result?.block, true);
	assert.equal(changes, 0);
	assert.equal(JSON.stringify(rules), before);
});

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
				if (title.startsWith("Save Bash allow rule")) return "Save & allow";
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
	test(`${shell} session approval saves exact commands`, async () => {
		const allowRules: BashRule[] = [];
		let prompts = 0;
		let changes = 0;
		const command = shell === "bash" ? "echo ready; npm install foo; npm test" : "Get-Item foo; Get-Item bar";
		const ctx = {
			cwd: process.cwd(), hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					prompts++;
					if (prompts === 1) assert.deepEqual(options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny"]);
					return shell === "bash"
						? prompts === 1 ? "Save allow rule…" : "Allow all pending for this session (exact commands)"
						: options[0];
				},
				notify: () => {},
			},
		};
		assert.equal(await confirmShell(ctx, shell, command, allowRules, [], config, () => changes++), undefined);
		assert.equal(prompts, shell === "bash" ? 2 : 1);
		assert.equal(changes, 1);
		const expected = shell === "bash" ? ["npm install foo", "npm test"] : [command];
		assert.equal(allowRules.length, expected.length);
		for (const [index, rule] of allowRules.entries()) {
			assert.equal(rule.scope, "session");
			assert.equal(rule.list, "allow");
			assert.ok(rule.regex);
			assert.ok(rule.regex.test(expected[index]!));
			assert.equal(rule.regex.test(`${expected[index]} extra`), false);
		}
		assert.equal(await confirmShell(ctx, shell, command, allowRules, [], config), undefined);
		assert.equal(prompts, shell === "bash" ? 2 : 1);
	});
}

test("default session approval remembers only the highlighted sub-command", async () => {
	const rules: BashRule[] = [];
	let prompts = 0;
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				assert.deepEqual(options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny"]);
				return options[prompts++ === 0 ? 0 : 2];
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
	const responses = ["Save allow rule…", "Cancel", "Deny"];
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
	}, "bash", command, rules, [], config, () => changes++);
	assert.equal(result, undefined);
	assert.deepEqual(responses, []);
	assert.equal(changes, 1);
	assert.equal(rules.length, 1);
	assert.ok(rules[0]!.argumentPattern);
	assert.equal(rules[0]!.regex, undefined);
	const check = (next: string, shell: "bash" | "powershell" = "bash") =>
		confirmShell({ cwd: process.cwd(), hasUI: false }, shell, next, rules, [], config);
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
	assert.equal((await check(command, "powershell"))?.block, true);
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
		}, "bash", command, rules, [], config, () => changes++);
		assert.equal(result, undefined);
		assert.deepEqual(responses, []);
		assert.equal(edits, 2);
		assert.equal(changes, 1);
		assert.equal(rules.length, 1);
		assert.ok(rules[0]!.argumentPattern);
		assert.equal(rules[0]!.regex, undefined);

		const check = (next: string) => confirmShell({ cwd: process.cwd(), hasUI: false }, "bash", next, rules, [], config);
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

for (const save of [false, true]) {
	test(`advanced full-command regex is ${save ? "committed only by Save & allow" : "discarded on cancel"}`, async () => {
		const rules: BashRule[] = [];
		let changes = 0;
		let edited = false;
		const responses = ["Save allow rule…", "Advanced: Full-command regex…", ...(save ? ["Save & allow"] : ["Cancel", "Deny"])];
		const result = await confirmShell({
			cwd: process.cwd(), hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					assert.deepEqual(rules, []);
					assert.equal(changes, 0);
					const response = responses.shift()!;
					assert.ok(options.includes(response));
					if (edited && response !== "Deny") assert.ok(options.includes("Full-command regex: /^review-tool .+$/"));
					return response;
				},
				editor: async (title: string, prefill: string) => {
					assert.match(title, /^Bash full-command regex\n\nCommand: review-tool inspect$/);
					assert.equal(prefill, "^review-tool inspect$");
					edited = true;
					return "^review-tool .+$";
				},
				notify: () => {},
			},
		}, "bash", "review-tool inspect", rules, [], config, () => changes++);
		assert.equal(edited, true);
		assert.deepEqual(responses, []);
		assert.equal(result?.block, save ? undefined : true);
		assert.equal(changes, save ? 1 : 0);
		assert.equal(rules.length, save ? 1 : 0);
		if (save) {
			assert.ok(rules[0]!.regex);
			assert.equal(rules[0]!.source, "^review-tool .+$");
		}
	});
}

test("PowerShell save menu cannot create structured argument rules", async () => {
	const rules: BashRule[] = [];
	const responses = ["Save allow rule…", "Save & allow"];
	const result = await confirmShell({
		cwd: process.cwd(), hasUI: true,
		ui: {
			select: async (title: string, options: string[]) => {
				if (title.startsWith("Save PowerShell allow rule")) {
					assert.deepEqual(options, ["Scope: session", "Save & allow", "Advanced: Full-command regex…", "Cancel"]);
					assert.match(title, /No editable Bash arguments/);
				}
				const response = responses.shift()!;
				assert.ok(options.includes(response));
				return response;
			},
			notify: () => {},
		},
	}, "powershell", "review-tool --run-id=123", rules, [], config);
	assert.equal(result, undefined);
	assert.deepEqual(responses, []);
	assert.equal(rules.length, 1);
	assert.ok(rules[0]!.regex);
	assert.equal(rules[0]!.argumentPattern, undefined);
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
