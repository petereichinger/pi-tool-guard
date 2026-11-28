import assert from "node:assert/strict";
import test from "node:test";
import {
	bindBashArgumentPattern,
	compileBashArgumentPattern,
	matchesBashArgumentPattern,
	parseBashArgumentCommand,
	type BashArgumentCommand,
	type BashArgumentPattern,
} from "../extensions/tool-guard/bash-argument-rules.ts";

async function parse(source: string) {
	const command = await parseBashArgumentCommand(source);
	assert.ok(command, source);
	return command;
}

const group = { kind: "group", items: [{ kind: "wildcard" }] } as const;

test("bindings use structured indices and whole original argument ranges", async () => {
	const compiled = compileBashArgumentPattern({ executable: "tool", arguments: [
		{ kind: "exact", raw: "fixed" },
		{ kind: "group", items: [{ kind: "exact", raw: "--input" }, { kind: "wildcard" }] },
		{ kind: "number" },
	] });
	assert.deepEqual(bindBashArgumentPattern(compiled, await parse("tool fixed --input 'a b' --input c 12")), [
		{ start: 0, end: 1 }, { start: 1, end: 5 }, { start: 5, end: 6 },
	]);
	for (const source of ["other fixed --input a 12", "tool fixed --input a x", "tool fixed 12", "tool fixed --input a 12 extra"]) {
		assert.equal(bindBashArgumentPattern(compiled, await parse(source)), undefined, source);
	}
});

test("only segments with unique boundary pairs receive bindings", async () => {
	const compiled = compileBashArgumentPattern({ executable: "tool", arguments: [
		{ kind: "exact", raw: "fixed" }, group, group, { kind: "exact", raw: "stop" }, group,
	] });
	assert.deepEqual(bindBashArgumentPattern(compiled, await parse("tool fixed a b c stop x y")), [
		{ start: 0, end: 1 }, undefined, undefined, { start: 4, end: 5 }, { start: 5, end: 7 },
	]);
	assert.deepEqual(bindBashArgumentPattern(compiled, await parse("tool fixed a b stop x")), [
		{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }, { start: 3, end: 4 }, { start: 4, end: 5 },
	]);
	const movingExact = compileBashArgumentPattern({ executable: "tool", arguments: [group, { kind: "exact", raw: "a" }, group] });
	assert.deepEqual(bindBashArgumentPattern(movingExact, await parse("tool a a a a")), [undefined, undefined, undefined]);
});

test("legacy repeats constrain bindings but do not add a structured index", async () => {
	const command = await parse("tool 1 2 3");
	for (const [min, max, expected] of [
		[0, 0, [{ start: 0, end: 3 }]],
		[1, 1, [{ start: 0, end: 2 }]],
		[0, 2, [undefined]],
		[3, 4, undefined],
	] as const) {
		const compiled = compileBashArgumentPattern({ executable: "tool", arguments: [group], repeat: { choice: { kind: "number" }, min, max } });
		assert.deepEqual(bindBashArgumentPattern(compiled, command), expected);
	}
	const fixed = compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "number" }], repeat: { choice: { kind: "number" }, min: 1, max: 2 } });
	assert.deepEqual(bindBashArgumentPattern(fixed, command), [{ start: 0, end: 1 }]);
	assert.equal(bindBashArgumentPattern(fixed, await parse("tool 1 --flag")), undefined);
	const empty = compileBashArgumentPattern({ executable: "tool", arguments: [], repeat: { choice: { kind: "number" }, min: 0 } });
	assert.deepEqual(bindBashArgumentPattern(empty, await parse("tool")), []);
	assert.deepEqual(bindBashArgumentPattern(empty, command), []);
});

test("set bindings require recognized positions even after repeated groups", async () => {
	const compiled = compileBashArgumentPattern({ executable: "gh", arguments: [
		{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "view" },
		{ kind: "group", items: [{ kind: "exact", raw: "--comments" }] },
		{ kind: "exact", raw: "--json" }, { kind: "set", syntax: "csv-fields", values: ["title", "body"] },
	] });
	assert.deepEqual(bindBashArgumentPattern(compiled, await parse("gh pr view --comments --comments --json title,body")), [
		{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 5 }, { start: 5, end: 6 },
	]);
	for (const source of ["gh pr view --comments unknown --json title", "gh pr view --comments --json other"]) {
		assert.equal(bindBashArgumentPattern(compiled, await parse(source)), undefined);
	}
	const unrecognized = compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "set", syntax: "csv-fields", values: ["title"] }] });
	assert.equal(bindBashArgumentPattern(unrecognized, await parse("tool title")), undefined);
});

test("bindings agree with exhaustive small alignment enumeration", () => {
	for (const entries of [[group, group], [group, { kind: "exact", raw: "a" }, group],
		[{ kind: "group", items: [{ kind: "exact", raw: "a" }, { kind: "wildcard" }] }, group],
		[{ ...group, min: 0 }, { ...group, min: 0, max: 1 }, group],
		[{ ...group, max: 1 }, { ...group, min: 0 }, { ...group, min: 0, max: 1 }]]) {
		for (let length = 0; length <= 7; length += 1) {
			for (let bits = 0; bits < 2 ** length; bits += 1) {
				const command: BashArgumentCommand = { executable: "tool", arguments: Array.from({ length }, (_, index) => {
					const value = bits & (1 << index) ? "a" : "b";
					return { raw: value, value };
				}) };
				const compiled = compileBashArgumentPattern({ executable: "tool", arguments: entries } as BashArgumentPattern);
				const alignments: { start: number; end: number }[][] = [];
				function visit(index: number, start: number, ranges: { start: number; end: number }[]) {
					if (index === compiled.segments.length) {
						if (start === length) alignments.push(ranges);
						return;
					}
					const segment = compiled.segments[index];
					if (segment.optional) visit(index + 1, start, [...ranges, { start, end: start }]);
					for (let end = start + segment.items.length; end <= length; end += segment.items.length) {
						if (!segment.items.every((match, offset) => match(command.arguments[end - segment.items.length + offset]))) break;
						visit(index + 1, end, [...ranges, { start, end }]);
						if (!segment.repeated) break;
					}
				}
				visit(0, 0, []);
				const expected = alignments.length ? entries.map((_, index) => {
					const range = alignments[0][index];
					return alignments.every((alignment) => alignment[index].start === range.start && alignment[index].end === range.end) ? range : undefined;
				}) : undefined;
				assert.deepEqual(bindBashArgumentPattern(compiled, command), expected);
				assert.equal(expected !== undefined, matchesBashArgumentPattern(compiled, command));
			}
		}
	}
});

test("highly ambiguous bindings use bounded dynamic programming", { timeout: 2000 }, () => {
	const compiled = compileBashArgumentPattern({ executable: "tool", arguments: [
		...Array.from({ length: 100 }, () => group), { kind: "exact", raw: "stop" },
	] });
	const command = { executable: "tool", arguments: [
		...Array.from({ length: 2000 }, () => ({ raw: "a", value: "a" })), { raw: "stop", value: "stop" },
	] };
	assert.deepEqual(bindBashArgumentPattern(compiled, command), [...Array.from({ length: 100 }, () => undefined), { start: 2000, end: 2001 }]);
	command.arguments.pop();
	assert.equal(bindBashArgumentPattern(compiled, command), undefined);
});
