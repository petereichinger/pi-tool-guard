import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";

test("CLI facts capture executable names and arguments without a name-based risk list", async () => {
	for (const [source, executable] of [
		["widget --version", "widget"], ["./project-tool check", "./project-tool"],
		["'widget' 'literal $value'", "widget"], ["wi\\dget check", "widget"], ["rm file", "rm"], ["bash -c 'ls'", "bash"],
	]) {
		const analysis = await analyzeBash(source);
		assert.equal(analysis.parserAvailable, true, source);
		assert.equal(analysis.commands.length, 1, source);
		assert.equal(analysis.commands[0].cliFacts?.executable, executable, source);
	}
});

test("dynamic executable names and arguments do not produce CLI facts", async () => {
	for (const source of [
		'"$TOOL_GUARD_UNDEFINED_COMMAND" arg', "$(printf widget) arg", "widget $TOOL_GUARD_UNDEFINED_ARGUMENT",
		'widget "$(printf check)"', "widget `printf check`", "widget *.txt", "widget <(ls)",
		"widget $((x++))", "widget ${value:=changed}", "MODE=value widget check",
	]) {
		const analysis = await analyzeBash(source);
		assert.ok(analysis.commands.length > 0, source);
		assert.equal(analysis.commands[0].cliFacts, undefined, source);
	}
});

test("inherited argument values are usable only while shell context is known", async (t) => {
	const key = "TOOL_GUARD_CLASSIFICATION_ARGUMENT";
	const inherited = process.env[key];
	process.env[key] = "check";
	t.after(() => {
		if (inherited === undefined) delete process.env[key];
		else process.env[key] = inherited;
	});
	assert.deepEqual((await analyzeBash(`widget "$${key}"`)).commands[0].cliFacts?.argv, ["check"]);
	const analysis = await analyzeBash(`export ${key}=changed; widget "$${key}"`);
	assert.equal(analysis.commands.at(-1)?.cliFacts, undefined);
});

test("redirects stay visible even outside simple commands", async () => {
	for (const source of ["widget > out", "> out", "{ ls; } > out", "(ls) > out", "if true; then ls; fi > out"]) {
		const analysis = await analyzeBash(source);
		assert.ok(analysis.commands.some(({ command }) => command.includes("> out")), source);
	}
	for (const source of ["widget < $TOOL_GUARD_UNDEFINED_INPUT", "widget <<< text"]) {
		const { commands } = await analyzeBash(source);
		assert.ok(commands.length > 0, source);
		assert.ok(commands.every(({ cliFacts }) => !cliFacts || cliFacts.redirects === "unknown"), source);
	}
	assert.equal((await analyzeBash("echo ok >/dev/null")).commands[0].cliFacts?.redirects, "discard");
});

test("parser errors produce a separate approval item", async () => {
	for (const source of ["ls >", "widget &&", "ls; if true; then", "widget 'unterminated"]) {
		const analysis = await analyzeBash(source);
		assert.match(analysis.commands.at(-1)?.reason ?? "", /parser errors/, source);
	}
});

test("unsupported shell constructs produce approval items without CLI facts", async () => {
	for (const source of [
		"function f { :; }", "declare -a values", "export MODE=value", "unset MODE", "(( x++ ))",
		"[[ -v values[$index] ]]", "for x in a b; do widget; done", "case x in x) widget;; esac", "value=literal",
		"values[$index]=x", "value=$((x++))", "value=${other:=changed}", "{ echo ok; }", "(echo ok)", "if test -n x; then echo ok; fi",
	]) {
		const analysis = await analyzeBash(source);
		assert.ok(analysis.commands.length > 0, source);
		assert.ok(analysis.commands.every(({ cliFacts }) => cliFacts === undefined), source);
	}
	assert.deepEqual((await analyzeBash("# comment")).commands, []);
});

test("SSH transport has only local arguments; remote commands have no local CLI facts", async () => {
	const analysis = await analyzeBash("ssh -p 2222 host 'widget check; rm file'");
	assert.deepEqual(analysis.commands.map(({ name }) => name), ["ssh", "widget", "rm"]);
	assert.deepEqual(analysis.commands[0]?.cliFacts?.argv, ["-p", "2222", "host"]);
	assert.ok(analysis.commands.slice(1).every(({ cliFacts }) => cliFacts === undefined));
});
