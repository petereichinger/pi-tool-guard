import assert from "node:assert/strict";
import test from "node:test";

import { pathShapeSource, suggestedGroups, urlShapeSource, type Group } from "../extensions/tool-guard/bash-argument-groups.ts";
import { parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { fullMatchRegex } from "../extensions/tool-guard/regex.ts";

async function groups(command: string): Promise<Group[]> {
	const parsed = await parseBashArgumentCommand(command);
	assert.ok(parsed, command);
	return suggestedGroups(parsed);
}

test("preserves adjacent path and number runs with exclusive end indices", async () => {
	assert.deepEqual(await groups("example a.txt b.txt --limit 1 2 foo c.md d.md"), [
		{ start: 0, end: 2, kind: "path" },
		{ start: 3, end: 5, kind: "number" },
		{ start: 6, end: 8, kind: "path" },
	]);
	assert.deepEqual(await groups("tool a.md 1 https://host/x plain"), []);
});

test("classifies decoded quoted, escaped, Unicode, and absolute paths", async () => {
	assert.deepEqual(await groups("tool 'docs/a b.md' docs/c\\ d.md /tmp/e ./f ../g café.md 'C:\\src\\h.md'"), [
		{ start: 0, end: 7, kind: "path" },
	]);
	assert.deepEqual(await groups('tool /tmp/a /tmp/b "001" 2\\3'), [
		{ start: 0, end: 2, kind: "path" },
		{ start: 2, end: 4, kind: "number" },
	]);
});

test("recognizes decoded URLs separately from paths", async () => {
	assert.deepEqual(await groups("tool 'https://host/a?b=c' https://other/b git+ssh://host/repo docs/a docs/b"), [
		{ start: 0, end: 3, kind: "url" },
		{ start: 3, end: 5, kind: "path" },
	]);
});

test("groups consecutive repetitions of the same attached long option", async () => {
	assert.deepEqual(await groups("tool --file=a.md '--file=b c.md' --other=x --file=c --file=d --count=1 --count=2"), [
		{ start: 0, end: 2, kind: "options", option: { name: "--file", style: "attached" } },
		{ start: 3, end: 5, kind: "options", option: { name: "--file", style: "attached" } },
		{ start: 5, end: 7, kind: "options", option: { name: "--count", style: "attached" } },
	]);
	assert.deepEqual(await groups("tool --flag --flag --one=x --two=y -I=a -I=b"), []);
});

test("groups only allowlisted separate option-value pairs", async () => {
	for (const executable of ["gcc", "g++", "clang", "clang++", "'/usr/bin/clang'"]) {
		assert.deepEqual(await groups(`${executable} -I include -I 'other include' -L lib main.c`), [
			{ start: 0, end: 4, kind: "options", option: { name: "-I", style: "separate" } },
			{ start: 4, end: 6, kind: "options", option: { name: "-L", style: "separate" } },
		]);
	}
	assert.deepEqual(await groups("rg -g '*.ts' -g '*.md' --glob '!vendor/**' needle"), [
		{ start: 0, end: 4, kind: "options", option: { name: "-g", style: "separate" } },
		{ start: 4, end: 6, kind: "options", option: { name: "--glob", style: "separate" } },
	]);
});

test("does not guess separate options or consume missing values and flags", async () => {
	for (const command of [
		"tool -I include -I other", "gcc -o output", "rg --unknown value", "rg -g", "gcc -I -L", "rg -g --hidden",
	]) assert.deepEqual(await groups(command), [], command);
	assert.deepEqual(await groups("gcc -I -- a.md b.md"), [{ start: 2, end: 4, kind: "path" }]);
});

test("keeps the entire literal separator tail together", async () => {
	for (const [tail, kind] of [
		["a.md b.md", "path"], ["'1' 2 003", "number"], ["https://host/a https://host/b", "url"],
		["a.md 1 plain", "operands"], ["--flag --other", "operands"], ["plain", "operands"],
		["a.md -- b.md", "operands"], ["--file=a --file=b", "operands"],
	] as const) {
		const parsed = await parseBashArgumentCommand(`tool -v -- ${tail}`);
		assert.ok(parsed);
		assert.deepEqual(suggestedGroups(parsed), [{ start: 2, end: parsed.arguments.length, kind }], tail);
	}
	assert.deepEqual(await groups("tool a.md b.md --"), [{ start: 0, end: 2, kind: "path" }]);
	assert.deepEqual(await groups("tool -- a.md"), [{ start: 1, end: 2, kind: "path" }]);
});

test("only raw literal -- starts the operand tail", async () => {
	assert.deepEqual(await groups("tool '--' plain other"), []);
	assert.deepEqual(await groups("tool \\-\\- plain other"), []);
});

test("marks Git add pathspecs without hiding preceding options", async () => {
	assert.deepEqual(await groups("git add -- asdf.txt blubb.md"), [
		{ start: 2, end: 4, kind: "path", pathspecs: true },
	]);
	assert.deepEqual(await groups("git add -v -- a.txt b.txt"), [
		{ start: 3, end: 5, kind: "path", pathspecs: true },
	]);
	assert.deepEqual(await groups("git add -- plain -flag"), [
		{ start: 2, end: 4, kind: "operands", pathspecs: true },
	]);
	assert.deepEqual(await groups("git add a.md b.md"), [{ start: 1, end: 3, kind: "path", pathspecs: true }]);
	assert.deepEqual(await groups("git diff -- a.md b.md"), [{ start: 2, end: 4, kind: "path" }]);
});

test("does not classify expansions from their raw spelling or parser hint", async () => {
	assert.deepEqual(await groups('tool "${input}" "${output}"'), []);
	assert.deepEqual(await groups('rg -g "$pattern"'), []);
	assert.deepEqual(await groups('tool -- a.md "$input"'), [{ start: 1, end: 3, kind: "operands" }]);
	assert.deepEqual(suggestedGroups({ executable: "tool", arguments: [
		{ raw: '"$a"', value: "/tmp/a", kind: "expansion" },
		{ raw: '"$b"', value: "/tmp/b", kind: "expansion" },
	] }), []);
});

test("undefined commands and empty argument lists have no suggestions", async () => {
	assert.deepEqual(suggestedGroups(undefined), []);
	assert.deepEqual(await groups("tool"), []);
});

test("exported regex bodies match the same decoded path and URL shapes", async () => {
	const path = fullMatchRegex(pathShapeSource);
	const url = fullMatchRegex(urlShapeSource);
	for (const [source, regex, kind] of [[pathShapeSource, path, "path"], [urlShapeSource, url, "url"]] as const) {
		assert.ok(!source.startsWith("^") && !source.endsWith("$"));
		const values = kind === "path"
			? ["docs/a b.md", "/tmp/file", "./file", "../file", "café.md", "C:\\src\\file", ".env", ".", ".."]
			: ["https://host/a?b=c", "http://host", "git+ssh://host/repo", "file:///tmp/a"];
		for (const value of values) {
			assert.ok(regex.test(value), value);
			assert.deepEqual(await groups(`tool '${value}' '${value}'`), [{ start: 0, end: 2, kind }]);
		}
		for (const value of ["-a.md", "--file=docs/a", "--url=https://host", "-https://host", "plain", "", "a\nb.md"])
			assert.equal(regex.test(value), false, value);
	}
	assert.equal(path.test("https://host/a.md"), false);
	assert.equal(url.test("/tmp/a.md"), false);
});
