import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileBashArgumentPattern, createBashArgumentPattern, matchesBashArgumentPattern, parseBashArgumentCommand, type BashArgumentChoice } from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";
import { editShellAllowRuleTui } from "../extensions/tool-guard/shell-rule-tui.ts";
import { editShellAllowRule } from "../extensions/tool-guard/shell-rule-ui.ts";
import { editWriteAllowRuleTui } from "../extensions/tool-guard/write-rule-tui.ts";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { selectBashDecision } from "../extensions/tool-guard/ui.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

type Custom = ExtensionContext["ui"]["custom"];
type Screen = Awaited<ReturnType<Parameters<Custom>[0]>>;

function customUI(use: (screen: Screen, isClosed: () => boolean) => void, fg = (_color: string, text: string) => text, message = "Review shell allow rule"): Pick<ExtensionContext["ui"], "custom"> {
	return {
		async custom(factory, options) {
			assert.deepEqual(options?.blocked, { kind: "permission", message });
			const { promise, resolve } = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
			let closed = false;
			const screen = await factory({ terminal: { rows: 24 }, requestRender() {} } as any, { fg } as any, getKeybindings() as any, (result) => {
				closed = true;
				resolve(result);
			});
			use(screen, () => closed);
			assert.ok(closed, "The test should close the rule editor");
			return promise;
		},
	};
}

const down = "\x1b[B";
const up = "\x1b[A";
const enter = "\r";
const ctrlEnter = "\x1b[13;5u";
const tab = "\t";
const backTab = "\x1b[Z";
const esc = "\x1b";
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const right = "\x1b[C";
const left = "\x1b[D";
const pageDown = "\x1b[6~";

function bashApprovalWithEditor(
	ui: Pick<ExtensionContext["ui"], "custom">,
	approve: (screen: Screen) => void,
): Pick<ExtensionContext["ui"], "custom"> {
	const approval = customUI(approve, undefined, "Allow bash command?");
	return { custom: (factory, options) => (options?.blocked?.message === "Allow bash command?" ? approval : ui).custom(factory, options) };
}

function control(screen: Screen) {
	const content = () => stripTerminalSequences(screen.render(100).join("\n"))
		.replace(/^(> |  )(\[[^\n]*?\]) +/gm, "$1$2 ");
	return {
		press: (...keys: string[]) => keys.forEach((key) => screen.handleInput!(key)),
		view: content,
		rows: () => content().split("\n")
			.filter((line) => /^(?:> |  (?!Scope   ))/.test(line)).map((line) => line.slice(2)),
		select: (label: string) => {
			for (let i = 0; i < 100; i++) {
				const selected = content().split("\n").find((line) => line.startsWith("> "))?.slice(2);
				if (selected === label || (selected?.startsWith(label) && selected.slice(label.length).trim() === "[Ctrl+Enter]")) {
					screen.handleInput!(enter);
					return;
				}
				screen.handleInput!(down);
			}
			assert.fail(`Menu row not found: ${label}`);
		},
	};
}

test("write rule editor shares scope navigation, keeps separate drafts, and rejects a nonmatching pattern", async () => {
	const target = "/notes/project/todo.md";
	const ui = customUI((screen, closed) => {
		const { press, view } = control(screen);
		const rendered = () => screen.render(100).join("\n");
		assert.match(rendered(), /Scope\s+\[Global\] \[Directory\] \[Repo\] <accent>\[Session\]<\/accent>/);
		assert.match(rendered(), /Match <accent>\[Glob\]<\/accent> \[Regex\]/);
		press(down, "\x15", "\x0b", paste("/other/*.txt"), tab, right);
		assert.match(rendered(), /<accent>\[Global\]<\/accent>/);
		assert.match(rendered(), /<accent>\[Glob\]<\/accent>/);
		press(enter, enter);
		assert.equal(closed(), false);
		assert.match(view(), /pattern must match/);
		press(up, up, right);
		assert.match(rendered(), /Match \[Glob\] <accent>\[Regex\]<\/accent>/);
		assert.match(view(), /Matches the requested path/);
		press(down, "\x15", "\x0b", paste("/notes/project/.*\\.md"), up, left);
		assert.match(view(), /\/other\/\*\.txt/);
		press(right);
		assert.match(view(), /\/notes\/project\/\.\*\\\.md/);
		press(down, down, enter);
	}, (color, text) => color === "accent" && text.startsWith("[") ? `<accent>${text}</accent>` : text, "Review write allow rule");
	assert.deepEqual(await editWriteAllowRuleTui(ui, target, ["session", "global"]), {
		scope: "global", rule: { kind: "regex", pattern: "/notes/project/.*\\.md" },
	});
});

const graphqlQuery = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){title}}}";
const graphqlCommand = `gh api graphql --hostname github.com -f 'query=${graphqlQuery}' -f owner=octocat -f repo=example -F number=13310`;
const normalizedGraphqlQuery = "query($owner:String!$repo:String!$number:Int!){repository(owner:$owner name:$repo){pullRequest(number:$number){title}}}";

for (const modes of [[], ["Any number"], ["Any number", "Exact"]]) {
	const label = modes.length ? modes.join(" → ") : "default Exact";
	const number = modes.at(-1) === "Any number" ? null : "13310";

	test(`TUI GraphQL separates request fields and saves ${label}`, async () => {
		const ui = customUI((screen) => {
			const { rows, select } = control(screen);
			const requestRows = () => stripTerminalSequences(screen.render(240).join("\n"))
				.replace(/^(> |  )(\[[^\n]*?\]) +/gm, "$1$2 ")
				.split("\n").filter((line) => /^(?:> |  (?!Scope   ))/.test(line)).map((line) => line.slice(2).trimEnd());
			const expectedRows = [
				"[Exact] Host: github.com",
				"[Exact] Repository: octocat/example",
				`[Exact] Query: ${normalizedGraphqlQuery}`,
				"[Exact] PR variable: number=13310 (Int)",
			];
			assert.deepEqual(requestRows().slice(0, 4), expectedRows);
			let current = "Exact";
			for (const mode of modes) {
				select(`[${current}] PR variable: number=13310 (Int)`);
				assert.deepEqual(rows(), ["Exact", "Any number", "Back"]);
				select(mode);
				current = mode;
				expectedRows[3] = `[${current}] PR variable: number=13310 (Int)`;
				assert.deepEqual(requestRows().slice(0, 4), expectedRows);
			}
			select("Save & allow · Session");
		});
		const result = await editShellAllowRuleTui(ui, graphqlCommand, await parseBashArgumentCommand(graphqlCommand), ["session"], false);
		assert.deepEqual(result, {
			type: "save", scope: "session", mode: "graphql",
			pattern: { kind: "gh-graphql", host: "github.com", owner: "octocat", repo: "example", query: normalizedGraphqlQuery, number },
		});
	});

	test(`select fallback GraphQL separates request fields and saves ${label}`, async () => {
		const responses = modes.flatMap((mode, index) => [
			`PR variable: number=13310 (Int)  [${index ? modes[index - 1] : "Exact"}]`, mode,
		]);
		responses.push("Save & allow");
		let current = "Exact";
		const result = await editShellAllowRule({
			select: async (_title, options) => {
				const choice = responses.shift()!;
				assert.ok(options.includes(choice), `${choice} not in ${options}`);
				if (choice === "Exact" || choice === "Any number") {
					assert.deepEqual(options, ["Exact", "Any number", "Back"]);
					current = choice;
				} else {
					assert.deepEqual(options.slice(0, 4), [
						"Host: github.com  [Exact]",
						"Repository: octocat/example  [Exact]",
						`Query: ${normalizedGraphqlQuery}  [Exact]`,
						`PR variable: number=13310 (Int)  [${current}]`,
					]);
					assert.equal(options.some((option) => option.startsWith("Argument ")), false);
				}
				return choice;
			},
			editor: async () => { throw new Error("GraphQL number matching must not open a text editor"); },
		}, graphqlCommand, await parseBashArgumentCommand(graphqlCommand), ["session"], false);
		assert.deepEqual(result, {
			type: "save", scope: "session", mode: "graphql",
			pattern: { kind: "gh-graphql", host: "github.com", owner: "octocat", repo: "example", query: normalizedGraphqlQuery, number },
		});
		assert.deepEqual(responses, []);
	});
}

test("TUI and fallback make one exact flag optional without widening the rest", async () => {
	const command = "fd -H -d 3 . ~/docs";
	const parsed = await parseBashArgumentCommand(command);
	const tui = customUI((screen) => {
		const { select, press } = control(screen);
		select("[Exact] -H");
		select("Make flag optional");
		press(ctrlEnter);
	});
	const responses = ["Argument 1: -H  [Exact]", "Make flag optional", "Save & allow"];
	const fallback = {
		async select(_title: string, options: string[]) {
			const response = responses.shift()!;
			assert.ok(options.includes(response), `${response} not in ${options}`);
			return response;
		},
		async editor() { assert.fail("Unexpected regex editor"); },
	};
	const result = await editShellAllowRuleTui(tui, command, parsed, ["session"], false);
	assert.deepEqual(await editShellAllowRule(fallback, command, parsed, ["session"], false), result);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	const compiled = compileBashArgumentPattern(JSON.parse(JSON.stringify(result.pattern)));
	for (const source of [command, "fd -d 3 . ~/docs"]) {
		assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), source);
	}
	for (const source of ["fd -H -H -d 3 . ~/docs", "fd -d 3 -H . ~/docs", "fd -X -d 3 . ~/docs", "fd -d 4 . ~/docs"]) {
		assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), false, source);
	}
});

test("TUI toggles a repeatable group without changing its match mode", async () => {
	const command = "gcc -I include -I vendor fixed";
	const parsed = await parseBashArgumentCommand(command);
	for (const required of [false, true]) {
		const ui = customUI((screen) => {
			const { press, select } = control(screen);
			press(enter);
			select("Make group optional");
			if (required) {
				press(enter);
				select("Make group required");
			}
			press(ctrlEnter);
		});
		const result = await editShellAllowRuleTui(ui, command, parsed, ["session"], false);
		assert.ok(result?.type === "save" && result.mode === "arguments");
		const compiled = compileBashArgumentPattern(result.pattern);
		for (const [source, expected] of [["gcc fixed", !required], ["gcc -I other -I third fixed", true], ["gcc -I fixed", false], ["gcc -L other fixed", false]] as const) {
			assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), expected, source);
		}
	}
});

test("TUI applies the built-in path pattern without opening an editor", async () => {
	const command = "git add -- asdf.txt blubb.md";
	const parsed = await parseBashArgumentCommand(command);
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		assert.match(view(), /^> \[Any path\] asdf.txt blubb.md$/m);
		assert.doesNotMatch(view(), /1: add|2: --/);
		press(tab, tab);
		assert.match(view(), /Save & allow · Directory/);
		assert.match(view(), /^> \[Any path\]/m);
		press(enter);
		assert.match(view(), /^> Match paths$/m);
		press(enter);
		assert.match(view(), /^> \[Any path\] asdf.txt blubb.md$/m);
		assert.match(view(), /Save & allow · Directory/);
		assert.doesNotMatch(view(), /Regex:|Pattern:/);
		assert.ok(screen.render(12).every((line) => visibleWidth(line) <= 12));
		press(down, enter);
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session", "directory", "global"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	assert.equal(result.scope, "directory");
	const pattern = compileBashArgumentPattern(result.pattern);
	assert.equal(matchesBashArgumentPattern(pattern, (await parseBashArgumentCommand('git add -- "notes and files.txt" /tmp/notes.txt'))!), true);
	assert.equal(matchesBashArgumentPattern(pattern, (await parseBashArgumentCommand('git add -- https://example.com'))!), false);
	assert.equal(matchesBashArgumentPattern(pattern, (await parseBashArgumentCommand("git add --"))!), false);
});

test("TUI groups operands on the main screen without hiding preceding options", async () => {
	for (const command of [
		"git add -v -- a.txt b.txt",
		"git add -v a.txt b.txt",
		"ls -l -- a.txt b.txt",
	]) {
		const ui = customUI((screen) => {
			const { press, view } = control(screen);
			const content = view();
			assert.match(content, /^  \[Any path\] a.txt b.txt$/m);
			assert.match(content, /^> \[Exact\] (?:add|-l)$/m);
			assert.match(content, /^(?:> |  )\[Exact\] -[vl]$/m);
			assert.doesNotMatch(content, /Change argument groups…|Group arguments…|Pathspecs|Arguments \[/);
			press(esc);
		});
		assert.equal(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), undefined);
	}
});

test("TUI suggests independent groups for adjacent paths and numbers without --", async () => {
	const command = "example a.txt b.txt --limit 1 2 foo c.md d.md";
	const ui = customUI((screen) => {
		const { press, view, select } = control(screen);
		assert.match(view(), /^> \[Any path\] a.txt b.txt$/m);
		assert.match(view(), /^  \[Any number\] 1 2$/m);
		assert.match(view(), /^  \[Any path\] c.md d.md$/m);
		press(enter);
		assert.match(view(), /^> Match paths$/m);
		select("Edit individually…");
		assert.match(view(), /^> \[Exact\] a.txt$/m);
		assert.match(view(), /^  \[Exact\] b.txt$/m);
		press(esc, esc);
		assert.match(view(), /^> \[Any path\] a.txt b.txt$/m);
		assert.match(view(), /^  \[Any number\] 1 2$/m);
		select("Save & allow · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
});

test("TUI Advanced menu orders grouping, fixed prefix, batch, and Back", async () => {
	for (const [command, canSaveBatch, expected] of [
		["git add -- a.txt b.txt", true, ["Change argument groups…", "Edit fixed prefix…", "Allow all pending for this session (exact commands)", "Back"]],
		["tool one two", false, ["Change argument groups…", "Back"]],
		["tool one", false, ["Back"]],
	] as const) {
		const ui = customUI((screen) => {
			const { press, rows, select } = control(screen);
			assert.ok(!rows().some((label) => /^(?:Change argument groups|Group arguments)…$/.test(label)));
			select("Advanced…");
			assert.deepEqual(rows(), expected);
			press(esc, esc);
		});
		assert.equal(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], canSaveBatch), undefined);
	}
});

test("TUI group menus put matching first and retain individual editing", async () => {
	for (const [command, expected] of [
		["tool a.txt b.txt", ["Match paths", "Path pattern…", "Edit individually…", "Keep exact list", "Wildcard (.*)", "Make group optional", "Back"]],
		["tool 1 2", ["Match numbers", "Edit individually…", "Keep exact list", "Wildcard (.*)", "Make group optional", "Back"]],
		["tool https://a.example https://b.example", ["Match URLs", "Edit individually…", "Keep exact list", "Wildcard (.*)", "Make group optional", "Back"]],
		["tool --tag=a --tag=b", ["Match option values…", "Edit individually…", "Keep exact list", "Wildcard (.*)", "Make group optional", "Back"]],
		["tool -- first second", ["Match by pattern…", "Edit individually…", "Keep exact list", "Wildcard (.*)", "Make group optional", "Back"]],
		['tool -- "$first" "$second"', ["Edit individually…", "Keep exact list", "Make group optional", "Back"]],
	] as const) {
		const ui = customUI((screen) => {
			const { press, view, rows } = control(screen);
			assert.match(view(), /^(?:> |  )\[(?:Any path|Any number|Any URL|Exact list)\] /m);
			if (command.includes(" -- ")) press(down);
			press(enter);
			assert.deepEqual(rows(), expected);
			assert.ok(view().split("\n").includes(`> ${expected[0]}`));
			press(esc, esc);
		});
		assert.equal(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), undefined);
	}
});

test("TUI ungroup removes the group rule and preselects the first still exact argument", async () => {
	const command = 'tool --flag "a b.md" c.md --limit 1 2';
	const ui = customUI((screen) => {
		const { press, view, rows, select } = control(screen);
		assert.match(view(), /^> \[Exact\] --flag$/m);
		press(down, enter, enter);
		assert.match(view(), /^> \[Any path\] "a b.md" c.md$/m);
		select("Advanced…");
		select("Change argument groups…");
		assert.deepEqual(rows(), ["Group arguments…", 'Ungroup "a b.md" c.md', "Ungroup 1 2", "Back"]);
		assert.match(view(), /^> Group arguments…$/m);
		select('Ungroup "a b.md" c.md');
		assert.match(view(), /^> \[Exact\] "a b.md"$/m);
		assert.deepEqual(rows().slice(0, 5), ["[Exact] --flag", '[Exact] "a b.md"', "[Exact] c.md", "[Exact] --limit", "[Any number] 1 2"]);
		assert.doesNotMatch(view(), /\[Any path\]/);
		select("Save & allow · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	const compiled = compileBashArgumentPattern(result.pattern);
	assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand('tool --flag "a b.md" c.md --limit 3'))!));
	assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand('tool --flag other.md c.md --limit 3'))!), false);
});

test("TUI saves type matching and wildcard groups before a fixed suffix without asking for counts", async () => {
	const command = 'tool "a b.md" c.md --size "1" 2 --output result.txt';
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		press(enter, down, down, down, down, enter);
		assert.match(view(), /^> \[Wildcard\] "a b.md" c.md$/m);
		press(down, down, enter, enter);
		assert.match(view(), /^> \[Any number\] "1" 2$/m);
		press(down, down, down, enter);
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	const compiled = compileBashArgumentPattern(result.pattern);
	for (const source of [
		"tool '' --size 3 --output result.txt",
		"tool anywhere a b c --size 3 4 5 --output result.txt",
	]) assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!));
	for (const source of [
		"tool --size 3 --output result.txt", "tool a --size b --output result.txt",
		"tool a --size 3 --output different.txt", "tool a --other b --size 3 --output result.txt",
	]) assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), false);
});

test("TUI path group patterns constrain each repeated path to the selected directory", async () => {
	const command = 'tool "docs/a b.md" docs/index.md --output result.txt';
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		press(enter, down, enter);
		assert.match(view(), /Pattern: <anypath>/);
		press("\x15", "\x0b", paste("src/<anypath>"), enter);
		assert.match(view(), /The group must match every complete original argument/);
		press("\x15", "\x0b", paste("docs/<anypath>"), enter);
		assert.match(view(), /^> \[docs\/<anypath>\] "docs\/a b.md" docs\/index.md$/m);
		press(down, down, down, enter);
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	const compiled = compileBashArgumentPattern(result.pattern);
	for (const source of [
		"tool docs/a --output result.txt",
		'tool docs/sub/a "docs/b c" docs/d --output result.txt',
	]) assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), source);
	for (const source of [
		"tool docs/a src/b --output result.txt", "tool docs/../src/b --output result.txt", "tool docs2/a --output result.txt",
		"tool /docs/a --output result.txt", "tool docs/a --output changed.txt", "tool --output result.txt",
	]) assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), false, source);
});

for (const operation of ["view 13310", "list"] as const) {
	test(`TUI Bash approval creates and extends approved sets for gh pr ${operation}`, async () => {
		const rules: BashRule[] = [];
		const config = { allowRules: [], denyRules: [] } as unknown as LoadedConfigState;
		let prompts = 0;
		let editors = 0;
		let saves = 0;
		const editor = customUI((screen) => {
			const { view, select } = control(screen);
			if (++editors === 1) {
				assert.match(view(), /\[Approved set\] +--json state,title/);
				assert.match(view(), /\[Approved set\] +--jq '\{state,title\}'/);
				select("Save & allow · Session");
			} else {
				assert.match(view(), /\[Approved set\] +--json state,body +Add: body/);
				assert.match(view(), /\[Approved set\] +--jq '\{state,body\}' +Add: body/);
				select("Update rule · Session");
			}
		});
		const ui = { ...bashApprovalWithEditor(editor, (screen) => {
			prompts++;
			control(screen).press(down, enter);
		}), notify() {} };
		const run = (options: string, hasUI = true) => confirmShell({ cwd: process.cwd(), mode: "tui", hasUI, ui },
			`gh pr ${operation} ${options}`, rules, [], config, () => { saves++; });

		assert.equal(await run("--json state,title --jq '{state,title}'"), undefined);
		assert.equal(rules.length, 1);
		assert.equal(rules[0]!.invocation, undefined);
		assert.equal(await run("--json title,state --jq '{title}'", false), undefined);
		assert.equal((await run("--json state,body --jq '{state,body}'", false))?.block, true);
		assert.equal(await run("--json state,body --jq '{state,body}'"), undefined);
		assert.equal(rules.length, 1);
		assert.equal(await run("--json body,title --jq '{body,title}'", false), undefined);
		assert.equal((await run("--json body,title --jq '{title: .body}'", false))?.block, true);
		assert.deepEqual({ prompts, editors, saves }, { prompts: 2, editors: 2, saves: 2 });
	});
}

test("TUI aligns new approved-set values beside the affected arguments", async () => {
	const command = "gh pr view 13310 --json state,title --jq '{state,title}'";
	const parsed = (await parseBashArgumentCommand(command))!;
	const ui = customUI((screen) => {
		const { view, select } = control(screen);
		const lines = view().split("\n");
		const json = lines.find((line) => line.includes("[Approved set]") && line.includes("--json"));
		const jq = lines.find((line) => line.includes("[Approved set]") && line.includes("--jq"));
		assert.match(json ?? "", /--json state,title\s+Add: title$/);
		assert.match(jq ?? "", /--jq '\{state,title\}'\s+Add: title$/);
		assert.equal(json!.indexOf("Add:"), jq!.indexOf("Add:"));
		assert.equal(lines.filter((line) => line.includes("Add: title")).length, 2);
		assert.ok(screen.render(24).every((line) => visibleWidth(line) <= 24));
		assert.match(view(), /^> Update rule · Session\s+\[Ctrl\+Enter\]$/m);
		assert.doesNotMatch(view(), /Save & allow|Save exact command|Save as new rule|Advanced…|Allow and update rule/);
		select("Update rule · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session"], false, {
		pattern: createBashArgumentPattern(parsed, suggestArgumentSets(parsed)),
		scope: "session", additions: [{ index: 4, argument: "--json", values: ["title"] }, { index: 6, argument: "--jq", values: ["title"] }],
	});
	assert.deepEqual(result, { type: "expand-set-rule", scope: "session" });
});

test("TUI update starts at the source scope and Ctrl+Enter updates without editing conditions", async () => {
	const command = "gh pr view 13310 --json state,title";
	const parsed = (await parseBashArgumentCommand(command))!;
	const ui = customUI((screen, isClosed) => {
		const { press, view, rows } = control(screen);
		assert.match(view(), /Scope\s+\[Global\] \[Directory\] \[Repo\] \[Session\]/);
		assert.match(view(), /^> Update rule · Directory\s+\[Ctrl\+Enter\]$/m);
		assert.equal(rows().filter((label) => /^(?:Update|Move and update|Save)/.test(label)).length, 1);
		assert.doesNotMatch(view(), /Advanced…|Allow all pending/);
		press(up, enter);
		assert.equal(isClosed(), false);
		assert.match(view(), /--json state,title\nAdd: title/);
		assert.deepEqual(rows(), ["Back"]);
		assert.doesNotMatch(view(), /Custom regex|Keep exact|Wildcard|Pattern:/);
		press(esc, up);
		assert.match(view(), /^> \[Exact\] 13310$/m);
		press(enter);
		assert.ok(rows().includes("Any number"));
		assert.ok(rows().includes("Custom regex…"));
		press(esc);
		assert.match(view(), /^> \[Exact\] 13310$/m);
		press(ctrlEnter);
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session", "directory", "global"], true, {
		pattern: createBashArgumentPattern(parsed, suggestArgumentSets(parsed)),
		scope: "directory", additions: [{ index: 4, argument: "--json", values: ["title"] }],
	});
	assert.deepEqual(result, { type: "expand-set-rule", scope: "directory" });
});

test("TUI update scope cycling labels a whole-rule move and retains inline additions", async () => {
	const command = "gh pr view 13310 --json state,title";
	const parsed = (await parseBashArgumentCommand(command))!;
	const ui = customUI((screen) => {
		const { press, view, rows } = control(screen);
		press(tab);
		assert.match(view(), /^> Move and update rule · Session → Global\s+\[Ctrl\+Enter\]$/m);
		assert.match(view(), /(?:entire|whole) rule/i);
		assert.match(view(), /previously approved/i);
		assert.match(view(), /--json state,title\s+Add: title/);
		assert.equal(rows().filter((label) => /^(?:Update|Move and update|Save)/.test(label)).length, 1);
		assert.doesNotMatch(view(), /Save as new rule|Advanced…|Save & allow/);
		press(tab);
		assert.match(view(), /^> Move and update rule · Session → Directory\s+\[Ctrl\+Enter\]$/m);
		press(tab);
		assert.match(view(), /^> Update rule · Session\s+\[Ctrl\+Enter\]$/m);
		press(tab, ctrlEnter);
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session", "directory", "global"], false, {
		pattern: createBashArgumentPattern(parsed, suggestArgumentSets(parsed)),
		scope: "session", additions: [{ index: 4, argument: "--json", values: ["title"] }],
	});
	assert.deepEqual(result, { type: "expand-set-rule", scope: "global" });
});

test("TUI similar rule review highlights the mismatch and disables save until edited", async () => {
	const command = "gh pr view 13311 --json state";
	const parsed = (await parseBashArgumentCommand(command))!;
	const pattern = createBashArgumentPattern(parsed, suggestArgumentSets(parsed));
	pattern.arguments[2] = { kind: "exact", raw: "13310" };
	const ui = customUI((screen, isClosed) => {
		const { press, view, select } = control(screen);
		assert.match(view(), /^> \[Exact\] 13311\s+Saved: 13310$/m);
		assert.match(view(), /Update rule · Session \(resolve mismatch first\)/);
		assert.doesNotMatch(view(), /Ctrl\+Enter/);
		press(ctrlEnter);
		assert.equal(isClosed(), false);
		select("Update rule · Session (resolve mismatch first)");
		assert.equal(isClosed(), false);
		press(up, up, enter);
		assert.match(view(), /Replace exact value with 13311/);
		select("Any number");
		assert.match(view(), /^> \[Any number\] 13311$/m);
		press(ctrlEnter);
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session"], false, {
		scope: "session", pattern, additions: [], mismatch: { index: 2, patternIndex: 2, previous: "13310", current: "13311" },
	});
	assert.ok(result?.type === "expand-set-rule" && result.pattern);
	assert.deepEqual(result.pattern.arguments[2], { kind: "number" });
});

test("TUI update edits a number on main and preserves unrelated conditions", async () => {
	const command = "gh pr view 13310 --json state,title --repo org/repo --jq '{state}'";
	const parsed = (await parseBashArgumentCommand(command))!;
	const choices = suggestArgumentSets(parsed);
	choices.get(4)!.values.push("body");
	const pattern = createBashArgumentPattern(parsed, new Map<number, BashArgumentChoice>([
		...choices,
		[6, { kind: "regex", source: "org/[a-z]+" } as const],
	]));
	const before = structuredClone(pattern);
	const ui = customUI((screen, isClosed) => {
		const { press, view, rows, select } = control(screen);
		assert.match(view(), /^  \[Exact\] 13310$/m);
		select("[Exact] 13310");
		assert.ok(rows().includes("Any number"));
		select("Any number");
		assert.equal(isClosed(), false);
		assert.match(view(), /^> \[Any number\] 13310$/m);
		assert.match(view(), /--json state,title\s+Add: title/);
		assert.equal(rows().filter((label) => /^(?:Update|Move and update|Save)/.test(label)).length, 1);
		assert.doesNotMatch(view(), /Save & allow|Advanced…/);
		press(tab);
		select("[Any number] 13310");
		press(esc);
		assert.match(view(), /^> \[Any number\] 13310$/m);
		select("Move and update rule · Session → Directory");
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session", "directory"], false, {
		scope: "session", pattern, additions: [{ index: 4, argument: "--json", values: ["title"] }],
	});
	const expected = structuredClone(before);
	expected.arguments[2] = { kind: "number" };
	assert.deepEqual(result, { type: "expand-set-rule", scope: "directory", pattern: expected });
	assert.deepEqual(pattern, before);
});

test("TUI updates a bound option group without changing its flag or field set", async () => {
	const command = "gh pr list --label docs --label tests --json state,title";
	const parsed = (await parseBashArgumentCommand(command))!;
	const exact = createBashArgumentPattern(parsed, suggestArgumentSets(parsed));
	const pattern = { ...exact, arguments: [...exact.arguments] };
	pattern.arguments.splice(2, 4, { kind: "group", items: [{ kind: "exact", raw: "--label" }, { kind: "regex", source: "docs|tests" }] });
	const ui = customUI((screen) => {
		const { view, select } = control(screen);
		select("[Regex: /docs|tests/] --label docs --label tests");
		select("Wildcard (.*)");
		assert.match(view(), /\[Wildcard\] --label docs --label tests/);
		assert.match(view(), /Edited conditions apply to all approved values/);
		select("Update rule · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session"], false, {
		scope: "session", pattern, additions: [{ index: 7, argument: "--json", values: ["title"] }],
	});
	assert.ok(result?.type === "expand-set-rule" && result.pattern);
	const compiled = compileBashArgumentPattern(result.pattern);
	assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand("gh pr list --label ui --json title"))!), true);
	assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand("gh pr list --author ui --json title"))!), false);
	assert.deepEqual(result.pattern.arguments.at(-1), pattern.arguments.at(-1));
});

test("RPC update edits a uniquely bound numeric argument and preserves other conditions", async () => {
	const command = "gh pr view 13310 --json state,title --repo org/repo";
	const parsed = (await parseBashArgumentCommand(command))!;
	const pattern = createBashArgumentPattern(parsed, new Map<number, BashArgumentChoice>([
		...suggestArgumentSets(parsed),
		[6, { kind: "regex", source: "org/[a-z]+" } as const],
	]));
	const before = structuredClone(pattern);
	const responses = ["Argument 3: 13310  [Exact]", "Any number", "Update rule · Session"];
	const result = await editShellAllowRule({
		select: async (_title, options) => {
			const choice = responses.shift()!;
			assert.ok(options.includes(choice), `${choice} not in ${options}`);
			if (choice === "Update rule · Session") {
				assert.ok(options.includes("Argument 3: 13310  [Any number]"));
				assert.equal(options.filter((label) => /^(?:Update|Move and update|Save)/.test(label)).length, 1);
			}
			return choice;
		},
		editor: async () => { throw new Error("Number matching must not open a text editor"); },
	}, command, parsed, ["session"], false, {
		scope: "session", pattern, additions: [{ index: 4, argument: "--json", values: ["title"] }],
	});
	const expected = structuredClone(before);
	expected.arguments[2] = { kind: "number" };
	assert.deepEqual(result, { type: "expand-set-rule", scope: "session", pattern: expected });
	assert.deepEqual(pattern, before);
	assert.deepEqual(responses, []);
});

test("RPC update starts at the source scope and moves only through the scope row", async () => {
	const command = "gh pr view 13310 --json state,title";
	const parsed = (await parseBashArgumentCommand(command))!;
	let calls = 0;
	const result = await editShellAllowRule({
		select: async (title, options) => {
			calls++;
			if (calls === 1) {
				assert.ok(options.includes("Scope: directory"));
				assert.ok(options.includes("Update rule · Directory"));
				assert.match([title, ...options].join("\n"), /(?:--json.*(?:add|Add):? title)/);
				assert.equal(options.some((label) => /Save & allow|Save as new rule|Advanced|Allow all pending|Allow and update/.test(label)), false);
				return "Scope: directory";
			}
			if (calls === 2) {
				assert.deepEqual(options, ["session", "directory", "global"]);
				return "global";
			}
			assert.equal(calls, 3);
			assert.ok(options.includes("Scope: global"));
			assert.ok(options.includes("Move and update rule · Directory → Global"));
			assert.match(title, /(?:entire|whole) rule/i);
			assert.match(title, /previously approved/i);
			assert.equal(options.filter((label) => /^(?:Update|Move and update|Save)/.test(label)).length, 1);
			assert.equal(options.some((label) => /Save & allow|Save as new rule|Advanced|Allow all pending/.test(label)), false);
			return "Move and update rule · Directory → Global";
		},
		editor: async () => { throw new Error("Update-only mode must not edit conditions"); },
	}, command, parsed, ["session", "directory", "global"], true, {
		pattern: createBashArgumentPattern(parsed, suggestArgumentSets(parsed)),
		scope: "directory", additions: [{ index: 4, argument: "--json", values: ["title"] }],
	});
	assert.deepEqual(result, { type: "expand-set-rule", scope: "global" });
	assert.equal(calls, 3);
});

test("TUI applies the built-in URL pattern without opening an editor", async () => {
	const command = "tool https://a.example https://b.example done";
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		press(enter);
		assert.match(view(), /^> Match URLs$/m);
		press(enter);
		assert.match(view(), /^> \[Any URL\] https:\/\/a.example https:\/\/b.example$/m);
		assert.doesNotMatch(view(), /Regex:/);
		press(down, down, enter);
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	const compiled = compileBashArgumentPattern(result.pattern);
	assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand("tool https://c.example/a done"))!));
	assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand("tool docs/index.md done"))!), false);
});

test("TUI wildcard keeps attached option names and separate flag–value pairs intact", async () => {
	for (const [original, allowed, rejected] of [
		["tool --tag=a --tag=b end", "tool '--tag=a b' end", "tool --other=a end"],
		["gcc -I src -I vendor main.c", "gcc -I 'other src' main.c", "gcc -I main.c"],
	] as const) {
		const ui = customUI((screen) => {
			const { select } = control(screen);
			select(original.startsWith("gcc") ? "[-I <path>] -I src -I vendor" : "[Exact list] --tag=a --tag=b");
			select("Wildcard (.*)");
			select("Save & allow · Session");
		});
		const result = await editShellAllowRuleTui(ui, original, await parseBashArgumentCommand(original), ["session"], false);
		assert.ok(result?.type === "save" && result.mode === "arguments");
		const compiled = compileBashArgumentPattern(result.pattern);
		assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(allowed))!));
		assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(rejected))!), false);
	}
});

test("TUI typed defaults retain scope wrapping past unavailable Repo", async () => {
	const command = "git add -- asdf.txt blubb.md";
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		press(backTab);
		assert.match(view(), /Save & allow · Directory/);
		press(tab);
		assert.match(view(), /Save & allow · Session/);
		press(tab);
		assert.match(view(), /Save & allow · Global/);
		press(down, enter);
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session", "directory", "global"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	assert.equal(result.scope, "global");
});

test("TUI Advanced has no whole-command regex editor and retains scope", async () => {
	const command = "npm install foo";
	const ui = customUI((screen) => {
		const { press, rows, select } = control(screen);
		select("Advanced…");
		assert.equal(rows().some((label) => /full-command regex/i.test(label)), false);
		press(backTab);
		select("Back");
		select("Save exact command · Repo");
	});
	assert.deepEqual(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session", "directory", "repo", "global"], false), {
		type: "save", scope: "repo", mode: "exact",
	});
});

test("the approval prompt opens the custom TUI and Escape discards the draft", async () => {
	const command = "npm install foo bar";
	const item = (await analyzeBash(command)).commands[0]!;
	const evaluated = { ...item, index: 0, reason: "test", allowedOnce: false };
	const commands = [evaluated];
	let prompts = 0;
	const ui = customUI((screen) => {
		const { press, view, select } = control(screen);
		assert.doesNotMatch(view(), /Group arguments…/);
		select("Advanced…");
		select("Change argument groups…");
		select("Group arguments…");
		press(down, enter, enter);
		assert.match(view(), /^> \[Exact list\] foo bar$/m);
		press(enter);
		select("Wildcard (.*)");
		assert.match(view(), /^> \[Wildcard\] foo bar$/m);
		press(esc);
	});
	const approval = bashApprovalWithEditor(ui, (screen) => control(screen).press(...(++prompts === 1 ? [down, enter] : [esc])));
	const decision = await selectBashDecision({ mode: "tui", ui: approval },
		{ commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any);
	assert.deepEqual(decision, { type: "block" });
	assert.equal(prompts, 2);
});

test("TUI automatically saves typed groups as one or more complete items", async () => {
	for (const [command, mode, allowed, rejected] of [
		["tool a.txt b.txt", "Any path", ["tool c.md", "tool c.md d.md e.md"], ["tool", "tool https://example.com"]],
		["git add -- a.txt b.txt", "Any path", ["git add -- c.md"], ["git add --", "git add -- https://example.com"]],
		["tool https://a.example https://b.example", "Any URL", ["tool https://c.example/a"], ["tool", "tool c.md"]],
		["tool 1 2", "Any number", ["tool 3", "tool 3 4 5"], ["tool", "tool three"]],
		["gcc -I asdf -I blubb main.c", "-I <path>", ["gcc -I other main.c", "gcc -I src -I vendor -I include main.c"], ["gcc main.c", "gcc -I main.c", "gcc -L other main.c", "gcc -I https://example.com main.c", "gcc -I other different.c"]],
		["gcc -L asdf -L blubb main.c", "-L <path>", ["gcc -L other main.c", "gcc -L lib -L vendor main.c"], ["gcc main.c", "gcc -L main.c", "gcc -I other main.c", "gcc -L https://example.com main.c"]],
	] as const) {
		const ui = customUI((screen, isClosed) => {
			const { press, view } = control(screen);
			assert.ok(view().includes(`[${mode}]`), command);
			assert.equal(isClosed(), false);
			assert.match(view(), /Save & allow.*Ctrl\+Enter/);
			press(tab, ctrlEnter);
		});
		const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session", "directory"], false);
		assert.ok(result?.type === "save" && result.mode === "arguments", command);
		assert.equal(result.scope, "directory");
		const compiled = compileBashArgumentPattern(result.pattern);
		for (const source of allowed) assert.ok(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), source);
		for (const source of rejected) assert.equal(matchesBashArgumentPattern(compiled, (await parseBashArgumentCommand(source))!), false, source);
	}
});

test("TUI leaves unsupported groups and single arguments exact by default", async () => {
	for (const command of [
		"tool --tag=a --tag=b", "rg -g '*.ts' -g '*.js' needle", "tool -- first 2 a.txt", "tool --flag word a.txt 2 https://example.com '$value'",
	] as const) {
		const ui = customUI((screen, isClosed) => {
			const { press, view } = control(screen);
			assert.doesNotMatch(view(), /\[(?:Any |Wildcard|-[IL] <path>)/);
			assert.equal(isClosed(), false);
			press(ctrlEnter);
		});
		assert.deepEqual(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), {
			type: "save", scope: "session", mode: "exact",
		}, command);
	}
});

test("TUI manually grouping paths keeps an exact list", async () => {
	const command = "tool a.txt b.txt";
	const ui = customUI((screen) => {
		const { press, view, select } = control(screen);
		select("Advanced…");
		select("Change argument groups…");
		select("Group arguments…");
		press(enter, enter);
		assert.match(view(), /^> \[Exact list\] a.txt b.txt$/m);
		press(ctrlEnter);
	});
	assert.deepEqual(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), {
		type: "save", scope: "session", mode: "exact",
	});
});

test("TUI Ctrl+Enter does not save in submenus or pattern forms", async () => {
	const command = "tool a.txt b.txt";
	const ui = customUI((screen, isClosed) => {
		const { press, view, select } = control(screen);
		press(enter, ctrlEnter);
		assert.equal(isClosed(), false);
		assert.match(view(), /^> Match paths$/m);
		select("Path pattern…");
		press(ctrlEnter);
		assert.equal(isClosed(), false);
		assert.match(view(), /Pattern:/);
		press(enter);
		assert.equal(isClosed(), false);
		assert.match(view(), /\[<anypath>\]/);
		select("Advanced…");
		press(ctrlEnter);
		assert.equal(isClosed(), false);
		assert.match(view(), /^> Change argument groups…$/m);
		assert.doesNotMatch(view(), /Full-command regex/);
		select("Back");
		press(ctrlEnter);
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
});

test("TUI Ctrl+Enter saves only the selected pending command", async () => {
	const commands = (await analyzeBash("tool a.txt b.txt; tool c.txt d.txt")).commands.map((item, index) => ({
		...item, index, allowedOnce: false,
	}));
	const editor = customUI((screen) => {
		const { view, press } = control(screen);
		assert.match(view(), /a\.txt b\.txt/);
		assert.doesNotMatch(view(), /c\.txt d\.txt/);
		press(ctrlEnter);
	});
	const ui = bashApprovalWithEditor(editor, (screen) => control(screen).press(right, down, enter));
	const decision = await selectBashDecision({ mode: "tui", ui }, { commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any);
	assert.ok(decision?.type === "save" && decision.mode === "arguments");
});

test("direct session approval remains exact without opening the editor", async () => {
	const command = "tool a.txt b.txt";
	const cliFacts = (await analyzeBash(command, process.cwd())).commands[0]!.cliFacts;
	const commands = [{ index: 0, command, name: "tool", reason: "test", allowedOnce: false, cliFacts }];
	const ui = customUI((screen) => control(screen).press(enter), undefined, "Allow bash command?");
	const decision = await selectBashDecision({ mode: "tui", ui }, { commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any);
	assert.deepEqual(decision, { type: "save", scope: "session", mode: "exact" });
});

test("TUI aligns mode columns and dims exact modes even on the selected row", async () => {
	const command = "tool --flag a.txt b.txt --limit 1 2 --tag=a --tag=b";
	const colors: Array<{ color: string; text: string }> = [];
	const ui = customUI((screen) => {
		const { press } = control(screen);
		const rows = stripTerminalSequences(screen.render(100).join("\n")).split("\n")
			.filter((line) => /^(?:> |  )\[/.test(line));
		assert.equal(rows.length, 5);
		const widths = rows.map((line) => visibleWidth(line.match(/^(?:> |  )(\[.*?\])/)![1]!));
		const longest = Math.max(...widths);
		rows.forEach((line) => {
			const match = line.match(/^(?:> |  )(\[.*?\])( +)(.*)$/)!;
			assert.equal(visibleWidth(match[1]!) + match[2]!.length, longest + 2);
		});
		assert.ok(colors.some(({ color, text }) => color === "dim" && text.includes("[Exact]")));
		assert.ok(colors.some(({ color, text }) => color === "dim" && text.includes("[Exact list]")));
		assert.ok(colors.some(({ color, text }) => color === "accent" && text.includes("[Any path]")));
		assert.ok(colors.some(({ color, text }) => color === "accent" && text.includes("[Any number]")));
		assert.ok(!colors.some(({ color, text }) => color === "accent" && /\[Exact(?: list)?\]/.test(text)));
		assert.ok(screen.render(12).every((line) => visibleWidth(line) <= 12));
		press(esc);
	}, (color, text) => { colors.push({ color, text }); return text; });
	assert.equal(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), undefined);
});

test("TUI aligns against off-screen wide modes and preserves values on narrow panes", async () => {
	const command = "tool one two three four five six seven eight nine ten 資料/a.md";
	const ui = customUI((screen) => {
		const { press, select } = control(screen);
		select("[Exact] 資料/a.md");
		select("Custom regex…");
		press("\x15", "\x0b", paste("資料/.*"), enter);
		const mode = "[Regex: /資料/.*/]";
		const valueColumn = visibleWidth(mode) + 4;
		const rawRows = (width: number) => stripTerminalSequences(screen.render(width).join("\n")).split("\n");
		const group = rawRows(100).find((line) => line.startsWith(`> ${mode}`));
		assert.ok(group, rawRows(100).join("\n"));
		assert.equal(visibleWidth(group.slice(0, group.indexOf("資料/a.md"))), valueColumn);
		assert.ok(rawRows(100).some((line) => /^  Save & allow/.test(line)));
		assert.ok(rawRows(100).some((line) => line === "  Advanced…"));
		press(...Array<string>(10).fill(up));
		const top = rawRows(100);
		assert.ok(!top.some((line) => line.includes(mode)));
		const first = top.find((line) => line.startsWith("> [Exact]"))!;
		assert.equal(visibleWidth(first.slice(0, first.indexOf("one"))), valueColumn);
		assert.ok(rawRows(24).some((line) => /^> \[Exact\] +one$/.test(line)));
		press(...Array<string>(10).fill(down));
		const narrow = rawRows(24);
		assert.ok(narrow.every((line) => visibleWidth(line) <= 24));
		assert.ok(narrow.some((line) => /^> \[.*\] +資料\//.test(line)));
		press(esc);
	});
	assert.equal(await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false), undefined);
});

test("Bash approval bounds the command table and opens a scrollable inspection overlay", async () => {
	const command = `tool ${"資料".repeat(80)}\ncommand-tail\x1b[31m${" ".repeat(20)}indent`;
	const reason = `${"long reason ".repeat(12)}reason-tail`;
	const commands = Array.from({ length: 24 }, (_, index) => ({
		command: index === 13 ? command : `tool item-${index}`,
		name: "tool", index, allowedOnce: index < 12,
		reason: index === 13 ? reason : "No matching rule",
	}));
	const { promise: inspected, resolve: finishInspect } = Promise.withResolvers<unknown>();
	const ui: Pick<ExtensionContext["ui"], "custom"> = {
		async custom(factory, options) {
			assert.deepEqual(options?.blocked, { kind: "permission", message: "Allow bash command?" });
			const { promise, resolve } = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
			const screen = await factory({ terminal: { rows: 16 }, requestRender() {} } as any,
				{ fg: (_color: string, text: string) => text } as any, getKeybindings() as any, resolve);
			const press = (...keys: string[]) => keys.forEach((key) => screen.handleInput!(key));
			const render = (width: number) => {
				const lines = screen.render(width);
				assert.ok(lines.every((line) => visibleWidth(line) <= width));
				assert.ok(lines.length <= 16);
				return stripTerminalSequences(lines.join("\n"));
			};
			if (options?.overlay) {
				try {
					assert.match(render(40), /Inspect command · 14 of 24/);
					press(enter, pageDown, down, pageDown);
					const details = render(40);
					assert.match(details, /command-tail\\x1b\[31m {17}│\n│ {5}indent/);
					assert.match(details, /reason-tail/);
					finishInspect(undefined);
				} catch (error) {
					finishInspect(error);
				} finally {
					press(esc);
				}
			} else {
				assert.match(render(100), /^▶\* tool item-12 +Approval required: No matching rule$/m);
				press(right, down);
				const overview = render(80);
				assert.match(overview, /^ \* tool item-12 /m);
				assert.match(overview, /^▶  tool 資料.*\(\.\.\.\) +Pending: long reason.*\(\.\.\.\)$/m);
				assert.doesNotMatch(overview, /command-tail|item-23/);
				assert.match(render(24), /→ Save allow rule…/);
				press("i");
				const failure = await inspected;
				if (failure) throw failure;
				await new Promise<void>((ready) => setImmediate(ready));
				assert.equal(render(80), overview);
				press(...Array<string>(10).fill(right));
				assert.match(render(80), /▶  tool item-23/);
				press(esc);
			}
			return promise;
		},
	};
	assert.deepEqual(await selectBashDecision({ mode: "tui", ui },
		{ commands, pendingDangerous: commands.slice(12) }, { parserAvailable: false, commands }, 12, {} as any), { type: "block" });
});

test("Bash approval aligns commands after shell separators", async () => {
	const analysis = await analyzeBash("tool first | tool second; tool third || tool fourth && tool fifth\ntool sixth");
	const commands = analysis.commands.map((item, index) => ({ ...item, index, allowedOnce: false }));
	const ui = customUI((screen) => {
		const lines = screen.render(100);
		assert.deepEqual(lines.filter((line) => /tool (first|second|third|fourth|fifth|sixth)/.test(line)).map((line) => [
			line.indexOf("tool "), line.slice(3, 5).trim(),
		]), [[6, ""], [6, "|"], [6, ";"], [6, "||"], [6, "&&"], [6, ""]]);
		assert.ok(screen.render(24).every((line) => visibleWidth(line) <= 24));
		screen.handleInput!(esc);
	}, undefined, "Allow bash command?");
	assert.deepEqual(await selectBashDecision({ mode: "tui", ui }, { commands, pendingDangerous: commands }, analysis, 0, {} as any), { type: "block" });
});

test("RPC permission prompts can inspect a full command and return without approving", async () => {
	const command = `tool ${"long-".repeat(100)}tail`;
	const rows = ["pwd", command].map((line, index) => ({ command: line, reason: "No matching rule", name: "tool", index, allowedOnce: index === 0 }));
	const requests: string[] = [];
	const responses = ["Inspect command…", 1, "Back to approval", "Deny"] as const;
	const ui = { select: async (title: string, options: string[], status: unknown) => {
		assert.deepEqual(status, { blockedKind: "permission" });
		const response = responses[requests.length];
		requests.push(title);
		return typeof response === "number" ? options[response] : response;
	} };
	assert.deepEqual(await selectBashDecision({ mode: "rpc", ui },
		{ commands: rows, pendingDangerous: rows.slice(1) }, { parserAvailable: false, commands: rows }, 1, {} as any), { type: "block" });
	assert.equal(requests.length, 4);
	assert.match(requests[0]!, /^ \* tool .*\(\.\.\.\) +Approval required: No matching rule$/m);
	assert.match(requests[1]!, /^Inspect which command\?$/);
	assert.ok(requests[2]!.includes(command));
	assert.equal(requests[0], requests[3]);
});

test("the batch session option uses the pending command indicators", async () => {
	const commands = await Promise.all(["pwd", "npm install foo", "npm test", "already allowed"].map(async (command, index) => ({
		cliFacts: (await analyzeBash(command, process.cwd())).commands[0]!.cliFacts,
		command, index, name: command.split(" ")[0]!,
		reason: ["not shown", "no matching Bash allow rule", "test approval", "not shown"][index]!, allowedOnce: index === 3,
	})));
	let title = "";
	let calls = 0;
	const decision = await selectBashDecision(
		{ ui: { select: async (value: string, options: string[]) => {
			calls++;
			if (calls === 1) {
				title = value;
				assert.deepEqual(options, ["Allow for this session", "Save allow rule…", "Allow once", "Deny", "Inspect command…"]);
				return "Save allow rule…";
			}
			assert.ok(options.includes("Allow all pending for this session (exact commands)"));
			return "Allow all pending for this session (exact commands)";
		} } },
		{ commands, pendingDangerous: commands.slice(1, 3) },
		{ parserAvailable: true, commands }, 1, {} as any,
	);
	assert.deepEqual(decision, { type: "allow-session" });
	assert.equal(calls, 2);
	assert.match(title, /^ \* npm install foo +Approval required: no matching Bash allow rule$/m);
	assert.match(title, /^   npm test +Approval required: test approval$/m);
	assert.doesNotMatch(title, /not shown/);
	assert.match(title, /^   pwd +Allowed$/m);
	assert.match(title, /^   already allowed +Allowed once$/m);
	assert.doesNotMatch(title, /\[remember for session\]/);
});

test("RPC rule creation offers no whole-command regex editor", async () => {
	const requests: Array<{ title: string; options: string[] }> = [];
	const responses = ["Save allow rule…", "Save & allow"];
	const evaluatedCommand = {
		...(await analyzeBash("npm install foo")).commands[0]!,
		index: 0, reason: "unknown command", allowedOnce: false,
	};
	const decision = await selectBashDecision(
		{ mode: "rpc", ui: {
			select: async (title: string, options: string[]) => {
				requests.push({ title, options });
				assert.equal(options.some((label) => /full-command regex/i.test(label)), false);
				const response = responses.shift()!;
				assert.ok(options.includes(response));
				return response;
			},
			editor: async () => { assert.fail("Exact approval must not open an editor"); },
			custom: async () => { assert.fail("RPC must not use the custom TUI"); },
		} },
		{ commands: [evaluatedCommand], pendingDangerous: [evaluatedCommand] },
		{ parserAvailable: true, commands: [evaluatedCommand] },
		0, {} as any,
	);
	assert.deepEqual(decision, { type: "save", scope: "session", mode: "exact" });
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1]!.options, [
		"Argument 1: install  [Exact]", "Argument 2: foo  [Exact]",
		"Scope: session", "Save & allow", "Cancel",
	]);
});

test("unsafe pending commands offer Allow once first and no batch save", async () => {
	const commands = [{ index: 0, command: "ENV=value tool inspect", name: "tool", reason: "assignment", allowedOnce: false }];
	let prompts = 0;
	const decision = await selectBashDecision({ ui: {
		select: async (_title: string, options: string[]) => {
			assert.equal(options.some((label) => /Allow for this session|Allow all pending/.test(label)), false);
			if (++prompts === 1) {
				assert.deepEqual(options, ["Allow once", "Save allow rule…", "Deny", "Inspect command…"]);
				return "Save allow rule…";
			}
			if (prompts === 2) return "Cancel";
			return "Allow once";
		},
	} }, { commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any);
	assert.deepEqual(decision, { type: "allow-once" });
	assert.equal(prompts, 3);
});
