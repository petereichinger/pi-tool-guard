import assert from "node:assert/strict";
import test from "node:test";
import {
	compileBashArgumentPattern, createBashArgumentPattern, expandBashArgumentSets,
	formatBashArgumentPattern, matchesBashArgumentPattern, parseBashArgumentCommand,
} from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";

async function command(text: string) {
	const parsed = await parseBashArgumentCommand(text);
	assert.ok(parsed, text);
	return parsed;
}

async function pattern(text: string) {
	const parsed = await command(text);
	return compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed)));
}

test("recognizes exact gh pr view/list JSON and shorthand jq field arguments", async () => {
	for (const subcommand of ["view 12", "list --state open"]) {
		const parsed = await command(`gh pr ${subcommand} --json number,title,url --jq '{number, title}'`);
		const sets = [...suggestArgumentSets(parsed)];
		assert.deepEqual(sets.map(([, choice]) => choice), [
			{ kind: "set", syntax: "csv-fields", values: ["number", "title", "url"] },
			{ kind: "set", syntax: "jq-fields", values: ["number", "title"] },
		]);
		assert.equal(parsed.arguments[sets[0][0] - 1].value, "--json");
		assert.equal(parsed.arguments[sets[1][0] - 1].value, "--jq");
	}
	const short = suggestArgumentSets(await command("gh pr list --json title -q '{title}'"));
	assert.equal(short.get(5)?.syntax, "jq-fields");
});

test("does not infer sets from lookalike flags, unknown option arities, or complex jq", async () => {
	for (const text of [
		"other pr view --json title", "gh issue view --json title", "gh pr edit --json title",
		"gh pr view --json=title", "gh pr view --json-extra title", "gh pr view --unknown --json title",
		"gh pr view --json title --json url", "gh pr view -- --json title", "gh pr list extra --json title",
		"gh pr view --json 'title, url'", "gh pr view --json 'title,'", "gh pr view --json ''",
		"gh pr view --jq '.title'", "gh pr view --jq '{title: .body}'", "gh pr view --jq '.[] | {title}'",
		"gh pr view --jq '{title} | exec'", "gh pr view --jq '{}'", 'gh pr view --json "$fields"',
	]) assert.equal(suggestArgumentSets(await command(text)).size, 0, text);
});

test("sets match reordered nonempty subsets, including literal shell quoting", async () => {
	const compiled = await pattern("gh pr view 12 --json number,title,url --jq '{number,title}'");
	for (const text of [
		"gh pr view 12 --json url,title,number --jq '{title, number}'",
		'gh pr view 12 --json "title" --jq "{title}"',
		]) assert.ok(matchesBashArgumentPattern(compiled, await command(text)), text);
	for (const text of [
		"gh pr view 13 --json number,title,url --jq '{number,title}'",
		"gh pr view 12 --json body --jq '{number,title}'",
		"gh pr view 12 --json title --jq '{body}'",
		"gh pr view 12 --json 'title,' --jq '{title}'",
		"gh pr view 12 --json title --jq '{title: .body}'",
		"gh pr view 12 --json title,title --jq '{number}'",
		"gh pr view 12 --json title --jq '{number,number}'",
		"gh pr view 12 --json title --jq '.[] | {title}'",
		"gh pr view 12 --json title --jq '{}'",
		"gh pr view 12 --json '' --jq '{title}'",
	]) assert.equal(matchesBashArgumentPattern(compiled, await command(text)), false, text);
	assert.equal(formatBashArgumentPattern(compiled.pattern), "gh pr view 12 --json <csv-fields number,title,url> --jq <jq-fields number,title>");
});

test("set validation rejects malformed persisted choices and copies values", async () => {
	const choice = { kind: "set", syntax: "csv-fields", values: ["title"] };
	const base = { executable: "gh", arguments: [{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "list" }, { kind: "exact", raw: "--json" }, choice] };
	const compiled = compileBashArgumentPattern(base);
	choice.values.push("body");
	assert.deepEqual(compiled.pattern.arguments[3], { kind: "set", syntax: "csv-fields", values: ["title"] });
	assert.ok(matchesBashArgumentPattern(compileBashArgumentPattern(JSON.parse(JSON.stringify(compiled.pattern))), await command("gh pr list --json title")));
	for (const invalid of [
		{ kind: "set", syntax: "other", values: ["title"] },
		{ kind: "set", syntax: "csv-fields", values: [] },
		{ kind: "set", syntax: "csv-fields", values: ["title", "title"] },
		{ kind: "set", syntax: "csv-fields", values: ["a,b"] },
		{ kind: "set", syntax: "csv-fields", values: ["title\n"] },
		{ kind: "set", syntax: "csv-fields", values: [1] },
		{ kind: "set", syntax: "csv-fields", values: "title" },
		{ kind: "set", syntax: "csv-fields", values: ["title"], extra: true },
	]) assert.throws(() => compileBashArgumentPattern({ ...base, arguments: [invalid] }));
});

test("expansion unions only new fields and leaves the source unchanged", async () => {
	const compiled = await pattern("gh pr list --json number,title --jq '{number}'");
	const original = JSON.stringify(compiled.pattern);
	const candidate = await command("gh pr list --json url,title,body --jq '{title,number}'");
	const expanded = expandBashArgumentSets(compiled, candidate);
	assert.ok(expanded);
	assert.deepEqual(expanded.additions, [{ index: 3, values: ["url", "body"] }, { index: 5, values: ["title"] }]);
	assert.ok(matchesBashArgumentPattern(compileBashArgumentPattern(expanded.pattern), candidate));
	assert.equal(JSON.stringify(compiled.pattern), original);
	assert.equal(matchesBashArgumentPattern(compiled, candidate), false);
	assert.equal(expandBashArgumentSets(compiled, await command("gh pr list --json title --jq '{number}'")), undefined);
});

test("expansion refuses unrelated changes, malformed selectors, and different argument positions", async () => {
	const compiled = await pattern("gh pr view 12 --json title --jq '{title}'");
	for (const text of [
		"gh pr view 13 --json title,body --jq '{title}'",
		"gh pr list 12 --json title,body --jq '{title}'",
		"gh pr view 12 --json title,body --jq '{title}' extra",
		"gh pr view 12 --jq '{title,body}' --json title",
		"gh pr view 12 --json title,body --jq '{title: .body}'",
		"gh pr view 12 --json title,body --jq '.[] | {title}'",
		"other pr view 12 --json title,body --jq '{title}'",
	]) assert.equal(expandBashArgumentSets(compiled, await command(text)), undefined, text);
	const positional = compileBashArgumentPattern({ executable: "gh", arguments: [
		{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "view" },
		{ kind: "regex", source: ".*" }, { kind: "set", syntax: "csv-fields", values: ["title"] },
	] });
	assert.equal(matchesBashArgumentPattern(positional, await command("gh pr view --template title")), false);
	assert.equal(expandBashArgumentSets(positional, await command("gh pr view --template title,body")), undefined);
});

test("sets coexist with variable-width groups but cannot themselves be repeated", async () => {
	const set = { kind: "set", syntax: "csv-fields", values: ["title"] };
	const grouped = compileBashArgumentPattern({ executable: "gh", arguments: [
		{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "list" },
		{ kind: "group", items: [{ kind: "exact", raw: "--label" }, { kind: "wildcard" }] },
		{ kind: "exact", raw: "--json" }, set,
	] });
	assert.ok(matchesBashArgumentPattern(grouped, await command("gh pr list --label test --label other --json title")));
	const changed = await command("gh pr list --label test --label other --json title,body");
	assert.deepEqual(expandBashArgumentSets(grouped, changed)?.additions, [{ index: 7, values: ["body"] }]);
	assert.throws(() => compileBashArgumentPattern({ executable: "gh", arguments: [{ kind: "group", items: [set] }] }));
	assert.throws(() => compileBashArgumentPattern({ executable: "gh", arguments: [], repeat: { choice: set } }));
	const compiled = compileBashArgumentPattern({ executable: "gh", arguments: [
		{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "list" },
		{ kind: "exact", raw: "--json" }, set,
	], repeat: { choice: { kind: "number" }, min: 0 } });
	assert.deepEqual(expandBashArgumentSets(compiled, await command("gh pr list --json title,body"))?.additions, [{ index: 3, values: ["body"] }]);
});
