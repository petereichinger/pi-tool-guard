import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { normalizeShellPathForHost } from "../extensions/tool-guard/shell-path.ts";

async function fixture(t: any) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "tool-guard-cd-")));
	const cwd = join(root, "home");
	await mkdir(join(cwd, "nested"), { recursive: true });
	const keys = ["HOME", "TOOL_GUARD_TEST_TARGET", "TARGET"];
	const inherited = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	process.env.HOME = cwd.replaceAll("\\", "/");
	process.env.TOOL_GUARD_TEST_TARGET = join(cwd, "nested").replaceAll("\\", "/");
	delete process.env.TARGET;
	t.after(async () => {
		for (const key of keys) {
			if (inherited[key] === undefined) delete process.env[key];
			else process.env[key] = inherited[key];
		}
		await rm(root, { recursive: true, force: true });
	});
	return { root, cwd };
}

test("fd requires rules even with known home-relative arguments", async (t) => {
	const { cwd } = await fixture(t);
	const command = "fd -H -d 3 . ~/.config/pi/agent/extensions";
	for (const source of [command, command.replace("fd ", "fdfind "), "fd . ~"]) {
		const risk = (await analyzeBash(source, cwd)).commands[0];

		assert.equal(risk.cliFacts?.executable, source.startsWith("fdfind") ? "fdfind" : "fd");
	}
	assert.deepEqual((await analyzeBash(`${command} -X echo`, cwd)).commands[0].cliFacts?.argv.slice(-2), ["-X", "echo"]);
	assert.match((await analyzeBash(`${command} > output`, cwd)).commands[0].reason, /redirection/);
	for (const path of ["~other/repo", "~+/repo", "~-/repo", "~/a*"]) {
		assert.equal((await analyzeBash(`fd . ${path}`, cwd)).commands[0].cliFacts, undefined, path);
	}
	assert.equal((await analyzeBash(`export HOME=/tmp; ${command}`, cwd)).commands.at(-1)?.cliFacts, undefined);
});

function visibleFacts(facts: Awaited<ReturnType<typeof analyzeBash>>["commands"][number]["cliFacts"]) {
	if (!facts) return undefined;
	const { envKeys, ...visible } = facts;
	return visible;
}

test("CLI facts resolve literal and inherited arguments without approving fd", async (t) => {
	const { cwd } = await fixture(t);
	const analysis = await analyzeBash('fd -H "literal value" "$HOME" ~/nested', cwd);
	assert.deepEqual(visibleFacts(analysis.commands[0].cliFacts), {
		executable: "fd", argv: ["-H", "literal value", process.env.HOME, `${process.env.HOME}/nested`], redirects: "none",
	});

	assert.deepEqual(visibleFacts((await analyzeBash("'fdfind' --version", cwd)).commands[0].cliFacts), {
		executable: "fdfind", argv: ["--version"], redirects: "none",
	});
});

test("CLI facts classify redirects conservatively", async () => {
	for (const [suffix, redirects] of [
		["", "none"], [" < input", "read"], [" >/dev/null", "discard"], [" 2>/dev/null", "discard"],
		[" &>>/dev/null", "discard"], [" > output", "write"], [" >> output", "write"],
		[" >|/dev/null", "write"], [" 2>&1", "none"], [" 0<&3", "unknown"],
		[" > output 2>/dev/null", "write"], [" < input >/dev/null", "discard"],
	]) {
		const command = `fd .${suffix}`;
		assert.equal((await analyzeBash(command)).commands[0].cliFacts?.redirects, redirects, command);
	}
});

test("literal stderr duplication is non-file in commands and pipeline layouts", async () => {
	for (const source of [
		"rg needle 2>&1", "rg needle 2>& 1", "rg needle 2>&1 | head -n 1",
		"rg needle | head -n 1 2>&1", "rg needle 2>&1 | head -n 1 2>&1",
		"rg needle 2>&1; head -n 1 README.md", "rg needle 2>&1 && head -n 1 README.md",
	]) {
		for (const separateWrites of [false, true]) {
			const analysis = await analyzeBash(source, process.cwd(), separateWrites);
			assert.equal(analysis.commands.length, source.includes("head") ? 2 : 1, source);
			for (const risk of analysis.commands) {
				assert.equal(risk.cliFacts?.redirects, "none", source);
				assert.equal(risk.reason, "no matching Bash allow rule", source);
				assert.equal(risk.writeRedirects?.length ?? 0, 0, source);
			}
		}
	}
});

test("stderr duplication does not hide unsupported descriptors or file writes", async (t) => {
	const { cwd } = await fixture(t);
	for (const redirect of ["1>&2", "2>&3", "3>&1", "2>&-", "2>&$FD", '2>&"1"', "2>&1-", "0<&1"]) {
		const source = `rg needle ${redirect} 2>&1`;
		const analysis = await analyzeBash(source, cwd, true);
		assert.notEqual(analysis.commands[0].cliFacts?.redirects, "none", source);
		assert.equal(analysis.commands[0].writeRedirects?.length ?? 0, 0, source);
	}
	for (const source of [
		"rg needle > ../output 2>&1", "rg needle 2>&1 > ../output",
		"rg needle | head -n 1 > ../output 2>&1", "rg needle 2>&1 | head -n 1 > ../output",
	]) {
		const analysis = await analyzeBash(source, cwd, true);
		assert.deepEqual(analysis.commands.flatMap((risk) => risk.writeRedirects ?? []).map(({ target }) => target), [join(cwd, "..", "output")], source);
		assert.ok(analysis.commands.every((risk) => risk.cliFacts?.redirects === "none"), source);
		const combined = await analyzeBash(source, cwd);
		assert.ok(combined.commands.some((risk) => risk.cliFacts?.redirects === "write" || /redirection|file_redirect/.test(risk.reason)), source);
	}
});

test("CLI facts do not guess unknown contexts or compound wrapper semantics", async (t) => {
	const { cwd } = await fixture(t);
	for (const command of [
		"fd *.txt", 'fd "$TARGET"', "MODE=value fd .", "export HOME=/tmp; fd .", "value=$(pwd); fd .",
		"{ fd .; }", "(fd .)", "fd . | (cat)", "! fd .", "if true; then fd .; fi", "for x in a; do fd .; done",
		"fd . > $TARGET", "fd . <<< text", "fd . <<EOF\ntext\nEOF", "fd . >", "fd . <> file", "fd $(pwd)",
		"ssh host 'fd .'",
	]) {
		const analysis = await analyzeBash(command, cwd);
		assert.ok(analysis.commands.length > 0, command);
		assert.equal(analysis.commands.every((risk) => risk.cliFacts === undefined), true, command);
	}
	const analysis = await analyzeBash("ls && fd .; fdfind --version", cwd);
	assert.equal(analysis.commands.filter((risk) => risk.cliFacts).length, 3);
});

test("simple path globs and literal braces preserve context and mark relative globs as unresolved", async () => {
	const next = "rg -n needle README.md";
	for (const separator of [";", " &&", " ||"]) {
		const glob = await analyzeBash(`jq '.records[]' bash-history-*.json${separator} ${next}`);
		assert.deepEqual(glob.commands[0].cliFacts?.argv, [".records[]", "bash-history-*.json"]);
		assert.deepEqual(glob.commands[0].cliFacts?.relativePathGlobIndexes, new Set([1]));
		assert.deepEqual(glob.commands[1].cliFacts?.argv, ["-n", "needle", "README.md"]);

		const brace = await analyzeBash(`rg -n needle docs/{implemented,planned}/index.md${separator} ${next}`);
		assert.ok(brace.commands[0].cliFacts?.withoutBraceExpansion);
		assert.deepEqual(brace.commands[1].cliFacts?.argv, ["-n", "needle", "README.md"]);
	}
	for (const before of [
		"rg -n needle $(pwd)", "rg -n needle <(pwd)", "rg -n needle ${RIPGREP_CONFIG_PATH:=config}",
		"rg -n needle $((value=1))", "wait -p out*", "MODE=value rg -n needle *.md",
		"cd docs/*", "rg -n needle *.md | head -n 1",
	]) {
		const analysis = await analyzeBash(`${before}; ${next}`);
		assert.equal(analysis.commands.at(-1)?.cliFacts, undefined, before);
	}
});

test("simple pipeline stages keep separate CLI facts and enclosing writes stay visible", async (t) => {
	const { cwd } = await fixture(t);
	const analysis = await analyzeBash("fd -H . ~/docs < input | wc -l > output", cwd);
	assert.deepEqual(analysis.commands.map(({ command, cliFacts }) => [command, visibleFacts(cliFacts)]), [
		["fd -H . ~/docs < input", { executable: "fd", argv: ["-H", ".", `${process.env.HOME}/docs`], redirects: "read" }],
		["wc -l", { executable: "wc", argv: ["-l"], redirects: "none" }],
		["> output", undefined],
	]);
});

test("supplied startup environment isolates inherited arguments and exported names", async (t) => {
	const { cwd } = await fixture(t);
	const env = { HOME: cwd.replaceAll("\\", "/"), TARGET: "startup-value" };
	const analysis = await analyzeBash('echo "$TARGET" "$HOME"; value=local; echo "$value"', cwd, false, env);
	assert.deepEqual(analysis.commands[0].cliFacts?.argv, ["startup-value", env.HOME]);
	assert.deepEqual(analysis.commands[1].assignmentFacts?.exportedNames, new Set(["HOME", "TARGET"]));
	assert.deepEqual(analysis.commands[2].cliFacts?.argv, ["local"]);
	assert.equal((await analyzeBash('echo "$TOOL_GUARD_TEST_TARGET"', cwd, false, env)).commands[0].cliFacts, undefined);
	const supplied = { ...env, RIPGREP_CONFIG_PATH: "config" };
	assert.equal((await analyzeBash("rg needle", cwd, false, supplied)).commands[0].cliFacts?.envKeys?.has("RIPGREP_CONFIG_PATH"), true);
	assert.equal((await analyzeBash("rg needle", cwd, false, env)).commands[0].cliFacts?.envKeys?.has("RIPGREP_CONFIG_PATH"), false);
	assert.deepEqual(env, { HOME: cwd.replaceAll("\\", "/"), TARGET: "startup-value" });
});

test("known startup keeps context after simple pipelines without leaking stage mutations", async (t) => {
	const { cwd } = await fixture(t);
	for (const source of [
		"cat | wc; pwd", "cat | wc && pwd", "cat | wc || pwd",
		"cat | cd nested; pwd", "cat | read HOME; pwd",
		"cat | wc > output; pwd", "cat | wc 2>&1; pwd",
	]) {
		const analysis = await analyzeBash(source, cwd, true, {});
		assert.equal(analysis.commands.at(-1)?.cliFacts?.executable, "pwd", source);
		assert.equal((await analyzeBash(source, cwd, true)).commands.at(-1)?.cliFacts, undefined, source);
	}
	for (const source of ["export HOME=/tmp; cat | wc; pwd", "cat | (wc); pwd", "shopt -s lastpipe; cat | wc; pwd"]) {
		assert.equal((await analyzeBash(source, cwd, true, {})).commands.at(-1)?.cliFacts, undefined, source);
	}
	const analysis = await analyzeBash("cat | cd nested; echo ok > result", cwd, true, {});
	assert.equal(analysis.commands.at(-1)?.writeRedirects?.[0].target, join(cwd, "result"));
});

test("set listing and pipefail preserve context without evaluating arbitrary set options", async (t) => {
	const { cwd } = await fixture(t);
	for (const command of ["set -o", "set -o pipefail"]) {
		assert.equal((await analyzeBash(`${command}; pwd`, cwd, false, {})).commands.at(-1)?.cliFacts?.executable, "pwd");
	}
	const analysis = await analyzeBash('set -o pipefail; echo "$SHELLOPTS"', cwd, false, { SHELLOPTS: "braceexpand:hashall" });
	assert.deepEqual(analysis.commands.at(-1)?.cliFacts?.argv, ["braceexpand:hashall:pipefail"]);
	for (const command of ["set +o pipefail", "set -o lastpipe", "set -o pipefail -- extra"]) {
		assert.equal((await analyzeBash(`${command}; pwd`, cwd, false, {})).commands.at(-1)?.cliFacts, undefined, command);
	}
});

test("cd boundary stays at the starting workspace after a directory change", async (t) => {
	const { cwd } = await fixture(t);
	const analysis = await analyzeBash("cd nested && cd .. && echo ok > result", cwd, true, {});
	assert.deepEqual(analysis.commands.slice(0, 2).map((risk) => risk.cdDestination), [join(cwd, "nested"), cwd]);
	assert.deepEqual(analysis.commands.slice(0, 2).map((risk) => risk.cliFacts?.cwdDestination), ["inside", "inside"]);
	assert.equal(analysis.commands.at(-1)?.writeRedirects?.[0].target, join(cwd, "result"));
});

test("cd retains logical PWD while attaching the canonical destination", { skip: process.platform === "win32" }, async (t) => {
	const { root, cwd } = await fixture(t);
	const outside = join(root, "outside");
	await mkdir(outside);
	await symlink(outside, join(cwd, "link"));
	const logical = await analyzeBash('cd -L link && echo "$PWD" && cd ..', cwd, false, {});
	assert.equal(logical.commands[0].cdDestination, outside);
	assert.deepEqual(logical.commands[1].cliFacts?.argv, [join(cwd, "link")]);
	assert.equal(logical.commands[2].cdDestination, cwd);
	const physical = await analyzeBash('cd -P link && echo "$PWD" && cd ..', cwd, false, {});
	assert.deepEqual(physical.commands[1].cliFacts?.argv, [outside]);
	assert.equal(physical.commands[2].cdDestination, root);
});

test("blocked builtin candidates survive unknown context, expansions, and wrappers", async () => {
	for (const [command, candidate] of [
		["source missing", "source"], [". missing", "."], ["eval '$UNKNOWN'", "eval"],
		["shopt -s lastpipe", "shopt"], ["shopt -u lastpipe", "shopt"], ["shopt -ps lastpipe", "shopt"],
		["shopt -s $OPTIONS", "shopt"], ["source $(printf file)", "source"],
		["command source missing", "source"], ["command -p -- eval '$UNKNOWN'", "eval"],
		["builtin -- . missing", "."], ["builtin command -p builtin eval '$UNKNOWN'", "eval"],
	]) {
		for (const prefix of ["", "export HOME=/tmp; "]) {
			const analysis = await analyzeBash(prefix + command);
			const risk = analysis.commands.find((risk) => risk.command === command);
			assert.equal(risk?.blockedBuiltin, candidate, prefix + command);
		}
	}
	assert.equal((await analyzeBash('"$RUN" file', process.cwd(), false, { RUN: "source" })).commands[0].blockedBuiltin, "source");
	for (const command of [
		"command -v source", "command -V eval", "command -pv shopt", "builtin --help",
		"source --help", "eval --help", "shopt", "shopt -p", "shopt -q lastpipe",
		"shopt -op lastpipe", "shopt -s", "help source", "echo source",
	]) assert.equal((await analyzeBash(command)).commands[0].blockedBuiltin, undefined, command);
});

test("normalizes MSYS drive paths only on Windows", () => {
	assert.equal(normalizeShellPathForHost("/d/source/repo", "win32"), "D:/source/repo");
	assert.equal(normalizeShellPathForHost("/d", "win32"), "D:/");
	assert.equal(normalizeShellPathForHost("/home/user/repo", "win32"), "/home/user/repo");
	assert.equal(normalizeShellPathForHost("/d/source/repo", "linux"), "/d/source/repo");
});

test("allows cd into the current directory or a subdirectory", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "tool-guard-cd-"));
	const child = join(cwd, "nested folder");
	await mkdir(child);
	t.after(() => rm(cwd, { recursive: true, force: true }));

	const targets = [cwd, child];
	if (process.platform === "win32") targets.push(child.replace(/^([a-zA-Z]):[\\/]/, (_match, drive) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/"));
	for (const target of targets) {
		const analysis = await analyzeBash(`cd "${target.replaceAll("\\", "/")}"`, cwd);
		assert.deepEqual(analysis.commands.map(({ name, cliFacts }) => ({ name, destination: cliFacts?.cwdDestination })), [
			{ name: "cd", destination: "inside" },
		]);
	}
});

test("does not automatically allow cd outside the current directory or to a dynamic destination", async (t) => {
	const { cwd } = await fixture(t);
	try {
		const outside = await analyzeBash("cd ..", cwd);

		assert.equal(outside.commands[0].cliFacts?.cwdDestination, "outside");

		const dynamic = await analyzeBash('cd "$TARGET"', cwd);

		assert.equal(dynamic.commands[0].cliFacts, undefined);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("allows cd to inherited home and simple environment variable paths", async (t) => {
	const { cwd } = await fixture(t);
	for (const target of ["$HOME", "${HOME}/nested", '"$HOME/nested"', '"${HOME}"', "$TOOL_GUARD_TEST_TARGET", '"${TOOL_GUARD_TEST_TARGET}"']) {
		const analysis = await analyzeBash(`cd ${target}`, cwd);
		assert.equal(analysis.commands[0].cliFacts?.cwdDestination, "inside", target);
	}
});

test("requires quotes around expanded cd paths containing spaces", async (t) => {
	const { cwd } = await fixture(t);
	const target = join(cwd, "nested folder");
	await mkdir(target);
	process.env.TOOL_GUARD_TEST_TARGET = target.replaceAll("\\", "/");
	assert.equal((await analyzeBash('cd "$TOOL_GUARD_TEST_TARGET"', cwd)).commands[0].cliFacts?.cwdDestination, "inside");
	assert.equal((await analyzeBash("cd $TOOL_GUARD_TEST_TARGET", cwd)).commands[0].cliFacts?.cwdDestination, undefined);
});

test("does not guess cd targets affected by CDPATH or inline environment assignments", async (t) => {
	const { cwd } = await fixture(t);
	assert.equal((await analyzeBash('CDPATH=/elsewhere cd nested', cwd)).commands[0].cliFacts?.cwdDestination, undefined);
	const previous = process.env.CDPATH;
	t.after(() => {
		if (previous === undefined) delete process.env.CDPATH;
		else process.env.CDPATH = previous;
	});
	process.env.CDPATH = "/elsewhere";
	assert.equal((await analyzeBash('cd nested', cwd)).commands[0].cliFacts?.cwdDestination, undefined);
});

test("does not resolve unknown or complex cd expansions", async (t) => {
	const { cwd } = await fixture(t);
	for (const command of ['cd "$TARGET"', "cd ${TARGET}", 'cd "${HOME:-/elsewhere}"', 'cd "$(pwd)"', "cd $((1 + 1))"]) {
		const analysis = await analyzeBash(command, cwd);

	}
});

test("does not assume inherited cd variables survive shell mutations or loops", async (t) => {
	const { cwd } = await fixture(t);
	for (const command of [
		'HOME=/elsewhere; cd "$HOME"',
		'export HOME=/elsewhere; cd "${HOME}"',
		'printf -v HOME /elsewhere; cd "$HOME"',
		'for HOME in /elsewhere; do cd "$HOME"; done',
		'TOOL_GUARD_TEST_TARGET=/elsewhere; cd "$TOOL_GUARD_TEST_TARGET"',
	]) {
		const analysis = await analyzeBash(command, cwd);
		const cd = analysis.commands.find((item) => item.name === "cd");
		assert.ok(cd, command);
		assert.equal(cd.cliFacts?.cwdDestination, undefined, command);
	}
});

test("cd resolves logical and physical parent traversal separately", { skip: process.platform === "win32" }, async (t) => {
	const { root, cwd } = await fixture(t);
	const outside = join(root, "outside");
	await mkdir(join(outside, "child"), { recursive: true });
	await symlink(join(outside, "child"), join(cwd, "link"));
	for (const [options, destination] of [["", cwd], ["-L ", cwd], ["-P ", outside], ["-PL ", cwd], ["-LP ", outside]]) {
		for (const target of ["link/..", '"${HOME}/link/.."']) {
			const command = `cd ${options}${target}`;
			const analysis = await analyzeBash(command, cwd);
			assert.equal(analysis.commands[0].cdDestination, destination, command);
			assert.equal(analysis.commands[0].cliFacts?.cwdDestination, destination === cwd ? "inside" : "outside", command);
		}
	}
});

test("allows a read-only command that discards output to /dev/null", async () => {
	for (const redirect of [">/dev/null", "2>/dev/null", "&>/dev/null"]) {
		const analysis = await analyzeBash(`rg -n "issue.?8|#8|TODO|planned" README.md AGENTS.md .forgejo .git ${redirect}`);
		assert.deepEqual(analysis.commands.map(({ name, cliFacts }) => ({ name, redirects: cliFacts?.redirects })), [
			{ name: "rg", redirects: "discard" },
		]);
	}
});

test("analyzes a quoted ssh remote command command-by-command", async () => {
	const analysis = await analyzeBash("ssh host 'ls && rm -rf /tmp/example'");

	assert.deepEqual(
		analysis.commands.map(({ command, name, splitter }) => ({ command, name, splitter })),
		[
			{ command: "ssh host", name: "ssh", splitter: undefined },
			{ command: "ls", name: "ls", splitter: "ssh remote →" },
			{ command: "rm -rf /tmp/example", name: "rm", splitter: "&&" },
		],
	);
});

test("accounts for ssh options and space-joined remote argv", async () => {
	const analysis = await analyzeBash("ssh -p 2222 host echo 'okay; touch /tmp/example'");

	assert.equal(analysis.commands[0].command, "ssh -p 2222 host");
	assert.deepEqual(
		analysis.commands.slice(1).map(({ command }) => ({ command })),
		[
			{ command: "echo okay" },
			{ command: "touch /tmp/example" },
		],
	);
});

test("does not guess an ssh command containing local expansion", async () => {
	const analysis = await analyzeBash('ssh host "$REMOTE_COMMAND"');

	assert.equal(analysis.commands.length, 1);
	assert.equal(analysis.commands[0].name, "ssh");

});
