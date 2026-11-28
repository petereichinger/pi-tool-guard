import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BashRule } from "../extensions/tool-guard/types.ts";

const root = await mkdtemp(join(tmpdir(), "guard-fd-policy-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.HOME = root;
const { confirmShell } = await import("../extensions/tool-guard/bash-confirm.ts");
const { registerGuardCommands } = await import("../extensions/tool-guard/commands.ts");
const { invalidateConfigCache, loadConfigs } = await import("../extensions/tool-guard/config-store.ts");
const { readSystemPolicy } = await import("../extensions/tool-guard/system-policy.ts");
const { loadSessionRules, persistedSessionRules } = await import("../extensions/tool-guard/session-rules.ts");
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");

test.after(() => rm(root, { recursive: true, force: true }));
const globalPath = join(process.env.PI_CODING_AGENT_DIR, "extensions", "tool-guard.json");
const fd = "fd -H -d 3 . ~/.config/pi/agent/extensions";
const ctx = { cwd: join(root, "repo"), hasUI: false, isProjectTrusted: () => true };
await mkdir(join(ctx.cwd, ".git"), { recursive: true });

function check(command: string, config: Awaited<ReturnType<typeof loadConfigs>>, session: BashRule[] = [], shell: "bash" | "powershell" = "bash", chill = false) {
	return confirmShell(ctx, shell, command, session, [], config, undefined, undefined, undefined, undefined, undefined, () => chill);
}

test("shipped policy approves only supported fd search layouts", async () => {
	const config = await loadConfigs(ctx);
	assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === "fd.search"));
	assert.deepEqual(config.global.allowRules, []);
	for (const source of [fd, fd.replace("-H ", ""), "fdfind --hidden . --max-depth 3", "fd . 2>/dev/null", "fd -- -x"]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of ["fd -x echo", "fd -X echo", "fd --exec echo", "fd -l", "fd -Hx echo", "fd -d", "fd -d -- .", "fd -d -1", "fd -H --hidden .", "fd --unknown .", "fd -d3 .", "fd . > output", "fd . > output 2>/dev/null", "fd . 1>&2", "fd . <<< 'input'", "fd . ~/\u002a", "fd . ~other/docs", "fd . | wc -l > output", "(fd .) > output", "HOME=/tmp fd . ~/docs", "ssh fixture 'fd .'", "fd .; if true; then"]) {
		assert.equal((await check(source, config))?.block, true, source);
	}
	assert.equal((await check(fd, config, [], "powershell"))?.block, true);
	const notices: string[] = [];
	const ui = { ...ctx, hasUI: true, ui: { notify: (message: string) => notices.push(message) } };
	assert.equal(await confirmShell(ui, "bash", fd, [], [], config), undefined);
	assert.match(notices.join("\n"), /system rule fd\.search/);
});

test("disable, inspect, copy to every scope, clear, and restore without hidden fd approvals", async () => {
	const commands = new Map<string, (args: string, context: any) => Promise<void>>();
	const session: BashRule[] = [];
	let persisted: unknown;
	const notices: string[] = [];
	const ui = { ...ctx, ui: { notify: (message: string) => notices.push(message) } };
	registerGuardCommands({ registerCommand: (name: string, command: { handler: (args: string, context: any) => Promise<void> }) => commands.set(name, command.handler) } as never, {
		bashAllowRules: session, bashDenyRules: [], writeAllowDirectories: [], getSessionRuleErrors: () => [],
		saveSessionRules() { persisted = persistedSessionRules(session, [], []); },
	});
	const run = (name: string, args: string) => commands.get(name)!(args, ui);
	await run("guard-system", "disable fd.search");
	let config = await loadConfigs(ctx);
	assert.equal((await check(fd, config))?.block, true);
	assert.equal((await check(fd, config, [], "bash", true))?.block, true);
	await run("guard-list", "system");
	assert.match(notices.at(-1)!, /fd\.search \[inactive\]/);
	await run("guard-list", "global");
	assert.doesNotMatch(notices.at(-1)!, /fd\.search/);
	await run("guard-list", "all");
	assert.match(notices.at(-1)!, /System Bash allow/);
	await run("guard-clear", "system allow all");
	assert.match(notices.at(-1)!, /System rules are read-only/);
	await run("guard-allow", "system ^fd$");
	assert.match(notices.at(-1)!, /System rules are read-only/);
	assert.deepEqual(session, []);
	await run("guard-system", "show fd.search");
	const rule = JSON.parse(notices.at(-1)!);
	assert.equal(rule.id, "fd.search");
	for (const scope of ["session", "directory", "repo", "global"]) {
		await run("guard-allow-cli", `${scope} ${JSON.stringify(rule)}`);
		assert.match(notices.at(-1)!, new RegExp(`Added ${scope} Bash command rule`));
		config = await loadConfigs(ctx);
		const restored = scope === "session" ? loadSessionRules({ sessionManager: { getEntries: () => [{ type: "custom", customType: "tool-guard-session-rules", data: persisted }] } }).allowRules : [];
		assert.equal(await check(fd, config, restored), undefined, scope);
		if (scope === "directory" || scope === "repo") {
			const untrusted = await loadConfigs({ ...ctx, isProjectTrusted: () => false });
			assert.equal((await check(fd, untrusted))?.block, true, scope);
		}
		await run("guard-clear", `${scope} allow 1`);
		assert.equal((await check(fd, await loadConfigs(ctx), session))?.block, true, scope);
	}
	await run("guard-system", "disable all");
	await run("guard-system", "restore fd.search");
	assert.equal((await check(fd, await loadConfigs(ctx)))?.block, true);
	await run("guard-system", "restore all");
	config = await loadConfigs(ctx);
	assert.equal(await check(fd, config), undefined);
	const deny = compileStoredBashRule("^fd ", "session", "deny");
	assert.match((await confirmShell(ctx, "bash", `pwd && ${fd}`, [], [deny], config))!.reason, /denied by session deny rule/);
	assert.deepEqual(JSON.parse(await readFile(globalPath, "utf8")).bash.allow, []);
});

test("simple commands use independent System rules and prompt when disabled", async () => {
	const cases = [["pwd", "pwd.print"], ["true", "true.exit"], ["false", "false.exit"]] as const;
	try {
		const config = await loadConfigs(ctx);
		for (const source of ["pwd -P", "pwd -L", "true >/dev/null", "false && pwd"]) {
			assert.equal(await check(source, config), undefined, source);
		}
		for (const source of ["pwd output", "pwd -Q", "true word", "false --unknown", "pwd > output"]) {
			assert.equal((await check(source, config, [], "bash", true))?.block, true, source);
		}
		for (const [command, id] of cases) {
			assert.equal(await check(command, config), undefined);
			await writeFile(globalPath, JSON.stringify({ bash: { system: { disabled: [id] } } }));
			invalidateConfigCache();
			const disabled = await loadConfigs(ctx);
			for (const [other] of cases) {
				assert.equal((await check(other, disabled))?.block, other === command ? true : undefined, other);
				assert.equal((await check(other, disabled, [], "bash", true))?.block, other === command ? true : undefined, other);
			}
		}
	} finally {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
	}
});

test("listing and file readers use narrow System rules in strict and Chill modes", async () => {
	const cases = [
		["ls.list", ["ls", "ls -lah -- ~/docs -name", "ls --all -tr .", "ls . >/dev/null"], ["ls --unknown", "ls -laZ .", "ls -a --all ."]],
		["wc.count", ["wc -lw README.md", "wc --bytes -- -name", "wc -l < README.md"], ["wc --files0-from=list", "wc -lx README.md"]],
		["cat.read", ["cat 'notes and files.txt'", "cat -nsv -- -name", "cat --show-ends README.md"], ["cat --unknown README.md", "cat -nZ README.md"]],
		["head.read", ["head -n 4 README.md", "head -n4 README.md", "head --bytes=12 README.md", "head -qv README.md"], ["head -n -4 README.md", "head -n", "head -12 README.md", "head -qn4 README.md"]],
		["tail.read", ["tail -c 12 README.md", "tail -c12 README.md", "tail --lines=4 README.md", "tail -n 5 -- -name"], ["tail -f README.md", "tail -F README.md", "tail --follow=name README.md", "tail -n +4 README.md", "tail --lines=4k README.md"]],
	] as const;
	const config = await loadConfigs(ctx);
	try {
		for (const [id, accepted, rejected] of cases) {
			assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === id));
			for (const chill of [false, true]) {
				for (const source of accepted) assert.equal(await check(source, config, [], "bash", chill), undefined, source);
				assert.equal(await check(`${accepted[0]} | wc -l`, config, [], "bash", chill), undefined, id);
				for (const source of [...rejected, `${accepted[0]} > output`]) {
					assert.equal((await check(source, config, [], "bash", chill))?.block, true, source);
				}
			}
			await writeFile(globalPath, JSON.stringify({ bash: { system: { disabled: [id] } } }));
			invalidateConfigCache();
			const disabled = await loadConfigs(ctx);
			assert.equal((await check(accepted[0], disabled))?.block, true, id);
			assert.equal((await check(accepted[0], disabled, [], "bash", true))?.block, true, id);
		}
		const deny = compileStoredBashRule("^cat ", "session", "deny");
		assert.match((await confirmShell(ctx, "bash", "ls && cat README.md", [], [deny], config))!.reason, /denied by session deny rule/);
	} finally {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
	}
});

test("simple pipelines match per stage while preserving redirect, deny, and context checks", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"head -n20 README.md | wc -l", "cat < input | head -n2 | wc -l", "pwd && fd . | wc -l",
		"cat README.md |& wc -l", "cat README.md | wc -l 2>/dev/null", "cat README.md >/dev/null | wc -l",
		"cat README.md | wc -l >/dev/null | head -n3",
	]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"cat README.md > out | wc -l", "cat README.md | wc -l > out", "cat < input | wc -l > out", "cat | wc > out | head",
		"cat | wc 0<&3", "cat | wc >| out", "cat | wc >/dev/null 2>&1", "cat | wc < $UNRESOLVED_INPUT",
		"cat | wc <<< text", "cat | (wc -l)", "cat | fd -x echo", "cat | wc --unknown", "cat | wc -l | rm out",
		"cat | wc -l && pwd", "export HOME=/tmp; fd . ~/docs | wc -l",
	]) {
		assert.equal((await check(source, config))?.block, true, source);
		assert.equal((await check(source, config, [], "bash", true))?.block, true, source);
	}
	for (const source of ["^head ", "^wc "]) {
		const deny = compileStoredBashRule(source, "session", "deny");
		const result = await confirmShell(ctx, "bash", "head -n20 README.md | wc -l", [], [deny], config);
		assert.match(result!.reason, /denied by session deny rule/);
	}
});

test("migrated utilities match supported queries and prompt for unsafe or unsupported forms", async () => {
	const config = await loadConfigs(ctx);
	const accepted = [
		":", "whoami", "id -u", "uname -a", "which rg", "whereis -b git", "type -a git", "command -v git",
		"date -u +%F", "ps aux", "stat -c %s README.md", "file --brief README.md", "du -sh .", "df -h .",
		"cut -d : -f1-3 input", "cmp -s a b", "comm -23 a b", "sort -nu input | uniq -c", "diff -u a b",
		"grep -in needle input", "rg --no-config -n needle .", "ag -i needle .", "find . -maxdepth 2 -type f -print",
		"sed -n '1,20p' input", "awk '{ print $1 }' input", "cd .", "test -n sample", "[ -z '' ]", "echo --example", "printf '%s\\n' sample",
	];
	for (const source of accepted) assert.equal(await check(source, config), undefined, source);
	const rejected = [
		"command echo hello", "cd ..", "date -s tomorrow", "less input", "more input", "sort -o result input", "uniq input result",
		"diff --unrecognized a b", "rg --pre tool needle input", "find . -delete", "find . -exec echo '{}' ';'",
		"sed -i 's/a/b/' input", "sed 'w output' input", "awk -f script input", "awk '{ print $1 }' key=value input",
		"printf -v name sample", "printf %n count", "echo ok > file", "test -v NAME", "NAME=sample",
	];
	for (const source of rejected) assert.equal((await check(source, config, [], "bash", true))?.block, true, source);
});

test("disabling System leaves no automatic command approvals in strict mode", async () => {
	await writeFile(globalPath, JSON.stringify({ bash: { system: { enabled: false } } }));
	invalidateConfigCache();
	try {
		const config = await loadConfigs(ctx);
		assert.deepEqual(config.allowRules, []);
		for (const source of [":", "cd .", "fd .", "echo ok | wc -l", "printf '%s' ok", "pwd", "rg needle input", "read name", "NAME=literal"]) {
			assert.equal((await check(source, config))?.block, true, source);
		}
		assert.equal(await check("# comment", config), undefined);
	} finally {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
	}
});

test("rg configured through the environment needs explicit --no-config or approval", async () => {
	const previous = process.env.RIPGREP_CONFIG_PATH;
	try {
		const config = await loadConfigs(ctx);
		delete process.env.RIPGREP_CONFIG_PATH;
		assert.equal(await check("rg -n needle input", config), undefined);
		process.env.RIPGREP_CONFIG_PATH = join(root, "rg-options");
		assert.equal((await check("rg -n needle input", config, [], "bash", true))?.block, true);
		assert.equal(await check("rg --no-config -n needle input", config), undefined);
	} finally {
		if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
		else process.env.RIPGREP_CONFIG_PATH = previous;
	}
});

test("global prototype disables carry over to System overrides", async () => {
	const { setSystemPolicyEnabled } = await import("../extensions/tool-guard/config-store.ts");
	await writeFile(globalPath, JSON.stringify({ bash: { defaults: { disabled: ["fd.search"] } } }));
	invalidateConfigCache();
	assert.equal((await check(fd, await loadConfigs(ctx)))?.block, true);
	await setSystemPolicyEnabled(ctx, "disable", "pwd.print");
	const saved = JSON.parse(await readFile(globalPath, "utf8"));
	assert.equal(saved.bash.defaults, undefined);
	assert.deepEqual(saved.bash.system.disabled, ["fd.search", "pwd.print"]);
});

test("invalid global overrides disable shipped rules without discarding valid denies", async () => {
	await writeFile(globalPath, JSON.stringify({ bash: { system: { enabled: "false" }, deny: ["^pwd$"] } }));
	invalidateConfigCache();
	const config = await loadConfigs(ctx);
	assert.match(config.errors.join("\n"), /enabled must be a boolean/);
	assert.equal((await check(fd, config))?.block, true);
	assert.match((await check("pwd", config))!.reason, /denied by global deny rule/);
});

test("CLI rules reject unsupported schema and allow matching a different executable without new code", async () => {
	const entry = (await readSystemPolicy()).find(({ id }) => id === "fd.search")!;
	for (const change of [
		{ id: "bad id" }, { source: ".*" }, { extra: true },
		{ bashCommand: { ...entry.bashCommand, redirects: "any" } },
		{ bashCommand: { ...entry.bashCommand, arguments: { ...entry.bashCommand.arguments, options: [{ names: ["-x", "-x"], takes: "none" }] } } },
	]) assert.throws(() => compileStoredBashRule({ ...entry, ...change }, "session", "allow"), /Invalid Bash CLI rule/);
	assert.throws(() => compileStoredBashRule(entry, "global", "deny"), /only supported in allow/);
	const rule = compileStoredBashRule({ ...entry, id: "fixture.search", bashCommand: { ...entry.bashCommand, executable: ["fixture-search"] } }, "session", "allow");
	const config = await loadConfigs(ctx);
	assert.equal(await check("fixture-search -d 2 .", config, [rule]), undefined);
	assert.equal((await check("fixture-search -d 2 . > output", config, [rule]))?.block, true);
});
