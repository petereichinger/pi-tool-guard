import assert from "node:assert/strict";
import test from "node:test";

import {
	compileBashArgumentPattern,
	createBashArgumentPattern,
	formatBashArgumentPattern,
	matchesBashArgumentPattern,
	parseBashArgumentCommand,
	type BashArgumentChoice,
	type BashArgumentPattern,
	type BashArgumentCommand,
	type CompiledBashArgumentPattern,
} from "../extensions/tool-guard/bash-argument-rules.ts";
import { escapeRegExp } from "../extensions/tool-guard/regex.ts";

async function literal(command: string): Promise<BashArgumentCommand> {
	const parsed = await parseBashArgumentCommand(command);
	assert.ok(parsed, JSON.stringify(command));
	return parsed;
}

async function pattern(command: string, entries: [number, BashArgumentChoice][]): Promise<CompiledBashArgumentPattern> {
	return compileBashArgumentPattern(createBashArgumentPattern(await literal(command), new Map(entries)));
}

async function matches(compiled: CompiledBashArgumentPattern, command: string): Promise<boolean> {
	const parsed = await parseBashArgumentCommand(command);
	return parsed !== undefined && matchesBashArgumentPattern(compiled, parsed);
}

test("parses static arguments and offers shortcuts only for plain numbers and relative paths", async () => {
	assert.deepEqual(await literal(" tool\t-n 0012 docs/readme.md README.md plain --out=file.md -flag.md 3.14 .env a+b/@file%20.md "), {
		executable: "tool",
		arguments: [
			{ raw: "-n", value: "-n" },
			{ raw: "0012", value: "0012", kind: "number" },
			{ raw: "docs/readme.md", value: "docs/readme.md", kind: "path" },
			{ raw: "README.md", value: "README.md", kind: "path" },
			{ raw: "plain", value: "plain" },
			{ raw: "--out=file.md", value: "--out=file.md" },
			{ raw: "-flag.md", value: "-flag.md" },
			{ raw: "3.14", value: "3.14", kind: "path" },
			{ raw: ".env", value: ".env", kind: "path" },
			{ raw: "a+b/@file%20.md", value: "a+b/@file%20.md", kind: "path" },
		],
	});
	assert.deepEqual(await literal("tool"), { executable: "tool", arguments: [] });
});

test("keeps raw spelling and decodes quotes, concatenations, escapes, Unicode, and empty arguments", async () => {
	assert.deepEqual(await literal("'to'ol '12' \"docs/a.md\" a'b'c '' \"\" '😀' café.md a\\+b \"a\\q\" \"\\$HOME\""), {
		executable: "'to'ol",
		arguments: [
			{ raw: "'12'", value: "12" },
			{ raw: '"docs/a.md"', value: "docs/a.md" },
			{ raw: "a'b'c", value: "abc" },
			{ raw: "''", value: "" },
			{ raw: '""', value: "" },
			{ raw: "'😀'", value: "😀" },
			{ raw: "café.md", value: "café.md" },
			{ raw: "a\\+b", value: "a+b" },
			{ raw: '"a\\q"', value: "a\\q" },
			{ raw: '"\\$HOME"', value: "$HOME" },
		],
	});
});

test("escaped spaces form one static literal, not an argument boundary", async () => {
	assert.deepEqual(await literal("tool a\\ b"), { executable: "tool", arguments: [{ raw: "a\\ b", value: "a b" }] });
	assert.deepEqual(await literal("tool\\ 12"), { executable: "tool\\ 12", arguments: [] });
});

test("does not offer shortcuts for flags, quoted literals, bare words, or unsafe paths", async () => {
	for (const value of [
		"-1", "+12", "--count=12", "--file=docs/a.md", "-docs/a.md", "+docs/a.md", "@docs/a.md", "plain", "123abc", "file.",
		"/tmp/a.md", "./a.md", "../a.md", "docs/./a.md", "docs/../a.md", "docs//a.md", "docs/",
		"C:/a.md", "https://host/a.md", "'12'", '"docs/a.md"', "docs/\\a.md", "'docs/a b.md'",
	]) {
		assert.equal((await literal(`tool ${value}`)).arguments[0].kind, undefined, value);
	}
});

test("rejects compound structure, redirects, assignments, expansions, and unsupported nodes", async () => {
	for (const command of [
		"", "# tool 12", "tool 12;", "tool 12 &", "tool 12; other", "tool 12 && other", "tool 12 || other",
		"tool 12 | other", "(tool 12)", "{ tool 12; }", "! tool 12", "if true; then tool 12; fi",
		"for x in a; do tool 12; done", "while true; do tool 12; done", "f() { tool 12; }",
		"tool 12 > out.md", "tool 12 < in.md", "tool 12 2>/dev/null", "tool 12 <<< text", "tool 12 <<EOF\nx\nEOF",
		"X=1 tool 12", "X=1", "tool 12 $X", "tool 12 ${X:-default}", 'tool 12 "${X:-default}"', "tool 12 $(other)",
		"tool 12 `other`", "tool 12 $((1+2))", "tool 12 <(other)", "tool 12 *.md", "tool 12 a?.md",
		"tool 12 [ab].md", "tool 12 {a,b}.md", "tool 12 {1..3}", "tool 12 ~other/a.md", "tool 12 ~+/a.md", "tool 12 ~/a*.md", "tool x=~/a.md", "tool 12 # comment", "tool 12\n",
		"tool 12\nother", "tool 12\r", "tool 12\0", "tool 'unterminated 12",
		"tool == 12", "tool =~ 12", "tool $ 12",
		"declare x=1", "export x=1", "local x=1", "unset x", "'export' x=1", "tool $'12'", 'tool $"12"',
		"tool a$'12'", "tool a``b", "$TOOL 12", "$(tool) 12", "tool 'a\nb'", "tool 'a\0b'",
	]) {
		assert.equal(await parseBashArgumentCommand(command), undefined, JSON.stringify(command));
	}
});

test("a home-relative argument can stay exact while the depth varies", async () => {
	const path = "~/.config/pi/agent/extensions";
	const source = `fd -H -d 3 . ${path}`;
	const parsed = await literal(source);
	assert.equal(parsed.arguments[2].kind, "number");
	assert.deepEqual(parsed.arguments[4], { raw: path, value: path, kind: "expansion" });
	const compiled = await pattern(source, [[2, { kind: "number" }]]);
	assert.equal(await matches(compiled, source.replace(" 3 ", " 4 ")), true);
	for (const alternate of [`"${path}"`, "/home/pete/.config/pi/agent/extensions", "~/other"]) {
		assert.equal(await matches(compiled, source.replace(path, alternate)), false);
	}
});

test("quoted variable references can stay exact while a literal argument varies", async () => {
	const compiled = await pattern('tool 12 "$input"', [[0, { kind: "number" }]]);
	assert.ok(await matches(compiled, 'tool 99 "$input"'));
	assert.equal(await matches(compiled, 'tool 99 "$output"'), false);
	assert.equal(await matches(compiled, 'tool 99 "${input}"'), false);
	assert.equal(await matches(compiled, "tool 99 '$input'"), false);
});

test("variable reference and literal regexes cannot match each other's argument class", async () => {
	const expansion = await pattern('tool "$input"', [[0, { kind: "expansion-regex", source: ".*" }]]);
	assert.ok(await matches(expansion, 'tool "${output}"'));
	assert.equal(await matches(expansion, "tool '$input'"), false);
	assert.equal(await matches(expansion, 'tool "${input:-fallback}"'), false);
	const literal = await pattern("tool '$input'", [[0, { kind: "regex", source: ".*" }]]);
	assert.ok(await matches(literal, "tool '$output'"));
	assert.equal(await matches(literal, 'tool "$output"'), false);
});

test("exact arguments and executable keep raw spelling while separator whitespace is irrelevant", async () => {
	const compiled = await pattern(" tool\t-n 0012 'fixed argument' 99 ", [[1, { kind: "number" }]]);
	for (const command of ["tool -n 0 'fixed argument' 99", "\ttool  -n\t999 'fixed argument' 99\t"]) {
		assert.ok(await matches(compiled, command), command);
	}
	for (const command of [
		"'tool' -n 12 'fixed argument' 99", 'tool -n 12 "fixed argument" 99', "tool -n 12 'fixed argument' 100",
		"tool -n 12 'fixed argument'", "tool -n 12 'fixed argument' 99 extra", "tool -N 12 'fixed argument' 99",
	]) assert.equal(await matches(compiled, command), false, command);
});

test("number rules match only one complete plain numeric argument", async () => {
	const compiled = await pattern("tool 0012", [[0, { kind: "number" }]]);
	for (const value of ["0", "9", "00234", "9".repeat(1000)]) assert.ok(await matches(compiled, `tool ${value}`), value);
	for (const value of ["", "-12", "+12", "1.2", "1e3", "１２", "12 34", "12\t34", "12; other", "$(other)", "'12'", '"12"']) {
		assert.equal(await matches(compiled, `tool ${value}`), false, value);
	}
});

test("path placeholders allow subfolders while keeping prefixes and suffixes literal", async () => {
	const compiled = await pattern("tool docs/original.md", [[0, { kind: "path", pattern: "docs/<anypath>.md" }]]);
	for (const value of ["docs/a.md", "docs/sub/folder/a.md", "docs/.hidden.md", "docs/a+b@%_-.md", "docs/sub/-name.md"]) {
		assert.ok(await matches(compiled, `tool ${value}`), value);
	}
	for (const value of ["other/a.md", "docs/a.txt", "docs/.md", "docs/aXmd", "docs/a.md.bak"]) {
		assert.equal(await matches(compiled, `tool ${value}`), false, value);
	}
});

test("path rules preserve plain relative-path constraints", async () => {
	const compiled = await pattern("tool docs/a.md", [[0, { kind: "path", pattern: "<anypath>" }]]);
	for (const value of ["a", "123", "a.md", "a/b/c.md", ".env", "a..", "...", "x/-flag"]) {
		assert.ok(await matches(compiled, `tool ${value}`), value);
	}
	for (const value of [
		"", "-a.md", "--help", "+a.md", "@a.md", "/a.md", "//a.md", "a/", "a//b", ".", "..", "./a", "../a", "a/.", "a/..",
		"a/./b", "a/../b", "a/.../../b", "a b", "a\tb", "a\nb", "a\rb", "a\0b", "é.md", "a\u007fb",
		"a;other", "a|other", "a&&other", "a>b", "a<b", "a&", "$(other)", "`other`", "$HOME/a", "~/a",
		"a*.md", "a?.md", "a[bc]", "a{b,c}", "a\\b", "'a'", '"a"', "a#b", "a!b", "a:b", "a=b",
	]) assert.equal(await matches(compiled, `tool ${value}`), false, JSON.stringify(value));
});

test("full-path guards protect placeholder boundaries inside components", async () => {
	for (const [command, path, allowed, rejected] of [
		["tool a.md", "<anypath>.md", "tool sub/a.md", "tool ../a.md"],
		["tool .a/file.md", ".<anypath>", "tool .hidden/file.md", "tool ../file.md"],
		["tool docs/a.md", "docs/<anypath>", "tool docs/sub/a.md", "tool docs/../a.md"],
		["tool a./file.md", "<anypath>./file.md", "tool sub/a./file.md", "tool ../file.md"],
		["tool docs/a.md", "docs/<anypath>.md", "tool docs/sub/a.md", "tool docs/./a.md"],
		["tool docsa.md", "docs<anypath>.md", "tool docsabc/a.md", "tool docs/a.md"],
		["tool docs/a.md", "docs/<anypath>.md", "tool docs/...a.md", "tool docs/...md"],
	]) {
		const compiled = await pattern(command, [[0, { kind: "path", pattern: path }]]);
		assert.ok(await matches(compiled, allowed), path);
		assert.equal(await matches(compiled, rejected), false, path);
	}
});

test("custom regex is available for every literal, matches decoded values, and has strict anchors", async () => {
	for (const raw of ["plain", "--count=12", "'two words'", '"two words"', "a'b'c", "'😀'", "'a.*(x)[y]?$^|+'", "''", '""']) {
		const command = await literal(`tool ${raw}`);
		const source = escapeRegExp(command.arguments[0].value);
		const compiled = compileBashArgumentPattern(createBashArgumentPattern(command, new Map([[0, { kind: "regex", source }]])));
		assert.ok(matchesBashArgumentPattern(compiled, command), raw);
		assert.equal(await matches(compiled, `tool '${command.arguments[0].value}\n'`), false, raw);
	}
	const compiled = await pattern("tool 'two words'", [[0, { kind: "regex", source: "two (?:words|items)" }]]);
	assert.ok(await matches(compiled, 'tool "two items"'));
	assert.equal(await matches(compiled, "tool two items"), false);
	assert.equal(await matches(compiled, "tool 'two words extra'"), false);
	assert.equal(await matches(compiled, "tool 'prefix two words'"), false);
	const empty = await pattern("tool ''", [[0, { kind: "regex", source: "" }]]);
	assert.ok(await matches(empty, 'tool ""'));
	assert.equal(await matches(empty, "tool"), false);
	assert.equal(await matches(empty, "tool x"), false);
});

test("broad or adversarial regex cannot consume argument boundaries or shell syntax", async () => {
	for (const source of [".*", "[\\s\\S]*", "a|.*", "(?<value>.*)\\k<value>|.*", "(?:)"]) {
		const original = source === "(?:)" ? "tool '' fixed" : "tool a fixed";
		const compiled = await pattern(original, [[0, { kind: "regex", source }]]);
		assert.ok(await matches(compiled, original), source);
		for (const command of [
			"tool a extra fixed", "tool a changed", "tool a; other fixed", "tool a && other fixed", "tool a > fixed",
			"tool $(other) fixed", 'tool "$HOME" fixed', "tool *.md fixed", "tool a fixed\n", "other a fixed",
		]) assert.equal(await matches(compiled, command), false, `${source}: ${command}`);
	}
	const compiled = await pattern("tool a fixed", [[0, { kind: "regex", source: ".*" }]]);
	assert.ok(await matches(compiled, "tool 'a; other > file' fixed"));
	assert.ok(await matches(compiled, "tool 'a extra' fixed"));
});

test("regex does not use $ as the outer full-match anchor or keep mutable regexp state", async () => {
	const compiled = await pattern("tool a", [[0, { kind: "regex", source: "a$" }]]);
	for (let index = 0; index < 3; index += 1) assert.ok(await matches(compiled, "tool a"));
	assert.equal(matchesBashArgumentPattern(compiled, { executable: "tool", arguments: [{ raw: "'a\n'", value: "a\n" }] }), false);
	assert.equal(matchesBashArgumentPattern(compiled, { executable: "tool", arguments: [{ raw: "'a\r\n'", value: "a\r\n" }] }), false);
});

test("supports mixed choices by argument index and preserves unselected regex metacharacters", async () => {
	const compiled = await pattern("tool 'fixed.*(x)[y]?$^|+' --count 12 --input docs/a+b.md value 99", [
		[5, { kind: "regex", source: "value|other" }],
		[2, { kind: "number" }],
		[4, { kind: "path", pattern: "docs/a+<anypath>.md" }],
	]);
	assert.ok(await matches(compiled, "tool 'fixed.*(x)[y]?$^|+' --count 2 --input docs/a+c.md other 99"));
	assert.equal(await matches(compiled, "tool 'fixedanythingx' --count 2 --input docs/a+c.md other 99"), false);
	assert.equal(await matches(compiled, "tool 'fixed.*(x)[y]?$^|+' --count 2 --input docs/ac.md other 99"), false);
	assert.equal(await matches(compiled, "tool 'fixed.*(x)[y]?$^|+' --count 2 --input docs/a+c.md other 100"), false);
});

test("validates choices, indices, original values, and nonmatching regexes", async () => {
	const command = await literal("tool 12 docs/a.md plain");
	for (const entries of [
		[], [[-1, { kind: "number" }]], [[0.5, { kind: "number" }]], [[NaN, { kind: "number" }]],
		[[3, { kind: "number" }]], [[1, { kind: "number" }]], [[2, { kind: "path", pattern: "docs/<anypath>" }]],
		[[0, { kind: "regex", source: "13" }]], [[0, { kind: "regex", source: "[" }]],
		[[0, { kind: "unknown" }]], [[0, undefined]],
	] as [number, BashArgumentChoice][][]) {
		assert.throws(() => createBashArgumentPattern(command, new Map(entries)), Error);
	}
	assert.throws(() => createBashArgumentPattern({ ...command, arguments: [{ raw: "12", value: "13" }] }, new Map([[0, { kind: "number" }]])), Error);
	const noHint = { ...command, arguments: command.arguments.map(({ raw, value }) => ({ raw, value })) };
	assert.doesNotThrow(() => createBashArgumentPattern(noHint, new Map([[0, { kind: "number" }]])));
});

test("invalid or nonmatching path patterns throw", async () => {
	const command = await literal("tool docs/a.md");
	for (const path of [
		"", "docs/a.md", "*", "<anypath><anypath>", "docs/<anypath>/<anypath>", "other/<anypath>.md",
		"docs/<anypath>.txt", "docs/a.md<anypath>", "../<anypath>", "/<anypath>", "--<anypath>",
		"docs//<anypath>", "docs/<anypath>.*", "docs/<anypath> a", "docs/<anypath>\n", "docs/<anypath>$",
	]) assert.throws(() => createBashArgumentPattern(command, new Map([[0, { kind: "path", pattern: path }]])), Error, path);
});

test("validates unknown persisted shapes and regex syntax without accepting legacy regex strings", () => {
	const valid: BashArgumentPattern = { executable: "tool", arguments: [{ kind: "regex", source: "" }] };
	const invalid: unknown[] = [
		null, undefined, true, 1, "^tool .*$", [], {}, { ...valid, extra: true }, { ...valid, executable: 1 },
		{ ...valid, executable: "" }, { ...valid, executable: "tool other" }, { ...valid, executable: "$TOOL" },
		{ ...valid, executable: "tool;other" }, { ...valid, executable: "export" }, { ...valid, arguments: {} },
		{ ...valid, arguments: [] }, { ...valid, arguments: [null] }, { ...valid, arguments: ["a"] },
		{ ...valid, arguments: [{ kind: "exact", raw: "a" }] },
		...[
			{}, { kind: "number", source: "x" }, { kind: "regex" }, { kind: "regex", source: 1 }, { kind: "regex", source: "[" },
			{ kind: "regex", source: "a", flags: "g" }, { kind: "regex", source: "a)|.*(?:" },
			{ kind: "regex", source: "a)|.*$|(?:" }, { kind: "path", pattern: "../<anypath>" },
			{ kind: "path", pattern: "<anypath><anypath>" }, { kind: "exact", raw: "$(other)" },
			{ kind: "exact", raw: "a b" }, { kind: "exact", raw: "" }, { kind: "unknown" },
		].map((entry) => ({ ...valid, arguments: [entry, { kind: "number" }] })),
	];
	for (const value of invalid) assert.throws(() => compileBashArgumentPattern(value), Error, JSON.stringify(value));
	assert.doesNotThrow(() => compileBashArgumentPattern(valid));
});

test("patterns round trip through JSON and do not retain references to persisted input or choices", async () => {
	const choice = { kind: "regex" as const, source: "plain|other" };
	const command = await literal("tool plain 'fixed' 12");
	const created = createBashArgumentPattern(command, new Map<number, BashArgumentChoice>([[0, choice], [2, { kind: "number" }]]));
	choice.source = "no";
	const persisted = JSON.parse(JSON.stringify(created));
	const compiled = compileBashArgumentPattern(persisted);
	persisted.executable = "other";
	persisted.arguments[0].source = "no";
	persisted.arguments[1].raw = "changed";
	assert.deepEqual(compiled.pattern, created);
	assert.ok(await matches(compiled, "tool other 'fixed' 99"));
	assert.equal(await matches(compiled, "other other 'fixed' 99"), false);
	assert.equal(await matches(compiled, "tool other changed 99"), false);
});

test("formats typed patterns with fixed raw arguments and readable variable slots", async () => {
	const compiled = await pattern("'tool' 'fixed argument' 12 docs/a.md ''", [
		[1, { kind: "number" }], [2, { kind: "path", pattern: "docs/<anypath>.md" }], [3, { kind: "regex", source: "" }],
	]);
	assert.equal(formatBashArgumentPattern(compiled.pattern), "'tool' 'fixed argument' <number> docs/<anypath>.md <regex \"\">");
});

test("trailing repeats preserve fixed prefix choices and match each parsed argument independently", async () => {
	const created = createBashArgumentPattern(await literal("git show 12 docs/a.md docs/b.md"),
		new Map([[1, { kind: "number" }]]),
		{ start: 2, choice: { kind: "path", pattern: "docs/<anypath>.md" }, min: 1 });
	assert.deepEqual(created.arguments, [{ kind: "exact", raw: "show" }, { kind: "number" }]);
	const compiled = compileBashArgumentPattern(created);
	for (const command of ["git show 99 docs/c.md", "git show 0 docs/a.md docs/sub/b.md docs/c.md"]) {
		assert.ok(await matches(compiled, command), command);
	}
	for (const command of ["git show 99", "git diff 99 docs/a.md", "git show x docs/a.md",
		"git show 99 docs/a.md other/b.md", "git show 99 'docs/a.md docs/b.md'",
		"git show 99 docs/a.md; other", "git show 99 docs/a.md > out", "git show 99 docs/*.md"]) {
		assert.equal(await matches(compiled, command), false, command);
	}
});

test("repeat bounds support default one-or-more, zero minimum, and inclusive maximum", async () => {
	const base = { executable: "tool", arguments: [{ kind: "exact", raw: "fixed" }] };
	const defaultRepeat = compileBashArgumentPattern({ ...base, repeat: { choice: { kind: "number" } } });
	assert.equal(defaultRepeat.pattern.repeat?.min, 1);
	assert.equal(await matches(defaultRepeat, "tool fixed"), false);
	assert.ok(await matches(defaultRepeat, "tool fixed 1 2 3"));
	for (const [min, max] of [[0, 0], [0, 2], [1, 2], [2, 2]]) {
		const compiled = compileBashArgumentPattern({ ...base, repeat: { choice: { kind: "number" }, min, max } });
		for (let count = 0; count < 4; count += 1) {
			assert.equal(await matches(compiled, `tool fixed${" 1".repeat(count)}`), count >= min && count <= max);
		}
		assert.equal(await matches(compiled, "tool"), false);
	}
	const empty = createBashArgumentPattern(await literal("tool fixed"), new Map(),
		{ start: 1, choice: { kind: "number" }, min: 0, max: 0 });
	assert.ok(await matches(compileBashArgumentPattern(empty), "tool fixed"));
});

test("broad repeat regexes cannot consume boundaries, flags, or unknown expansion values", async () => {
	const compiled = compileBashArgumentPattern(createBashArgumentPattern(await literal("git show a"), new Map(),
		{ start: 1, choice: { kind: "regex", source: ".*" }, min: 1 }));
	for (const command of ["git show a b", "git show 'a b'", "git show ''", "git show 'literal; > text'"]) {
		assert.ok(await matches(compiled, command), command);
	}
	for (const command of ["git show --output=file", "git show '-p'", 'git show "--help"',
		"git show a --exec=other", 'git show "$input"', "git show a && other", "git show $(other)"]) {
		assert.equal(await matches(compiled, command), false, command);
	}
	const separate = compileBashArgumentPattern({ executable: "tool", arguments: [],
		repeat: { choice: { kind: "regex", source: "a b" } } });
	assert.ok(await matches(separate, "tool 'a b'"));
	assert.equal(await matches(separate, "tool a b"), false);
});

test("repeat validation rejects malformed shapes, bounds, overlapping choices, and nonmatching originals", async () => {
	const base = { executable: "tool", arguments: [], repeat: { choice: { kind: "number" }, min: 1 } };
	for (const repeat of [undefined, null, [], {}, { ...base.repeat, extra: true },
		{ choice: { kind: "exact", raw: "1" } }, { choice: { kind: "expansion-regex", source: ".*" } },
		...[undefined, null, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"].flatMap((value) => [
			{ ...base.repeat, min: value }, { ...base.repeat, max: value },
		]), { ...base.repeat, min: 2, max: 1 }, { ...base.repeat, choice: { kind: "regex", source: "[" } }]) {
		assert.throws(() => compileBashArgumentPattern({ ...base, repeat }), Error, JSON.stringify(repeat));
	}
	const command = await literal("tool fixed 1 2");
	for (const start of [-1, 0.5, NaN, 4]) {
		assert.throws(() => createBashArgumentPattern(command, new Map(), { start, choice: { kind: "number" }, min: 1 }));
	}
	assert.throws(() => createBashArgumentPattern(command, new Map([[1, { kind: "number" }]]),
		{ start: 1, choice: { kind: "number" }, min: 1 }));
	for (const repeat of [
		{ start: 0, choice: { kind: "number" } as BashArgumentChoice, min: 1 },
		{ start: 1, choice: { kind: "number" } as BashArgumentChoice, min: 3 },
		{ start: 1, choice: { kind: "number" } as BashArgumentChoice, min: 0, max: 1 },
	]) assert.throws(() => createBashArgumentPattern(command, new Map(), repeat));
	const flagCommand = await literal("git --help");
	assert.throws(() => createBashArgumentPattern(flagCommand, new Map(),
		{ start: 0, choice: { kind: "regex", source: ".*" }, min: 1 }));
});

test("repeat patterns round trip without retaining input references and format their bounds", async () => {
	const choice: BashArgumentChoice = { kind: "regex", source: "a|b" };
	const created = createBashArgumentPattern(await literal("tool fixed a"), new Map(), { start: 1, choice, min: 1, max: 3 });
	choice.source = "no";
	const persisted = JSON.parse(JSON.stringify(created));
	const compiled = compileBashArgumentPattern(persisted);
	persisted.repeat.choice.source = "no";
	persisted.repeat.min = 4;
	assert.deepEqual(compiled.pattern, created);
	assert.ok(await matches(compiled, "tool fixed b a"));
	assert.equal(formatBashArgumentPattern(created), 'tool fixed [<regex "a|b">]{1,3}');
});

test("parsed snapshots remain valid after more parses and native tree release", async () => {
	const command = await literal("tool 12 docs/a.md");
	await Promise.all(Array.from({ length: 50 }, (_, index) => literal(`other ${index} other/file.md`)));
	const compiled = compileBashArgumentPattern(createBashArgumentPattern(command, new Map([[0, { kind: "number" }]])));
	assert.ok(await matches(compiled, "tool 999 docs/a.md"));
});

test("long path failures do not cause nested wildcard backtracking", { timeout: 2000 }, async () => {
	const compiled = await pattern("tool docs/a.md", [[0, { kind: "path", pattern: "docs/<anypath>.md" }]]);
	const long = "a".repeat(100_000);
	const matchPath = (value: string) => matchesBashArgumentPattern(compiled, {
		executable: "tool", arguments: [{ raw: value, value }],
	});
	assert.ok(matchPath(`docs/${long}.md`));
	assert.equal(matchPath(`docs/${long}.txt`), false);
	assert.equal(matchPath(`docs/${"a/".repeat(10_000)}../a.md`), false);
});
