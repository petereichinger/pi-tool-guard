import assert from "node:assert/strict";
import test from "node:test";

import {
	compileBashArgumentRule,
	findBashArgumentCandidates,
	type BashArgumentCandidate,
	type BashArgumentChoice,
} from "../extensions/tool-guard/bash-argument-rules.ts";

async function rule(command: string, entries: [number, BashArgumentChoice][]): Promise<RegExp> {
	return new RegExp(compileBashArgumentRule(command, await findBashArgumentCandidates(command), new Map(entries)));
}

test("discovers plain standalone numbers and relative path-shaped arguments with source offsets", async () => {
	const command = " tool\t-n 0012 docs/readme.md README.md plain --out=file.md -flag.md 3.14 .env a+b/@file%20.md ";
	const candidates = await findBashArgumentCandidates(command);
	assert.deepEqual(candidates.map(({ argumentIndex, value, kind }) => ({ argumentIndex, value, kind })), [
		{ argumentIndex: 1, value: "0012", kind: "number" },
		{ argumentIndex: 2, value: "docs/readme.md", kind: "path" },
		{ argumentIndex: 3, value: "README.md", kind: "path" },
		{ argumentIndex: 7, value: "3.14", kind: "path" },
		{ argumentIndex: 8, value: ".env", kind: "path" },
		{ argumentIndex: 9, value: "a+b/@file%20.md", kind: "path" },
	]);
	for (const candidate of candidates) assert.equal(command.slice(candidate.start, candidate.end), candidate.value);
});

test("does not generalize flags, quoted or escaped arguments, bare words, or unsafe paths", async () => {
	for (const value of [
		"-1", "+12", "--count=12", "--file=docs/a.md", "-docs/a.md", "+docs/a.md", "@docs/a.md", "plain", "123abc", "file.",
		"/tmp/a.md", "./a.md", "../a.md", "docs/./a.md", "docs/../a.md", "docs//a.md", "docs/",
		"C:/a.md", "https://host/a.md", "'12'", '"docs/a.md"', "docs/\\a.md", "'docs/a b.md'",
	]) {
		assert.deepEqual(await findBashArgumentCandidates(`tool ${value}`), [], value);
	}
	const candidates = await findBashArgumentCandidates("tool 'fixed argument' \"fixed\" 12 docs/a.md");
	assert.deepEqual(candidates.map(({ argumentIndex }) => argumentIndex), [2, 3]);
});

test("rejects whole commands with compound structure, redirects, assignments, or dynamic pieces", async () => {
	for (const command of [
		"", "# tool 12", "tool 12;", "tool 12 &", "tool 12; other", "tool 12 && other", "tool 12 || other",
		"tool 12 | other", "(tool 12)", "{ tool 12; }", "! tool 12", "if true; then tool 12; fi",
		"for x in a; do tool 12; done", "while true; do tool 12; done", "f() { tool 12; }",
		"tool 12 > out.md", "tool 12 < in.md", "tool 12 2>/dev/null", "tool 12 <<< text", "tool 12 <<EOF\nx\nEOF",
		"X=1 tool 12", "tool 12 $X", 'tool 12 "$X"', "tool 12 ${X:-default}", "tool 12 $(other)",
		"tool 12 `other`", "tool 12 $((1+2))", "tool 12 <(other)", "tool 12 *.md", "tool 12 a?.md",
		"tool 12 [ab].md", "tool 12 {a,b}.md", "tool 12 ~/a.md", "tool 12 # comment", "tool 12\n",
		"tool 12\nother", "tool 12\r", "tool 12\0", "tool 'unterminated 12",
		"tool == 12", "tool =~ 12", "tool $ 12", "tool\\ 12", "tool 12\\ 34",
	]) {
		assert.deepEqual(await findBashArgumentCandidates(command), [], command);
	}
});

test("preserves fixed Unicode arguments and uses JavaScript string offsets", async () => {
	const command = "tool '😀' café.md 12 docs/a.md";
	const candidates = await findBashArgumentCandidates(command);
	assert.deepEqual(candidates.map(({ argumentIndex, value }) => ({ argumentIndex, value })), [
		{ argumentIndex: 2, value: "12" },
		{ argumentIndex: 3, value: "docs/a.md" },
	]);
	for (const candidate of candidates) assert.equal(command.slice(candidate.start, candidate.end), candidate.value);
	const regex = new RegExp(compileBashArgumentRule(command, candidates, new Map([[2, { kind: "number" }]])));
	assert.ok(regex.test(command.replace("12", "99")));
	assert.equal(regex.test(command.replace("café", "cafe")), false);
});

test("number rules preserve every unselected byte and use strict full-string anchors", async () => {
	const command = " tool\t-n 0012 docs/a.md 99 ";
	const regex = await rule(command, [[1, { kind: "number" }]]);
	for (const value of ["0", "9", "00234", "9".repeat(1000)]) {
		assert.ok(regex.test(command.replace("0012", value)), value);
	}
	for (const value of ["", "-12", "+12", "1.2", "1e3", "１２", "12 34", "12\t34", "12; other", "$(other)"]) {
		assert.equal(regex.test(command.replace("0012", value)), false, value);
	}
	for (const other of [command.trim(), command.replace("\t", " "), command.replace("99", "100"), `${command}\n`, `${command}\r\n`, `x${command}`, `${command}other`]) {
		assert.equal(regex.test(other), false, JSON.stringify(other));
	}
	assert.equal(regex.exec(command)?.length, 1);
});

test("path placeholders allow subfolders while keeping the original prefix and suffix literal", async () => {
	const regex = await rule("tool docs/original.md", [[0, { kind: "path", pattern: "docs/<anypath>.md" }]]);
	for (const value of ["docs/a.md", "docs/sub/folder/a.md", "docs/.hidden.md", "docs/a+b@%_-.md", "docs/sub/-name.md"]) {
		assert.ok(regex.test(`tool ${value}`), value);
	}
	for (const value of ["other/a.md", "docs/a.txt", "docs/.md", "docs/aXmd", "docs/a.md.bak"]) {
		assert.equal(regex.test(`tool ${value}`), false, value);
	}
	assert.equal(regex.exec("tool docs/sub/a.md")?.length, 1);
});

test("path rules reject shell syntax, extra arguments, absolute paths, and traversal", async () => {
	const regex = await rule("tool docs/a.md", [[0, { kind: "path", pattern: "<anypath>" }]]);
	for (const value of ["a", "123", "a.md", "a/b/c.md", ".env", "a..", "...", "x/-flag"]) {
		assert.ok(regex.test(`tool ${value}`), value);
	}
	for (const value of [
		"", "-a.md", "--help", "+a.md", "@a.md", "/a.md", "//a.md", "a/", "a//b", ".", "..", "./a", "../a", "a/.", "a/..",
		"a/./b", "a/../b", "a/.../../b", "a b", "a\tb", "a\nb", "a\rb", "a\0b", "é.md", "a\u007fb",
		"a;other", "a|other", "a&&other", "a>b", "a<b", "a&", "$(other)", "`other`", "$HOME/a", "~/a",
		"a*.md", "a?.md", "a[bc]", "a{b,c}", "a\\b", "'a'", '"a"', "a#b", "a!b", "a:b", "a=b",
	]) {
		assert.equal(regex.test(`tool ${value}`), false, JSON.stringify(value));
	}
	assert.equal(regex.test("tool docs/a.md\n"), false);
});

test("full-path guards also protect placeholder boundaries inside components", async () => {
	for (const [command, pattern, allowed, rejected] of [
		["tool a.md", "<anypath>.md", "tool sub/a.md", "tool ../a.md"],
		["tool .a/file.md", ".<anypath>", "tool .hidden/file.md", "tool ../file.md"],
		["tool docs/a.md", "docs/<anypath>", "tool docs/sub/a.md", "tool docs/../a.md"],
		["tool a./file.md", "<anypath>./file.md", "tool sub/a./file.md", "tool ../file.md"],
		["tool docs/a.md", "docs/<anypath>.md", "tool docs/sub/a.md", "tool docs/./a.md"],
		["tool docsa.md", "docs<anypath>.md", "tool docsabc/a.md", "tool docs/a.md"],
		["tool docs/a.md", "docs/<anypath>.md", "tool docs/...a.md", "tool docs/...md"],
	]) {
		const regex = await rule(command, [[0, { kind: "path", pattern }]]);
		assert.ok(regex.test(allowed), pattern);
		assert.equal(regex.test(rejected), false, pattern);
	}
});

test("supports several choices keyed by argument index rather than candidate position", async () => {
	const command = "tool --count 12 --input docs/a.md 99 output.txt";
	const regex = await rule(command, [
		[5, { kind: "path", pattern: "<anypath>.txt" }],
		[1, { kind: "number" }],
		[3, { kind: "path", pattern: "docs/<anypath>.md" }],
	]);
	assert.ok(regex.test("tool --count 2 --input docs/sub/b.md 99 new.txt"));
	assert.equal(regex.test("tool --count 2 --input docs/sub/b.md 100 new.txt"), false);
	assert.equal(regex.test("tool --count 2 --input docs/sub/b.md 99 --help.txt"), false);
});

test("escapes fixed regex metacharacters and leaves static quotes unchanged", async () => {
	const command = "tool 'fixed.*(x)[y]?$^|+' \"literal\" 12 docs/a+b.md";
	const regex = await rule(command, [[2, { kind: "number" }], [3, { kind: "path", pattern: "docs/a+<anypath>.md" }]]);
	assert.ok(regex.test(command));
	assert.ok(regex.test(command.replace("12", "24").replace("a+b.md", "a+c.md")));
	assert.equal(regex.test(command.replace("a+b.md", "ac.md")), false);
	assert.equal(regex.test(command.replace("fixed.*(x)", "fixedanythingx")), false);
	assert.equal(regex.test(command.replace('"literal"', "literal")), false);
});

test("invalid patterns and patterns that do not match the original argument throw", async () => {
	const command = "tool docs/a.md";
	const candidates = await findBashArgumentCandidates(command);
	for (const pattern of [
		"", "docs/a.md", "*", "<anypath><anypath>", "docs/<anypath>/<anypath>", "other/<anypath>.md",
		"docs/<anypath>.txt", "docs/a.md<anypath>", "../<anypath>", "/<anypath>", "--<anypath>",
		"docs//<anypath>", "docs/<anypath>.*", "docs/<anypath> a", "docs/<anypath>\n", "docs/<anypath>$",
	]) {
		assert.throws(() => compileBashArgumentRule(command, candidates, new Map([[0, { kind: "path", pattern }]])), Error, pattern);
	}
});

test("rejects empty choices, wrong kinds, missing indices, and forged or stale candidates", async () => {
	const command = "tool 12 docs/a.md";
	const candidates = await findBashArgumentCandidates(command);
	assert.throws(() => compileBashArgumentRule(command, candidates, new Map()), Error);
	assert.throws(() => compileBashArgumentRule(command, candidates, new Map([[0, { kind: "path", pattern: "<anypath>" }]])), Error);
	assert.throws(() => compileBashArgumentRule(command, candidates, new Map([[1, { kind: "number" }]])), Error);
	assert.throws(() => compileBashArgumentRule(command, candidates, new Map([[2, { kind: "number" }]])), Error);
	assert.throws(() => compileBashArgumentRule(command, [], new Map([[0, { kind: "number" }]])), Error);
	for (const patch of [
		{ start: 0 }, { end: 99 }, { value: "13" }, { argumentIndex: 1 }, { kind: "path" as const },
	]) {
		const forged: BashArgumentCandidate[] = [{ ...candidates[0], ...patch }, candidates[1]];
		assert.throws(() => compileBashArgumentRule(command, forged, new Map([[0, { kind: "number" }]])), Error);
	}
	assert.throws(() => compileBashArgumentRule(command, [...candidates, candidates[0]], new Map([[0, { kind: "number" }]])), Error);
	assert.throws(() => compileBashArgumentRule(command.replace("12", "13"), candidates, new Map([[0, { kind: "number" }]])), Error);
	assert.throws(() => compileBashArgumentRule(`${command}; other`, candidates, new Map([[0, { kind: "number" }]])), Error);
	assert.throws(() => compileBashArgumentRule(`X=1 ${command}`, candidates, new Map([[0, { kind: "number" }]])), Error);
});

test("discovery snapshots remain valid after more parses", async () => {
	const command = "tool 12 docs/a.md";
	const candidates = await findBashArgumentCandidates(command);
	await Promise.all(Array.from({ length: 50 }, (_, index) => findBashArgumentCandidates(`other ${index} other/file.md`)));
	const regex = new RegExp(compileBashArgumentRule(command, candidates, new Map([[0, { kind: "number" }]])));
	assert.ok(regex.test("tool 999 docs/a.md"));
});

test("long path failures do not cause nested wildcard backtracking", { timeout: 2000 }, async () => {
	const regex = await rule("tool docs/a.md", [[0, { kind: "path", pattern: "docs/<anypath>.md" }]]);
	const long = "a".repeat(100_000);
	assert.ok(regex.test(`tool docs/${long}.md`));
	assert.equal(regex.test(`tool docs/${long}.txt`), false);
	assert.equal(regex.test(`tool docs/${"a/".repeat(10_000)}../a.md`), false);
});
