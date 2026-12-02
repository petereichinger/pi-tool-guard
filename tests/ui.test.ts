import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compileBashArgumentPattern, matchesBashArgumentPattern, parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { editShellAllowRuleTui } from "../extensions/tool-guard/shell-rule-tui.ts";
import { editWriteAllowRuleTui } from "../extensions/tool-guard/write-rule-tui.ts";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { selectBashDecision } from "../extensions/tool-guard/ui.ts";
import type { BashRule, LoadedConfigState } from "../extensions/tool-guard/types.ts";

import { bashApprovalWithEditor, control, customUI, down, up, enter, ctrlEnter, tab, backTab, esc, paste, right, left, pageDown } from "./fixtures/rule-tui.ts";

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

}

test("TUI makes one exact flag optional without widening the rest", async () => {
	const command = "fd -H -d 3 . ~/docs";
	const parsed = await parseBashArgumentCommand(command);
	const tui = customUI((screen) => {
		const { select, press } = control(screen);
		select("[Exact] -H");
		select("Make flag optional");
		press(ctrlEnter);
	});
	const result = await editShellAllowRuleTui(tui, command, parsed, ["session"], false);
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

test("TUI unordered lists require explicit selection", async () => {
	const command = "gh pr view 13310 --json state,title";
	const parsed = (await parseBashArgumentCommand(command))!;
	const exact = customUI((screen) => control(screen).press(ctrlEnter));
	assert.deepEqual(await editShellAllowRuleTui(exact, command, parsed, ["session"], false), { type: "save", scope: "session", mode: "exact" });
	const ui = customUI((screen) => {
		const { select, view } = control(screen);
		select("[Exact] state,title");
		select("Match as unordered list");
		assert.match(view(), /\[Unordered list\]/);
		select("Save & allow · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, parsed, ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	assert.ok(result.pattern.arguments.some((arg) => arg.kind === "unordered-list"));
});

test("TUI exposes grouped unordered-list candidates without combining group rules", async () => {
	const command = "tool --tag=a,b --tag=c,d";
	const ui = customUI((screen) => {
		const { select, rows } = control(screen);
		select("[Exact list] --tag=a,b --tag=c,d");
		select("Edit individually…");
		select("[Exact] --tag=a,b");
		select("Match as unordered list");
		select("[Exact] --tag=c,d");
		assert.ok(rows().includes("Match as unordered list"));
		assert.ok(!rows().includes("Custom regex…"));
		select("Match as unordered list");
		select("Save & allow · Session");
	});
	const result = await editShellAllowRuleTui(ui, command, await parseBashArgumentCommand(command), ["session"], false);
	assert.ok(result?.type === "save" && result.mode === "arguments");
	assert.equal(result.pattern.arguments.filter((arg) => arg.kind === "unordered-list").length, 2);
});

test("TUI shows decoded additions and update only the original scope", async () => {
	const command = `tool --fields='["old","new,value",""]'`;
	const parsed = (await parseBashArgumentCommand(command))!;
	const update = { scope: "directory" as const,
		additions: [{ index: 0, argument: "--fields", values: ["new,value", ""] }] };
	const ui = customUI((screen) => {
		const { press, view } = control(screen);
		assert.match(view(), /\[Unordered list\] +--fields=/);
		assert.match(view(), /Add: "new,value", ""/);
		press(tab);
		assert.match(view(), /Update rule · Directory/);
		press(ctrlEnter);
	});
	assert.deepEqual(await editShellAllowRuleTui(ui, command, parsed, ["session", "directory", "global"], true, update), { type: "expand-set-rule" });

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

test("the terminal batch session option uses the pending command indicators", async () => {
	const commands = await Promise.all(["pwd", "npm install foo", "npm test", "already allowed"].map(async (command, index) => ({
		cliFacts: (await analyzeBash(command, process.cwd())).commands[0]!.cliFacts,
		command, index, name: command.split(" ")[0]!,
		reason: ["not shown", "no matching Bash allow rule", "test approval", "not shown"][index]!, allowedOnce: index === 3,
	})));
	const editor = customUI((screen) => {
		const { select } = control(screen);
		select("Advanced…");
		select("Allow all pending for this session (exact commands)");
	});
	const ui = bashApprovalWithEditor(editor, (screen) => {
		const text = stripTerminalSequences(screen.render(120).join("\n"));
		assert.match(text, /^.\* npm install foo +Approval required: no matching Bash allow rule$/m);
		assert.match(text, /^   npm test +Approval required: test approval$/m);
		assert.doesNotMatch(text, /not shown/);
		assert.match(text, /^   pwd +Allowed$/m);
		assert.match(text, /^   already allowed +Allowed once$/m);
		assert.match(text, /For all pending: Save allow rule…/);
		control(screen).press(down, enter);
	});
	const decision = await selectBashDecision(
		{ mode: "tui", ui }, { commands, pendingDangerous: commands.slice(1, 3) },
		{ parserAvailable: true, commands }, 1, {} as any,
	);
	assert.deepEqual(decision, { type: "allow-session" });
});

test("RPC offers exact session approval but no editor or batch action", async () => {
	const commands = await Promise.all(["tool inspect", "tool check"].map(async (command, index) => ({
		...(await analyzeBash(command)).commands[0]!,
		index, reason: "unknown command", allowedOnce: false,
		getArgumentCommand: () => assert.fail("Exact approval must not parse editor arguments"),
	})));
	let prompts = 0;
	const decision = await selectBashDecision(
		{ mode: "rpc", ui: {
			select: async (title: string, options: string[]) => {
				prompts++;
				assert.deepEqual(options, ["Allow for this session", "Allow once", "Deny", "Inspect command…"]);
				assert.doesNotMatch(title, /Save allow rule|For all pending/);
				return "Allow for this session";
			},
			custom: async () => assert.fail("RPC must not use the custom TUI"),
		} },
		{ commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any,
		{ scope: "session", additions: [{ index: 0, argument: "--fields", values: ["new"] }] },
	);
	assert.deepEqual(decision, { type: "save", scope: "session", mode: "exact" });
	assert.equal(prompts, 1);
});

for (const [response, type] of [["Allow once", "allow-once"], ["Save allow rule…", "block"]]) {
	test(`RPC unsavable command offers Allow once first and handles ${response}`, async () => {
		const commands = [{ index: 0, command: "ENV=value tool inspect", name: "tool", reason: "assignment", allowedOnce: false }];
		const decision = await selectBashDecision({ mode: "rpc", ui: {
			select: async (_title: string, options: string[]) => {
				assert.deepEqual(options, ["Allow once", "Deny", "Inspect command…"]);
				return response;
			},
		} }, { commands, pendingDangerous: commands }, { parserAvailable: true, commands }, 0, {} as any);
		assert.deepEqual(decision, { type });
	});
}
