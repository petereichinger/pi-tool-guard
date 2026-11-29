import assert from "node:assert/strict";
import test from "node:test";
import { describeBashForReview } from "../extensions/tool-guard/bash-review-shape.ts";

async function describe(source: string): Promise<any> {
	const result = await describeBashForReview(source);
	assert.ok(result);
	assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
	return result;
}

function nodes(result: any): any[] {
	if (!result || typeof result !== "object") return [];
	return [result, ...Object.values(result).flatMap((value) => Array.isArray(value) ? value.flatMap(nodes) : nodes(value))];
}

function excludes(result: any, secrets: string[]) {
	const serialized = JSON.stringify(result);
	for (const secret of secrets) assert.ok(!serialized.includes(secret), `Leaked ${secret}`);
}

test("retains useful command order, subcommands, options, pipeline and redirect operators", async () => {
	const result = await describe("git diff --stat --output=privateValue /private/repository | head -n 5 >> /private/output");
	assert.equal(result.status, "ok");
	const all = nodes(result);
	assert.deepEqual(all.filter((node) => node.kind === "command").map((node) => node.executable), ["git", "head"]);
	assert.ok(all.some((node) => node.subcommand === "diff"));
	assert.ok(all.some((node) => node.name === "--stat"));
	assert.ok(all.some((node) => node.name === "--output" && node.value === "redacted"));
	assert.ok(all.some((node) => node.kind === "pipeline"));
	assert.ok(all.some((node) => node.operator === "|"));
	assert.ok(all.some((node) => node.kind === "redirect" && node.operators.includes(">>")));
	assert.deepEqual(all.filter((node) => node.kind === "command").map((node) => node.argumentCount), [4, 2]);
	excludes(result, ["privateValue", "/private", "repository"]);
});

test("redacts unknown commands, flags, values, paths, comments and assignments", async () => {
	const secrets = ["CUSTOM_SECRET_TOOL", "CUSTOM_SECRET_FLAG", "SECRET_VALUE", "SECRET_PATH", "SECRET_VARIABLE", "SECRET_COMMENT"];
	const result = await describe("SECRET_VARIABLE=SECRET_VALUE CUSTOM_SECRET_TOOL --CUSTOM_SECRET_FLAG=SECRET_VALUE /SECRET_PATH 'SECRET_VALUE'; # SECRET_COMMENT\n./SECRET_PATH -CUSTOM_SECRET_FLAG SECRET_VALUE");
	excludes(result, secrets);
	const all = nodes(result);
	assert.deepEqual(all.filter((node) => node.kind === "command").map((node) => node.executable), ["redacted", "redacted"]);
	assert.ok(all.some((node) => node.shape === "path"));
	assert.ok(all.some((node) => node.shape === "option"));
	assert.ok(all.some((node) => node.shape === "literal"));
});

test("does not treat arbitrary arguments, scripts, or path basenames as vocabulary", async () => {
	for (const source of ["echo status --SECRET_FLAG", "git SECRET_BRANCH status", "bash -c 'cat /SECRET_PATH; rm /SECRET_PATH'", "/SECRET_PATH/git status", "echo 'git diff --stat'"]) {
		const result = await describe(source);
		excludes(result, ["SECRET_FLAG", "SECRET_BRANCH", "SECRET_PATH"]);
		assert.ok(!nodes(result).some((node) => node.subcommand === "status"));
	}
});

test("keeps compound and substitution structure without variable or function names", async () => {
	const result = await describe("function SECRET_FUNCTION() { if test -f /SECRET_PATH; then (echo $(cat /SECRET_PATH)); else false; fi; }; for SECRET_VARIABLE in SECRET_VALUE; do echo $SECRET_VARIABLE; done");
	excludes(result, ["SECRET_FUNCTION", "SECRET_PATH", "SECRET_VARIABLE", "SECRET_VALUE"]);
	const all = nodes(result);
	for (const kind of ["function_definition", "if_statement", "subshell", "command_substitution", "for_statement"]) {
		assert.ok(all.some((node) => node.kind === kind), kind);
	}
	assert.deepEqual(all.filter((node) => node.kind === "command").map((node) => node.executable), ["test", "echo", "cat", "false", "echo"]);
	assert.ok(all.some((node) => node.shape === "dynamic"));
});

test("preserves redirect types while hiding all targets, heredoc delimiters and bodies", async () => {
	for (const [source, type, operator] of [
		["cat < /SECRET_INPUT", "file_redirect", "<"],
		["echo SECRET_VALUE 2>&1", "file_redirect", ">&"],
		["{ cat; } &> /SECRET_OUTPUT", "file_redirect", "&>"],
		["cat <<< SECRET_VALUE", "herestring_redirect", "<<<"],
		["cat <<SECRET_DELIMITER\nSECRET_BODY $(echo SECRET_VALUE)\nSECRET_DELIMITER", "heredoc_redirect", "<<"],
	]) {
		const result = await describe(source);
		excludes(result, ["SECRET_INPUT", "SECRET_OUTPUT", "SECRET_VALUE", "SECRET_DELIMITER", "SECRET_BODY"]);
		assert.ok(nodes(result).some((node) => node.kind === "redirect" && node.type === type && node.operators.includes(operator)), source);
	}
	for (const source of ["cat < $(echo SECRET_VALUE)", "cat <<EOF\n$(echo SECRET_VALUE)\nEOF", "cat <<< $SECRET_VALUE"]) {
		assert.equal((await describe(source)).status, "unsupported");
	}
});

test("parse errors and empty input never fall back to transcript text", async () => {
	for (const source of ["echo 'SECRET_UNTERMINATED", "cat >", "echo SECRET_VALUE &&", "if true; then echo SECRET_VALUE"]) {
		assert.deepEqual(await describe(source), { version: 1, status: "unsupported", reason: "parse-error" });
	}
	assert.equal(await describeBashForReview(" \n\t"), undefined);
});

test("size, depth, breadth and output are bounded and truncation is explicit", async () => {
	assert.deepEqual(await describe("echo " + "SECRET_VALUE".repeat(10_000)), { version: 1, status: "unsupported", reason: "input-limit" });
	for (const source of ["echo " + "SECRET_VALUE ".repeat(100), "echo SECRET_VALUE;".repeat(1_000), "(".repeat(40) + "echo SECRET_VALUE" + ")".repeat(40)]) {
		const result = await describe(source);
		assert.equal(result.status, "unsupported");
		assert.ok(result.truncated || result.reason);
		assert.ok(JSON.stringify(result).length <= 32_768);
		excludes(result, ["SECRET_VALUE"]);
	}
});
