import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { expandLiteralBraceArgument, MAX_BRACE_WORDS } from "../extensions/tool-guard/bash-brace-expansion.ts";

const cwd = process.cwd();
const factsFor = async (command: string) => (await analyzeBash(command, cwd)).commands[0]?.cliFacts;

test("literal lists expand in Bash order and preserve duplicates and affixes", () => {
	assert.deepEqual(expandLiteralBraceArgument("./{a,b}/{x,y}.txt"), ["./a/x.txt", "./a/y.txt", "./b/x.txt", "./b/y.txt"]);
	assert.deepEqual(expandLiteralBraceArgument("{same,same}"), ["same", "same"]);
	assert.deepEqual(expandLiteralBraceArgument("{a..z,other}"), ["a..z", "other"]);
});

test("unsupported lists never generate partial results", () => {
	for (const word of [
		"{a,}", "{,b}", "{a,{b,c}}", "{a,b}{c..f}", "{a,b}}", "{a,{b}", "{a,b}\n", "{a,b\n}", "{a,b}*", "~/{a,b}",
		"{a,'b'}", '{a,b}"post"', '{a,"b c"}', "{a,b\\,c}", "{a,$b}", "{a,$(echo b)}", "{a,`echo b`}", "-{a,b}", "{a,-b}",
	]) assert.equal(expandLiteralBraceArgument(word), undefined, word);
});

test("the expansion limit is enforced per command without affecting separate pipeline stages", async () => {
	const group = "{a,b}".repeat(6);
	assert.equal(expandLiteralBraceArgument(group)?.length, MAX_BRACE_WORDS);
	assert.equal(expandLiteralBraceArgument(`${group}{a,b}`), undefined);
	assert.equal(expandLiteralBraceArgument(`${"x".repeat(4096)}{a,b}`), undefined);
	assert.equal((await factsFor(`cat ${group}`))?.argv.length, MAX_BRACE_WORDS);
	assert.equal(await factsFor(`cat ${group} {a,b}`), undefined);
	const { commands } = await analyzeBash(`cat ${group} | cat ${group}`, cwd);
	assert.deepEqual(commands.map(({ cliFacts }) => cliFacts?.argv.length), [MAX_BRACE_WORDS, MAX_BRACE_WORDS]);
});

test("expanded and literal facts include correctly indexed globs and keep original command text", async () => {
	const command = "rg needle {a,b}.txt /tmp/*.txt '{x,y}' \\{z,w}";
	const [item] = (await analyzeBash(command, cwd)).commands;
	assert.equal(item?.command, command);
	assert.deepEqual(item?.cliFacts?.argv, ["needle", "a.txt", "b.txt", "/tmp/*.txt", "{x,y}", "{z,w}"]);
	assert.deepEqual(item?.cliFacts?.absolutePathGlobIndexes, new Set([3]));
	assert.deepEqual(item?.cliFacts?.withoutBraceExpansion, {
		argv: ["needle", "{a,b}.txt", "/tmp/*.txt", "{x,y}", "{z,w}"], absolutePathGlobIndexes: new Set([2]),
	});
});

test("brace support does not infer executable, Git, SSH, cd or bracket-test facts", async () => {
	for (const command of ["{cat,ls} file", "cd {.,..}", "git log {a,b}", "ssh {host,other} command", "[ -n {a,b} ]", "cat {a,b*}", "cat a{1..3}", "cat {a,$HOME}"]) {
		assert.equal((await factsFor(command))?.withoutBraceExpansion, undefined, command);
	}
	assert.equal((await factsFor("cat <{a,b}"))?.redirects, undefined);
	assert.equal((await factsFor("cat {a,b} > output"))?.redirects, "write");
});
