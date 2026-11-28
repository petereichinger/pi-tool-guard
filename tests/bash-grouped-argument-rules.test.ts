import assert from "node:assert/strict";
import test from "node:test";
import {
	compileBashArgumentPattern,
	createBashGroupedArgumentPattern,
	formatBashArgumentPattern,
	matchesBashArgumentPattern,
	parseBashArgumentCommand,
	type BashArgumentChoice,
	type BashArgumentPattern,
	type BashGroupItem,
} from "../extensions/tool-guard/bash-argument-rules.ts";

async function parse(source: string) {
	const parsed = await parseBashArgumentCommand(source);
	assert.ok(parsed, source);
	return parsed;
}

async function matches(pattern: BashArgumentPattern, source: string) {
	const command = await parseBashArgumentCommand(source);
	return command !== undefined && matchesBashArgumentPattern(compileBashArgumentPattern(pattern), command);
}

test("multiple groups can occur at the beginning, middle, and end with fixed choices between", async () => {
	const command = await parse("tool a b stop 12 docs/a.md docs/b.md end x");
	const created = createBashGroupedArgumentPattern(command, new Map([[3, { kind: "number" }]]), [
		{ start: 7, end: 8, items: [{ kind: "regex", source: "x|y" }] },
		{ start: 0, end: 2, items: [{ kind: "wildcard" }] },
		{ start: 4, end: 6, items: [{ kind: "path", pattern: "docs/<anypath>.md" }] },
	]);
	assert.deepEqual(created.arguments.map((entry) => entry.kind), ["group", "exact", "number", "group", "exact", "group"]);
	for (const source of [
		"tool a stop 99 docs/c.md end y y", "tool a b c stop 0 docs/sub/a.md docs/c.md end x",
	]) assert.ok(await matches(created, source), source);
	for (const source of [
		"tool stop 99 docs/c.md end x", "tool a stop 99 end x", "tool a stop 99 docs/c.md end",
		"tool a stop x docs/c.md end x", "tool a changed 99 docs/c.md end x", "tool a stop 99 docs/c.md end z",
	]) assert.equal(await matches(created, source), false, source);
});

test("flag and wildcard pairs repeat as complete units and permit empty literal operands", async () => {
	const items: BashGroupItem[] = [{ kind: "exact", raw: "--input" }, { kind: "wildcard" }];
	const created = createBashGroupedArgumentPattern(await parse("tool --input a --input b done"), new Map(), [
		{ start: 0, end: 4, items },
	]);
	for (const source of ["tool --input '' done", "tool --input 'a b' --input c done", "tool --input 'literal; > file' done"]) {
		assert.ok(await matches(created, source), source);
	}
	for (const source of ["tool done", "tool --input done", "tool --other a done", "tool --input --exec=evil done",
		"tool --input '-x' done", 'tool --input "$value" done', "tool --input $(evil) done",
		"tool --input a extra done", "tool --input a done > file", "tool --input a; evil"]) {
		assert.equal(await matches(created, source), false, source);
	}
});

test("group regexes match one literal and generic choices cannot introduce flags", async () => {
	const created = createBashGroupedArgumentPattern(await parse("tool a done"), new Map(), [
		{ start: 0, end: 1, items: [{ kind: "regex", source: ".*" }] },
	]);
	for (const source of ["tool '' done", "tool 'a b' done", "tool a b done"]) assert.ok(await matches(created, source));
	for (const source of ["tool --evil done", "tool '-x' done", 'tool "$value" done', "tool a changed"]) {
		assert.equal(await matches(created, source), false, source);
	}
	const scoped = createBashGroupedArgumentPattern(await parse("tool 'a b' done"), new Map(), [
		{ start: 0, end: 1, items: [{ kind: "regex", source: "a b" }] },
	]);
	assert.equal(await matches(scoped, "tool a b done"), false);
});

test("attached option patterns preserve the option name and match only its value", async () => {
	const command = await parse("tool --output=a done");
	const created = createBashGroupedArgumentPattern(command, new Map(), [
		{ start: 0, end: 1, items: [{ kind: "attached-option", name: "--output", source: "a|b|" }] },
	]);
	for (const source of ["tool --output=b --output= done", "tool '--output=a' done"]) assert.ok(await matches(created, source));
	for (const source of ["tool --exec=a done", "tool --outputX=a done", "tool --output=c done", "tool --output a done"]) {
		assert.equal(await matches(created, source), false);
	}
	assert.throws(() => createBashGroupedArgumentPattern(command, new Map(), [
		{ start: 0, end: 1, items: [{ kind: "regex", source: "--output=.*" }] },
	]));
});

test("group ranges and original slices must be valid independently of ambiguous neighbors", async () => {
	const command = await parse("tool a b c");
	const wildcard: BashGroupItem[] = [{ kind: "wildcard" }];
	for (const [start, end] of [[-1, 1], [0, 0], [2, 1], [0, 4], [0.5, 2], [0, NaN]]) {
		assert.throws(() => createBashGroupedArgumentPattern(command, new Map(), [{ start, end, items: wildcard }]));
	}
	assert.throws(() => createBashGroupedArgumentPattern(command, new Map(), [
		{ start: 0, end: 2, items: wildcard }, { start: 1, end: 3, items: wildcard },
	]));
	for (const index of [-1, 0.5, NaN, 3, 1]) {
		assert.throws(() => createBashGroupedArgumentPattern(command, new Map([[index, { kind: "regex", source: ".*" }]]), [
			{ start: 0, end: 2, items: wildcard },
		]));
	}
	assert.throws(() => createBashGroupedArgumentPattern(command, new Map(), [
		{ start: 0, end: 1, items: [{ kind: "exact", raw: "a" }, { kind: "exact", raw: "b" }] },
		{ start: 1, end: 3, items: wildcard },
	]));
	assert.throws(() => createBashGroupedArgumentPattern({ ...command, arguments: [{ raw: "a", value: "forged" }] }, new Map(), [
		{ start: 0, end: 1, items: wildcard },
	]));
	assert.throws(() => createBashGroupedArgumentPattern(command, new Map(), []));
	const choices = new Map<number, BashArgumentChoice>([[0, { kind: "regex", source: "a|x" }]]);
	assert.ok(await matches(createBashGroupedArgumentPattern(command, choices, []), "tool x b c"));
});

test("persisted groups validate strictly and round trip without retaining references", async () => {
	const choice = { kind: "regex" as const, source: "a|b" };
	const created = createBashGroupedArgumentPattern(await parse("tool a done"), new Map(), [
		{ start: 0, end: 1, items: [choice] },
	]);
	choice.source = "no";
	const persisted = JSON.parse(JSON.stringify(created));
	const compiled = compileBashArgumentPattern(persisted);
	persisted.arguments[0].items[0].source = "no";
	assert.deepEqual(compiled.pattern, created);
	assert.equal(formatBashArgumentPattern(created), 'tool [<regex "a|b">]{1,} done');
	for (const group of [
		{ kind: "group" }, { kind: "group", items: [] }, { kind: "group", items: null },
		{ kind: "group", items: [{ kind: "wildcard" }], min: -1 },
		{ kind: "group", items: [{ kind: "wildcard" }], max: 2 },
		{ kind: "group", items: [{ kind: "wildcard" }], min: "0" },
		...[null, { kind: "wildcard", extra: true }, { kind: "expansion-regex", source: ".*" },
			{ kind: "exact", raw: '"$value"' }, { kind: "group", items: [{ kind: "wildcard" }] },
			{ kind: "regex", source: "[" }].map((item) => ({ kind: "group", items: [item] })),
	]) assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [group] }));
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "wildcard" }] }));
});

test("an optional exact group matches the full list at most once", async () => {
	const created = createBashGroupedArgumentPattern(await parse('tool before --tag "$value" after'), new Map(), [
		{ start: 1, end: 3, min: 0, max: 1, items: [{ kind: "exact", raw: "--tag" }, { kind: "exact", raw: '"$value"' }] },
	]);
	assert.equal(formatBashArgumentPattern(created), 'tool before [--tag "$value"]{0,1} after');
	const restored = JSON.parse(JSON.stringify(created));
	for (const source of ['tool before --tag "$value" after', 'tool before after']) assert.equal(await matches(restored, source), true);
	for (const source of ['tool before --tag after', 'tool before --tag "$value" --tag "$value" after',
		'tool before --tag "$other" after', 'tool --tag "$value" before after']) assert.equal(await matches(restored, source), false);
});

test("groups compose with persisted trailing repeats without changing legacy semantics", async () => {
	const created = createBashGroupedArgumentPattern(await parse("tool a stop 1"), new Map(), [
		{ start: 0, end: 1, items: [{ kind: "wildcard" }] },
	]);
	created.arguments.pop();
	created.repeat = { choice: { kind: "number" }, min: 0, max: 2 };
	for (const source of ["tool a stop", "tool a b stop 1", "tool a stop 1 2"]) assert.ok(await matches(created, source));
	for (const source of ["tool stop", "tool a stop x", "tool a stop 1 2 3", "tool a stop --flag"]) {
		assert.equal(await matches(created, source), false, source);
	}
	const legacy = { executable: "tool", arguments: [{ kind: "regex", source: ".*" }], repeat: { choice: { kind: "number" }, min: 1 } };
	assert.ok(await matches(legacy as BashArgumentPattern, "tool --flag 1 2"));
});

test("ambiguous repeated segments use bounded dynamic programming rather than exponential search", { timeout: 2000 }, () => {
	const compiled = compileBashArgumentPattern({ executable: "tool", arguments: [
		...Array.from({ length: 100 }, () => ({ kind: "group", items: [{ kind: "wildcard" }] })),
		{ kind: "exact", raw: "stop" },
	] });
	const args = Array.from({ length: 2000 }, () => ({ raw: "a", value: "a" }));
	assert.equal(matchesBashArgumentPattern(compiled, { executable: "tool", arguments: args }), false);
	assert.ok(matchesBashArgumentPattern(compiled, { executable: "tool", arguments: [...args, { raw: "stop", value: "stop" }] }));
});
