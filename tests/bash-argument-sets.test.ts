import assert from "node:assert/strict";
import test from "node:test";
import { compileBashArgumentPattern, createBashArgumentPattern, expandBashArgumentSets, matchesBashArgumentPattern, parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";

async function command(text: string) {
	const parsed = await parseBashArgumentCommand(text);
	assert.ok(parsed, text);
	return parsed;
}

test("detects generic separate and attached list formats", async () => {
	const parsed = await command(`tool --fields a,b --query '{a,b}' --json '["a","b"]' --names=a,b`);
	assert.deepEqual([...suggestArgumentSets(parsed)], [
		[1, { kind: "unordered-list", option: "--fields", form: "separate", format: "csv", values: ["a", "b"] }],
		[3, { kind: "unordered-list", option: "--query", form: "separate", format: "braces", values: ["a", "b"] }],
		[5, { kind: "unordered-list", option: "--json", form: "separate", format: "json", values: ["a", "b"] }],
		[6, { kind: "unordered-list", option: "--names", form: "attached", format: "csv", values: ["a", "b"] }],
	]);
});

test("stops at -- and rejects malformed or nonliteral values", async () => {
	for (const text of [
		"tool a,b", "tool -- --fields a,b", "tool -- --fields=a,b", 'tool "$other" --fields a,b',
		"tool --fields 'a,a'", "tool --fields 'a,'", "tool --fields ''", "tool --fields '$x'", 'tool --fields "$x"',
		"tool --fields='{a:1}'", "tool --fields '{}'", "tool --fields='{a,a}'", "tool --fields '{a..b}'",
		`tool --fields '[]'`, `tool --fields='["a",1]'`, `tool --fields='["a",null]'`, `tool --fields='["a",["b"]]'`,
		String.raw`tool --fields '["a","\u0061"]'`,
	]) assert.equal(suggestArgumentSets(await command(text)).size, 0, text);
	for (const text of ["tool --fields {a,b}", "tool --fields={a,b}", 'tool --fields="$x"', "tool --fields $(printf a,b)"]) {
		assert.equal(await parseBashArgumentCommand(text), undefined, text);
	}
});

for (const form of [" ", "="]) {
	for (const [original, reordered, subset, incompatible] of [
		["a,b,c", "c,a,b", "b,a", "'{a,b}'"],
		["'{a,b,c}'", "'{c,a,b}'", "'{ b , a }'", "a,b"],
		[`'["a,b","","name with spaces","1"]'`, String.raw`'["1","","name with spaces","\u0061,b"]'`, `'["","a,b"]'`, `'[1]'`],
	]) test(`unordered options accept reordered subsets: --fields${form}${original}`, async () => {
		const parsed = await command(`tool fixed --fields${form}${original} tail`);
		const compiled = compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed)));
		for (const value of [original, reordered, subset]) {
			const candidate = await command(`tool fixed --fields${form}${value} tail`);
			const before = structuredClone(candidate);
			assert.equal(matchesBashArgumentPattern(compiled, candidate), true);
			assert.equal(expandBashArgumentSets(compiled, candidate), undefined);
			assert.deepEqual(candidate, before);
		}
		for (const candidate of [
			`tool fixed --fields${form}${incompatible} tail`, `other fixed --fields${form}${original} tail`,
			`tool changed --fields${form}${original} tail`, `tool fixed --other${form}${original} tail`,
			`tool fixed --fields${form === " " ? "=" : " "}${original} tail`, `tool --fields${form}${original} fixed tail`,
		]) {
			const parsedCandidate = await command(candidate);
			assert.equal(matchesBashArgumentPattern(compiled, parsedCandidate), false, candidate);
			assert.equal(expandBashArgumentSets(compiled, parsedCandidate), undefined, candidate);
		}
	});
}

test("matches subsets and expands only the same fixed layout", async () => {
	const original = await command("tool --fields a,b --names=x,y");
	const compiled = compileBashArgumentPattern(createBashArgumentPattern(original, suggestArgumentSets(original)));
	assert.ok(matchesBashArgumentPattern(compiled, await command("tool --fields b,a --names=y")));
	const changed = await command("tool --fields b,c --names=y,z");
	assert.equal(matchesBashArgumentPattern(compiled, changed), false);
	const expanded = expandBashArgumentSets(compiled, changed);
	assert.deepEqual(expanded?.additions, [{ index: 1, values: ["c"] }, { index: 2, values: ["z"] }]);
	assert.ok(matchesBashArgumentPattern(compileBashArgumentPattern(expanded!.pattern), changed));
	assert.equal(expandBashArgumentSets(compiled, await command("tool --other b,c --names=y,z")), undefined);
});

test("rejects legacy and invalid layouts", () => {
	const set = { kind: "unordered-list", option: "--fields", form: "separate", format: "csv", values: ["a"] };
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "set", syntax: "csv-fields", values: ["a"] }] }), /unsupported/i);
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [set] }));
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "exact", raw: "--other" }, set] }));
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "exact", raw: "--fields" }, set, { kind: "number" }] }));
	assert.throws(() => compileBashArgumentPattern({ executable: "tool", arguments: [{ kind: "exact", raw: "--fields" }, set], repeat: { choice: { kind: "number" } } }));
});
