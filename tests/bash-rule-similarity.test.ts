import assert from "node:assert/strict";
import test from "node:test";
import {
	compileBashArgumentPattern,
	createBashArgumentPattern,
	matchesBashArgumentPattern,
	parseBashArgumentCommand,
} from "../extensions/tool-guard/bash-argument-rules.ts";
import { suggestArgumentSets } from "../extensions/tool-guard/bash-argument-sets.ts";
import { suggestSimilarBashRule } from "../extensions/tool-guard/bash-rule-similarity.ts";

async function command(text: string) {
	const parsed = await parseBashArgumentCommand(text);
	assert.ok(parsed, text);
	return parsed;
}

async function rule(text: string) {
	const parsed = await command(text);
	return compileBashArgumentPattern(createBashArgumentPattern(parsed, suggestArgumentSets(parsed)));
}

test("suggests only the PR mismatch and preserves the saved numeric literal", async () => {
	const compiled = await rule("gh pr view 12 --json number,title --jq '{number,title}'");
	const original = JSON.stringify(compiled.pattern);
	const candidate = await command("gh pr view 13 --json title --jq '{title, number}'");
	const before = JSON.stringify(candidate);
	const result = suggestSimilarBashRule(compiled, candidate);
	assert.ok(result);
	assert.deepEqual(result.mismatch, { index: 2, patternIndex: 2, previous: "12", current: "13" });
	assert.deepEqual(result.additions, []);
	assert.deepEqual(result.pattern, compiled.pattern);
	assert.equal(matchesBashArgumentPattern(compileBashArgumentPattern(result.pattern), candidate), false);
	assert.equal(JSON.stringify(compiled.pattern), original);
	assert.equal(JSON.stringify(candidate), before);
});

test("expands only saved sets on the numeric shadow and reports current raw indices", async () => {
	const compiled = await rule("gh pr view --repo owner/repo --json number,title 12 --jq '{number}'");
	const original = JSON.stringify(compiled.pattern);
	const candidate = await command("gh pr view --repo owner/repo --json title,body 13 --jq '{number,url}'");
	const result = suggestSimilarBashRule(compiled, candidate);
	assert.ok(result);
	assert.deepEqual(result.mismatch, { index: 6, patternIndex: 6, previous: "12", current: "13" });
	assert.deepEqual(result.additions, [{ index: 5, values: ["body"] }, { index: 8, values: ["url"] }]);
	assert.deepEqual(result.pattern.arguments[6], { kind: "exact", raw: "12" });
	assert.ok(matchesBashArgumentPattern(compileBashArgumentPattern(result.pattern), await command(
		"gh pr view --repo owner/repo --json title,body 12 --jq '{number,url}'",
	)));
	assert.equal(JSON.stringify(compiled.pattern), original);
});

test("refuses same PR, other operations, other differences, and malformed selectors", async () => {
	const compiled = await rule("gh pr view 12 --json title --jq '{title}'");
	for (const text of [
		"gh pr view 12 --json title --jq '{title}'",
		"gh pr view 12 --json title,body --jq '{title}'",
		"gh pr list 13 --json title --jq '{title}'",
		"gh issue view 13 --json title --jq '{title}'",
		"other pr view 13 --json title --jq '{title}'",
		"gh pr view '13' --json title --jq '{title}'",
		'gh pr view "$pr" --json title --jq \'{title}\'',
		"gh pr view branch --json title --jq '{title}'",
		"gh pr view 13 --json title --jq '{title}' --web",
		"gh pr view 13 --jq '{title}' --json title",
		"gh pr view 13 --json title,title --jq '{title}'",
		"gh pr view 13 --json body --jq '.title'",
	]) assert.equal(suggestSimilarBashRule(compiled, await command(text)), undefined, text);
	const quoted = await rule("gh pr view '12' --json title");
	assert.equal(suggestSimilarBashRule(quoted, await command("gh pr view 13 --json title")), undefined);
});

test("numeric option values are not PR operands and unknown options are refused", async () => {
	for (const [saved, candidate] of [
		["gh pr view --repo 12 --json title", "gh pr view --repo 13 --json title"],
		["gh pr view --template 12 --json title", "gh pr view --template 13 --json title"],
		["gh pr view --unknown 12 --json title", "gh pr view --unknown 13 --json title"],
		["gh pr view 12 14 --json title", "gh pr view 13 14 --json title"],
	]) {
		const parsed = await command(saved);
		const compiled = compileBashArgumentPattern({ executable: "gh", arguments: parsed.arguments.map((argument, index) =>
			index === parsed.arguments.length - 1 ? { kind: "regex", source: "title" } : { kind: "exact", raw: argument.raw }),
		});
		assert.equal(suggestSimilarBashRule(compiled, await command(candidate)), undefined, candidate);
	}
});

test("requires exact operation prefix and original numeric entry; refuses groups and repeats", async () => {
	const base = (await rule("gh pr view 12 --json title")).pattern;
	const candidate = await command("gh pr view 13 --json title");
	for (const pattern of [
		{ ...base, arguments: base.arguments.map((entry, index) => index === 0 ? { kind: "regex", source: "pr" } : entry) },
		{ ...base, arguments: base.arguments.map((entry, index) => index === 1 ? { kind: "regex", source: "view" } : entry) },
		{ ...base, arguments: base.arguments.map((entry, index) => index === 2 ? { kind: "number" } : entry) },
		{ ...base, arguments: base.arguments.map((entry, index) => index === 2 ? { kind: "group", items: [{ kind: "exact", raw: "12" }] } : entry) },
		{ ...base, repeat: { choice: { kind: "number" }, min: 0 } },
	]) assert.equal(suggestSimilarBashRule(compileBashArgumentPattern(pattern), candidate), undefined);
});

test("retains other saved choices but does not broaden them", async () => {
	const base = (await rule("gh pr view 12 --template format --json title")).pattern;
	const compiled = compileBashArgumentPattern({ ...base, arguments: base.arguments.map((entry, index) =>
		index === 4 ? { kind: "regex", source: "format|other" } : entry),
	});
	assert.ok(suggestSimilarBashRule(compiled, await command("gh pr view 13 --template other --json title")));
	assert.equal(suggestSimilarBashRule(compiled, await command("gh pr view 13 --template unsafe --json title,body")), undefined);
});
