import assert from "node:assert/strict";
import test from "node:test";

import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";

async function explicitRisk(command: string) {
	const analysis = await analyzeBash(command);
	assert.equal(analysis.parserAvailable, true, command);
	assert.ok(analysis.commands.some((part) => !part.harmless && !part.unfamiliar), command);
	return analysis;
}

test("only static unclassified commands are unfamiliar and remain strict-mode risks", async () => {
	for (const command of ["widget --version", "./project-tool check", "'widget' 'literal $value'", "wi\\dget check", "widget < input.txt", "LS --version"]) {
		const analysis = await analyzeBash(command);
		assert.equal(analysis.commands.length, 1, command);
		assert.equal(analysis.commands[0].harmless, false, command);
		assert.equal(analysis.commands[0].unfamiliar, true, command);
	}
	const analysis = await analyzeBash("echo ok; widget check; rm file");
	assert.deepEqual(analysis.commands.map(({ harmless, unfamiliar }) => [harmless, unfamiliar]), [
		[true, undefined], [false, true], [false, undefined],
	]);
});

test("mutating utilities and opaque interpreters or wrappers are explicit risks", async () => {
	for (const command of [
		"rm file", "mv old new", "cp source target", "mkdir dir", "chmod +x file", "dd if=in of=out", "tee out",
		"/bin/rm file", "'/usr/bin/touch' file", "C:/Windows/System32/cmd.exe /c del file", "r\\m file",
		"bash -c 'ls'", "env widget", "sudo widget", "xargs widget", "timeout 5 widget", "eval 'widget'",
		"source script", ". script", "python3 script.py", "node script.js", "npm run build", "make", "curl url",
		"tar xf archive.tar", "rsync source target", "kill 123", "systemctl restart service", "git reset --hard",
		"/bin/sed -i s/a/b/ file", "command rm file", "find . -delete", "fd -x rm", "sed -i s/a/b/ file",
		"fd .", "fdfind .", "fd --version", "/usr/bin/fd .", "'/usr/bin/fdfind' .", "fd.exe .",
	]) {
		const analysis = await explicitRisk(command);
		assert.equal(analysis.commands[0].unfamiliar, undefined, command);
	}
});

test("unresolved command names and arguments are not unfamiliar", async () => {
	for (const command of [
		"$TOOL_GUARD_UNDEFINED_COMMAND arg", '"$TOOL_GUARD_UNDEFINED_COMMAND" arg', "$(printf widget) arg",
		"widget $TOOL_GUARD_UNDEFINED_ARGUMENT", 'widget "$(printf check)"', "widget `printf check`", "widget *.txt",
		"widget <(ls)", "widget $((x++))", "widget ${value:=changed}", "MODE=value widget check",
		'find . "$TOOL_GUARD_UNDEFINED_ARGUMENT"', 'sed "$TOOL_GUARD_UNDEFINED_ARGUMENT" file',
	]) {
		const analysis = await explicitRisk(command);
		assert.equal(analysis.commands[0].unfamiliar, undefined, command);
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
	assert.equal((await analyzeBash(`widget "$${key}"`)).commands[0].unfamiliar, true);
	const analysis = await analyzeBash(`export ${key}=changed; widget "$${key}"`);
	assert.equal(analysis.commands.at(-1)?.unfamiliar, undefined);
	assert.equal(analysis.commands.at(-1)?.harmless, false);
});

test("writes and dynamic redirects remain explicit risks, including compound or empty commands", async () => {
	for (const command of [
		"widget > out", "ls >|out", "ls >> out", "ls &> out", "ls <> out", "ls 2>&1", "> out",
		"{ ls; } > out", "(ls) > out", "if true; then ls; fi > out", "{ widget; } > out",
		"widget < $TOOL_GUARD_UNDEFINED_INPUT", "widget <<< text", "{ ls; } < $TOOL_GUARD_UNDEFINED_INPUT",
	]) await explicitRisk(command);
	assert.equal((await analyzeBash("echo ok >/dev/null")).commands[0].harmless, true);
	assert.deepEqual((await analyzeBash("widget > out")).commands.map((part) => part.command), ["widget > out"]);
});

test("parser errors cannot leave a partly harmless or unfamiliar-only result", async () => {
	for (const command of ["ls >", "widget &&", "ls; if true; then", "widget 'unterminated"]) {
		const analysis = await explicitRisk(command);
		assert.match(analysis.commands.at(-1)?.reason ?? "", /parser errors/, command);
	}
});

test("shell constructs outside simple commands cannot silently become eligible", async () => {
	for (const command of [
		"f() { ls; }; f", "ls() { widget; }; ls", "function f { :; }", "declare -a values", "export MODE=value", "unset MODE",
		"(( x++ ))", "[[ -v values[$index] ]]", "for x in a b; do widget; done", "for ((i=0;i<2;i++)); do ls; done",
		"case x in x) widget;; esac", "values[$index]=x", "value=$((x++))", "value=${other:=changed}",
	]) await explicitRisk(command);
	for (const command of ["echo x | grep x", "{ echo ok; }", "(echo ok)", "if test -n x; then echo ok; fi", "# comment", "value=literal"]) {
		const analysis = await analyzeBash(command);
		assert.equal(analysis.commands.every((part) => part.harmless), true, command);
	}
});

test("SSH transport stays risky while remote parts retain their own classification", async () => {
	const analysis = await explicitRisk("ssh host 'widget check; rm file'");
	assert.deepEqual(analysis.commands.map(({ name, harmless, unfamiliar }) => [name, harmless, unfamiliar]), [
		["ssh", false, undefined], ["widget", false, true], ["rm", false, undefined],
	]);
	for (const command of [
		"ssh host", 'ssh host "$TOOL_GUARD_UNDEFINED_REMOTE"', "ssh host 'widget > out'", "ssh host 'widget &&'",
		"ssh host 'f() { ls; }; f'", "ssh host 'ssh nested widget'",
	]) await explicitRisk(command);
	for (const remote of ["widget > out", "widget &&", "f() { ls; }; f"]) {
		const result = await analyzeBash(`ssh host '${remote}'`);
		assert.ok(result.commands.slice(1).some((part) => !part.harmless && !part.unfamiliar), remote);
	}
});
