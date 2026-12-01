import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { invocation } from "./fixtures/bash-rules.ts";
import type { BashRule } from "../extensions/tool-guard/types.ts";

const root = await mkdtemp(join(tmpdir(), "guard-fd-policy-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.HOME = root;
const { confirmShell } = await import("../extensions/tool-guard/bash-confirm.ts");
const { addPersistentRule, removePersistentRule, setSystemPolicyEnabled, invalidateConfigCache, loadConfigs } = await import("../extensions/tool-guard/config-store.ts");
const { readSystemPolicy } = await import("../extensions/tool-guard/system-policy.ts");
const { loadSessionRules, persistedSessionRules } = await import("../extensions/tool-guard/session-rules.ts");
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");

test.after(() => rm(root, { recursive: true, force: true }));
const globalPath = join(process.env.PI_CODING_AGENT_DIR, "extensions", "tool-guard.json");
const fd = "fd -H -d 3 . ~/.config/pi/agent/extensions";
const ctx = { cwd: join(root, "repo"), hasUI: false, isProjectTrusted: () => true };
await mkdir(join(ctx.cwd, ".git"), { recursive: true });

function check(command: string, config: Awaited<ReturnType<typeof loadConfigs>>, session: BashRule[] = []) {
	return confirmShell(ctx, command, session, [], config);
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
});

test("fd exclusions and the Bash version query use bounded System rules", async () => {
	const config = await loadConfigs(ctx);
	for (const source of ["fd -HI -E .git -E node_modules . docs", "fdfind --no-ignore --exclude='*.tmp' .", "bash --version | head -1"]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"fd -HIx echo", "fd -HIX echo", "fd -E --exec echo", "fd --exclude", "fd -HI . --exec echo",
		`fd ${"-E skip ".repeat(17)}.`, "bash -c 'pwd'", "bash --version script.sh", "bash -c 'pwd' --version",
	]) assert.equal((await check(source, config))?.block, true, source);
});

test("System rules check both expanded and literal brace operands without changing redirect or deny precedence", async () => {
	const config = await loadConfigs(ctx);
	for (const source of ["cat {a,b}.txt", "wc -l {src,test}/{a,b}.ts", "cat {a,b} | wc -l", "cat {a,b} 2>/dev/null"]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"uniq {input,output}", "cut -b {1,2} input", "cat {a,b} > output", "cat {a,b} | wc -l > output",
		"fd . {path,--exec}", "cat {a,b}*", "cat {a,{b,c}}", "cat {1..4}", "set +B; cat {a,b}",
	]) assert.equal((await check(source, config))?.block, true, source);
	const deny = compileStoredBashRule((await readSystemPolicy()).find(({ id }) => id === "cat.read")!, "session", "deny");
	assert.match((await confirmShell(ctx, "cat {a,b}", [], [deny], config))?.reason ?? "", /denied by/);
});

test("System rules copy to every user scope and enable independently without hidden approvals", async () => {
	const rule = (await readSystemPolicy()).find(({ id }) => id === "fd.search")!;
	await setSystemPolicyEnabled(ctx, "disable", rule.id);
	let config = await loadConfigs(ctx);
	assert.equal((await check(fd, config))?.block, true);
	assert.ok(config.systemPolicyEntries.some((entry) => entry.id === rule.id));
	assert.deepEqual(config.global.allowRules, []);

	for (const scope of ["session", "directory", "repo", "global"] as const) {
		let session: BashRule[] = [];
		if (scope === "session") {
			const compiled = compileStoredBashRule(rule, scope, "allow");
			const persisted = persistedSessionRules([compiled], [], []);
			session = loadSessionRules({ sessionManager: { getEntries: () => [{
				type: "custom", customType: "tool-guard-session-rules", data: persisted,
			}] } }).allowRules;
			assert.deepEqual(session.map((entry) => entry.cliRule), [rule]);
		} else {
			await addPersistentRule(ctx, scope, "allow", rule);
		}
		config = await loadConfigs(ctx);
		assert.equal(await check(fd, config, session), undefined, scope);
		if (scope === "directory" || scope === "repo") {
			const untrusted = await loadConfigs({ ...ctx, isProjectTrusted: () => false });
			assert.equal((await check(fd, untrusted))?.block, true, scope);
		}
		if (scope === "session") session = [];
		else {
			const file = config[scope];
			assert.ok(file);
			assert.deepEqual(file.allowRules.map((entry) => entry.cliRule), [rule]);
			await removePersistentRule(ctx, file, "allow", 0);
		}
		assert.equal((await check(fd, await loadConfigs(ctx), session))?.block, true, scope);
	}

	await setSystemPolicyEnabled(ctx, "disable", "pwd.print");
	await setSystemPolicyEnabled(ctx, "restore", rule.id);
	config = await loadConfigs(ctx);
	assert.equal(await check(fd, config), undefined);
	assert.equal((await check("pwd", config))?.block, true);
	await setSystemPolicyEnabled(ctx, "restore", "pwd.print");
	config = await loadConfigs(ctx);
	assert.equal(await check("pwd", config), undefined);
	const deny = compileStoredBashRule(rule, "session", "deny");
	assert.match((await confirmShell(ctx, `pwd && ${fd}`, [], [deny], config))!.reason, /denied by session deny rule/);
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
			assert.equal((await check(source, config))?.block, true, source);
		}
		for (const [command, id] of cases) {
			assert.equal(await check(command, config), undefined);
			await writeFile(globalPath, JSON.stringify({ bash: { system: { disabled: [id] } } }));
			invalidateConfigCache();
			const disabled = await loadConfigs(ctx);
			for (const [other] of cases) {
				assert.equal((await check(other, disabled))?.block, other === command ? true : undefined, other);
			}
		}
	} finally {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
	}
});

test("listing and file readers use narrow System rules in normal mode", async () => {
	const cases = [
		["ls.list", ["ls", "ls -lah -- ~/docs -name", "ls --all -tr .", "ls . >/dev/null"], ["ls --unknown", "ls -laZ .", "ls -a --all ."]],
		["wc.count", ["wc -lw README.md", "wc --bytes -- -name", "wc -l < README.md"], ["wc --files0-from=list", "wc -lx README.md"]],
		["cat.read", ["cat 'notes and files.txt'", "cat -nsv -- -name", "cat --show-ends README.md"], ["cat --unknown README.md", "cat -nZ README.md"]],
		["head.read", ["head -n 4 README.md", "head -n4 README.md", "head --bytes=12 README.md", "head -qv README.md"], ["head -n -4 README.md", "head -n", "head -qn4 README.md"]],
		["tail.read", ["tail -c 12 README.md", "tail -c12 README.md", "tail --lines=4 README.md", "tail -n 5 -- -name"], ["tail -f README.md", "tail -F README.md", "tail --follow=name README.md", "tail -n +4 README.md", "tail --lines=4k README.md"]],
	] as const;
	const config = await loadConfigs(ctx);
	try {
		for (const [id, accepted, rejected] of cases) {
			assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === id));
			for (const source of accepted) assert.equal(await check(source, config), undefined, source);
			assert.equal(await check(`${accepted[0]} | wc -l`, config), undefined, id);
			for (const source of [...rejected, `${accepted[0]} > output`]) {
				assert.equal((await check(source, config))?.block, true, source);
			}
			await writeFile(globalPath, JSON.stringify({ bash: { system: { disabled: [id] } } }));
			invalidateConfigCache();
			const disabled = await loadConfigs(ctx);
			assert.equal((await check(accepted[0], disabled))?.block, true, id);
		}
		const deny = compileStoredBashRule(invocation("cat", "README.md"), "session", "deny");
		assert.match((await confirmShell(ctx, "ls && cat README.md", [], [deny], config))!.reason, /denied by session deny rule/);
	} finally {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
	}
});

test("git log accepts a standalone numeric count under the existing System rule", async () => {
	const gitCtx = { ...ctx, cwd: join(root, "git-repo") };
	const gitDir = join(gitCtx.cwd, ".git");
	await mkdir(join(gitDir, "objects"), { recursive: true });
	await mkdir(join(gitDir, "refs"));
	await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	const config = await loadConfigs(gitCtx);
	const run = (source: string, denies: BashRule[] = []) => confirmShell(gitCtx, source, [], denies, config);
	for (const source of ["git log -4", "git log -25 --oneline", "git log --oneline -0", "git log HEAD -4 -- README.md", "git log -n4", "git log --max-count=4"]) {
		assert.equal(await run(source), undefined, source);
	}
	for (const source of ["git log -4x", "git log -4 -5", "git log -4 -n 5", "git log -4 --unknown", "git log -4 > output", "git -C .. log -4"]) {
		assert.equal((await run(source))?.block, true, source);
	}
	const deny = compileStoredBashRule(invocation("git", "log", "-4"), "session", "deny");
	assert.match((await run("git log -4", [deny]))!.reason, /denied by session deny rule/);
	await writeFile(join(gitDir, "config"), "[log]\n\tshowSignature = true\n");
	assert.equal(await run("git log -4"), undefined);
	const untrusted = { ...gitCtx, isProjectTrusted: () => false };
	assert.equal((await confirmShell(untrusted, "git log -4", [], [], config))?.block, true);
});

test("simple pipelines match per stage while preserving redirect, deny, and context checks", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"head -n20 README.md | wc -l", "cat < input | head -n2 | wc -l", "pwd && fd . | wc -l",
		"cat README.md |& wc -l", "cat README.md | wc -l 2>/dev/null", "cat README.md >/dev/null | wc -l",
		"cat README.md | wc -l >/dev/null | head -n3", "cat | wc >/dev/null 2>&1", "cat 2>&1 | wc -l",
	]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"cat README.md > out | wc -l", "cat README.md | wc -l > out", "cat < input | wc -l > out", "cat | wc > out | head",
		"cat | wc 0<&3", "cat | wc >| out", "cat | wc >/dev/null 2>&3", "cat | wc < $UNRESOLVED_INPUT",
		"cat | wc <<< text", "cat | (wc -l)", "cat | fd -x echo", "cat | wc --unknown", "cat | wc -l | rm out",
		"cat | wc -l && pwd", "export HOME=/tmp; fd . ~/docs | wc -l",
	]) {
		assert.equal((await check(source, config))?.block, true, source);
	}
	for (const entry of [invocation("head", "-n20", "README.md"), invocation("wc", "-l")]) {
		const deny = compileStoredBashRule(entry, "session", "deny");
		const result = await confirmShell(ctx, "head -n20 README.md | wc -l", [], [deny], config);
		assert.match(result!.reason, /denied by session deny rule/);
	}
});

test("set option listing and pipefail use exact independent System rules", async () => {
	const config = await loadConfigs(ctx);
	const session = [compileStoredBashRule(invocation("npm", "test"), "session", "allow")];
	const source = "set -o pipefail; npm test | tail -n 12";
	assert.equal(await check(source, config, session), undefined);
	assert.equal(await check("set -o pipefail && npm test | tail -n 12", config, session), undefined);
	for (const command of ["set -o", "set -o pipefail", "set -o; pwd", "set -o pipefail; pwd"]) {
		assert.equal(await check(command, config), undefined, command);
	}
	for (const [command, id] of [["set -o", "set.options"], ["set -o pipefail", "set.pipefail"]]) {
		const disabled = { ...config, allowRules: config.allowRules.filter((rule) => rule.scope !== "system" || rule.cliRule.id !== id) };
		assert.equal((await check(command, disabled))?.block, true, command);
	}
	for (const command of ["set -o --", "set -o pipefail --", "set -o pipefail extra", "set +o pipefail", "set -opipefail", "set -o allexport", "set -o > output"]) {
		assert.equal((await check(command, config))?.block, true, command);
	}
	for (const set of ["set -o allexport", "set -a -o pipefail", "set -o pipefail -- other", 'set -o "$OPTION"']) {
		const parsed = await parseBashArgumentCommand(set);
		assert.ok(parsed);
		const allowSet = compileStoredBashRule({ argumentPattern: {
			executable: parsed.executable, arguments: parsed.arguments.map(({ raw, value }, index) =>
				index === 0 ? { kind: "regex", source: value } : { kind: "exact", raw }),
		} }, "session", "allow");
		const blocked = await check(`${set}; npm test | tail -n 12`, config, [allowSet, session[0]!]);
		assert.equal(blocked?.block, true, set);
		assert.match(blocked!.reason, /⚠️ \| tail -n 12/, set);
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
		"printf -v name sample", "printf %n count", "echo ok > file", "test -v NAME", "PATH=sample",
	];
	for (const source of rejected) assert.equal((await check(source, config))?.block, true, source);
});

test("manual-reviewed Bash builtins allow display forms but not state changes", async () => {
	const config = await loadConfigs(ctx);
	const cases = [
		["help.print", ["help", "help -d cd pwd", "help -ms 'read*'", "help -s cd >/dev/null"],
			["help -q cd", "help -sdq cd", "help $TOPIC", "help -s cd > output"]],
		["dirs.print", ["dirs", "dirs -l", "dirs -l -p", "dirs -v | wc -l"],
			["dirs -c", "dirs -l -c", "dirs -lp", "dirs +0", "dirs -0", "dirs > output"]],
		["umask.print", ["umask", "umask -p", "umask -S", "umask -pS"],
			["umask 077", "umask -S u=rwx", "umask -p -- 077", "umask -p > output"]],
	] as const;
	for (const [id, accepted, rejected] of cases) {
		assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === id), id);
		for (const source of accepted) assert.equal(await check(source, config), undefined, source);
		for (const source of rejected) assert.equal((await check(source, config))?.block, true, source);
	}
	for (const source of ["help $(pwd)", "builtin umask", "command -p printf example", "pushd .", "popd"]) {
		assert.equal((await check(source, config))?.block, true, source);
	}
	const deny = compileStoredBashRule(invocation("umask", "-S"), "session", "deny");
	assert.match((await confirmShell(ctx, "umask -S", [], [deny], config))?.reason ?? "", /denied by session deny rule/);
});

test("manual-reviewed System variants keep option, operand, and redirect limits", async () => {
	const config = await loadConfigs(ctx);
	const cases = [
		[["ls -bvX .", "ls --escape ."], ["ls --escape=always .", "ls --unknown ."]],
		[["wc -l --total=only a b", "wc --total never a b"], ["wc --total=unknown a b", "wc --files0-from=list"]],
		[["head -z -n2 input", "head --zero-terminated -- input"], ["head -z -n -2 input", "head -z -n2k input"]],
		[["tail -z -n2 input", "tail --zero-terminated -- input"], ["tail -zf input", "tail --zero-terminated --follow input"]],
		[["fd -0 -i -g --max-results=3 '*.ts' .", "fdfind -s -F --max-results 2 needle ."], ["fd -0 -X echo", "fd -F -l needle", "fd --max-results=-1 ."]],
		[["date -u --date='@0' +%F", "date --reference=README.md", "date --rfc-email"], ["date --set=tomorrow", "date --date", "date --reference=README.md README.md"]],
		[["stat -f ."], ["stat -f", "stat -f --file-system ."]],
		[["file -k --separator=': ' README.md"], ["file -k --compile README.md", "file -k --preserve-date README.md", "file -k -z README.md"]],
		[["du -kb .", "du -mP .", "du --apparent-size --inodes ."], ["du --inodes --files0-from=list", "du -kL ."]],
		[["df -H --total --no-sync", "df -t ext4 --exclude-type=tmpfs"], ["df --total --sync", "df --type", "df --exclude-type=-tmpfs"]],
		[["cut -z -d : -f1-3 --output-delimiter=, input"], ["cut -f1 --output-delimiter", "cut -z --zero-terminated input"]],
		[["cmp -b -i16 a b", "cmp --ignore-initial=1:2 a b"], ["cmp -i 1: a b", "cmp -i1k a b", "cmp -b a b 2"]],
		[["comm -z --total --output-delimiter=, a b"], ["comm --total a b c", "comm -z a"]],
		[["sort -sz input", "sort -g input", "sort --month-sort input"], ["sort -z -o result input", "sort --stable --compress-program=gzip input"]],
		[["uniq -z -w12 input", "uniq --check-chars=12 input"], ["uniq --check-chars=-1 input", "uniq -z input result"]],
		[["diff -U0 a b", "diff -C 2 a b", "diff -s --strip-trailing-cr a b"], ["diff -U -1 a b", "diff -C2 a b c", "diff -s --strip-trailing-cr --unknown a b"]],
		[["grep -os needle input", "grep --files-without-match needle input"], ["grep --only-matching=yes needle input", "grep -o --only-matching needle input"]],
	];
	for (const [accepted, rejected] of cases) {
		for (const source of accepted) assert.equal(await check(source, config), undefined, source);
		for (const source of [...rejected, `${accepted[0]} > output`]) {
			assert.equal((await check(source, config))?.block, true, source);
		}
	}
	const deny = compileStoredBashRule(invocation("df", "-H", "--total"), "session", "deny");
	assert.match((await confirmShell(ctx, "df -H --total", [], [deny], config))!.reason, /denied by session deny rule/);
});

test("grep file selection accepts literal attached patterns within the option limit", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"grep -rn --include='*.ts' --include='*.js' --exclude='*.min.js' --exclude-dir=.git needle .",
		"egrep -r --exclude-dir=node_modules --exclude-dir=vendor needle .",
		`grep -r ${"--include='*.ts' ".repeat(16)}needle .`,
	]) assert.equal(await check(source, config), undefined, source);
	for (const source of [
		"grep -r --include= needle .", "grep -r --include '*.ts' needle .", "grep -r --include=*.ts needle .",
		"grep -r --exclude-from=patterns needle .", "grep -r --exclude-dir=$DIR needle .",
		"grep -r --include='*.ts' needle . > output", `grep -r ${"--include='*.ts' ".repeat(17)}needle .`,
	]) assert.equal((await check(source, config))?.block, true, source);
});

test("path and text utilities allow narrow stdout forms", async () => {
	const config = await loadConfigs(ctx);
	const cases = [
		[["realpath -e .", "realpath --zero -- dir -file"], ["realpath -e", "realpath --unknown ."]],
		[["readlink -f link", "readlink -n -- -link"], ["readlink -n", "readlink --canonicalize=bad link"]],
		[["basename -- dir/file.txt .txt"], ["basename", "basename a b c", "basename -a a b"]],
		[["dirname a/b c/d", "dirname -- -a/b"], ["dirname", "dirname --unknown a"]],
		[["tr '[:lower:]' '[:upper:]'", "tr -ds '[:digit:]' ' '"], ["tr -d", "tr a b c", "tr -x a b"]],
		[["paste -sz -d, a b", "paste --delimiters=, a b"], ["paste -d", "paste --unknown input"]],
		[["nl -ba -nrz -w3 input", "nl --number-separator=': ' input"], ["nl -b", "nl -bpfoo input", "nl -w-1 input"]],
	];
	for (const [accepted, rejected] of cases) {
		for (const source of accepted) assert.equal(await check(source, config), undefined, source);
		for (const source of [...rejected, `${accepted[0]} > output`]) {
			assert.equal((await check(source, config))?.block, true, source);
		}
	}
	assert.equal(await check("cat input | tr a b | nl", config), undefined);
});

test("command lookup forms do not approve command execution", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"command -v git od", "command -V -- man", "command -v git >/dev/null 2>&1",
		"command -pv git", "command -vp git", "command -v -p git", "command -p -v git",
		"command -pV git", "command -Vp git", "command -V -p git", "command -p -V git",
		`command -v ${"git ".repeat(20)}od`,
	]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"command git status", "command -p git status", "command -- git status", "command -p -- -v git",
		"command git -v", "command -p git -v", "command -v git > output", "command -v $TOOL",
	]) {
		assert.equal((await check(source, config))?.block, true, source);
	}
});

test("checksum and byte inspection do not approve manifests or write redirects", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"sha256sum -b -- input -name", "sha256sum --zero a b", "sha256sum --tag input",
		"cat input | sha256sum", "od -An -tx1 -N16 input", "od --skip-bytes=2 --format=c --read-bytes 8 input",
		"cksum input", "cksum -- 'input file' -name", "cat input | cksum", "cksum - < input",
	]) assert.equal(await check(source, config), undefined, source);
	for (const source of [
		"sha256sum -c manifest", "sha256sum --check manifest", "sha256sum -b input > output",
		"cksum -c manifest", "cksum --check manifest", "cksum --algorithm=sha2 input", "cksum input > output", "cksum $FILE",
		"od -N-1 input", "od -N1k input", "od -t", "od -tx3 input", "od -tx1 input > output",
	]) assert.equal((await check(source, config))?.block, true, source);
});

test("man only locates named pages and requires MANOPT to be absent", async () => {
	const config = await loadConfigs(ctx);
	const previous = process.env.MANOPT;
	try {
		delete process.env.MANOPT;
		for (const source of ["man -w git", "man -w 1 bash", "man -w -- git-log", "man -w 1 bash >/dev/null"]) {
			assert.equal(await check(source, config), undefined, source);
		}
		for (const source of [
			"man bash", "man -w", "man -w 1 bash git", "man -w ./bash.1", "man -w -P cat bash",
			"man -w -- -P", "man -w bash > output", "MANOPT=-l man -w bash",
		]) assert.equal((await check(source, config))?.block, true, source);
		process.env.MANOPT = "-l";
		assert.equal((await check("man -w bash", config))?.block, true);
	} finally {
		if (previous === undefined) delete process.env.MANOPT;
		else process.env.MANOPT = previous;
	}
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

test("jq filters accept common flags, stdin, known input files, and bounded relative globs", async () => {
	const config = await loadConfigs(ctx);
	assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === "jq.filter"));
	for (const source of [
		"jq .",
		"jq -cr '.records[] | select(.outcome == \"allowed\")' one.json 'other report'",
		"jq --sort-keys --indent 4 '.' data",
		"jq -nR --unbuffered inputs",
		"jq -ne -- '-1'",
		"jq --stream --seq -c . -",
		"jq --stream-errors . input",
		"jq --raw-output0 '.name' input",
		"jq -e . < input",
		"jq -c '.records[]' bash-history-*.json",
		"jq -- . ./reports/?.json",
		"jq . input >/dev/null",
		"cat input | jq -r '.name'",
	]) assert.equal(await check(source, config), undefined, source);

	for (const source of [
		"jq", "jq -c", "jq -f filter.jq input", "jq --from-file filter.jq input",
		"jq -nf filter.jq input", "jq -L modules . input", "jq --run-tests suite",
		"jq -n --arg name value '$name'", "jq -n --argjson name 1 '$name'",
		"jq -n --rawfile name input '$name'", "jq -n --slurpfile name input '$name'",
		"jq --unknown . input", "jq --indent", "jq --indent 8 .", "jq --indent=2 .",
		"jq . *.json", "jq . -history-*.json", "jq . /absolute/*.json", "jq \"$(pwd)\" input",
		"jq bash-history-*.json .", "jq --indent count* .", "jq . reports/**/*.json", "jq . bash-history-*.json > output",
		"jq . input > output", "jq . > \"$TARGET\"", "cat input | jq . >> output",
	]) assert.equal((await check(source, config))?.block, true, source);

	const deny = compileStoredBashRule(invocation("jq", "."), "session", "deny");
	assert.match((await confirmShell(ctx, "jq .", [], [deny], config))?.reason ?? "", /denied by/);
});

test("rg configured through the environment needs explicit --no-config or approval", async () => {
	const previous = process.env.RIPGREP_CONFIG_PATH;
	try {
		const config = await loadConfigs(ctx);
		delete process.env.RIPGREP_CONFIG_PATH;
		const variants = ["rg -n needle input", "rg --json needle input", "rg -o0 needle input", "rg --count-matches --stats needle input"];
		for (const source of variants) assert.equal(await check(source, config), undefined, source);
		process.env.RIPGREP_CONFIG_PATH = join(root, "rg-options");
		for (const source of variants) {
			assert.equal((await check(source, config))?.block, true, source);
			assert.equal(await check(source.replace(/^rg /, "rg --no-config "), config), undefined, source);
		}
		for (const source of [
			"rg --no-config --json --pre tool needle input", "rg --no-config --json -z needle input",
			"rg --no-config --json=true needle input", "rg --no-config --json needle input > output",
		]) assert.equal((await check(source, config))?.block, true, source);
	} finally {
		if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
		else process.env.RIPGREP_CONFIG_PATH = previous;
	}
});

test("fd path aliases and type filters compose with legacy line-count pipelines", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"fd -t f", "fd --type f", "fd -p pattern", "fd --full-path pattern",
		"fdfind --type f --full-path pattern /absolute",
		"fd -a '^(tsc|typescript)$' node_modules --hidden",
		"fdfind --absolute-path . | tail -25",
		"fd -t f 'pattern' /absolute -p | head -25",
		"fd --type f 'pattern' /absolute --full-path | head -25",
	]) assert.equal(await check(source, config), undefined, source);
	for (const source of [
		"fd -t", "fd -t -- pattern", "fd -p --unknown pattern", "fd -t f pattern /absolute -p > output",
		"fd -t f pattern /absolute -p | head -25 > output",
		"fd -a . --exec echo", "fd --absolute-path . > output",
	]) assert.equal((await check(source, config))?.block, true, source);
});

test("legacy head and tail counts require a strict first option and preserve safety checks", async () => {
	const config = await loadConfigs(ctx);
	for (const executable of ["head", "tail"]) {
		assert.ok(config.allowRules.some((rule) => rule.scope === "system" && rule.cliRule.id === `${executable}.legacy-lines`));
		for (const args of ["-0", "-4", "-25", "-42", "-25 README.md", "-12 README.md", "-25 < README.md", "-25 README.md | wc -l"]) {
			const source = `${executable} ${args}`;
			assert.equal(await check(source, config), undefined, source);
		}
		for (const args of [
			"-25c README.md", "-25q README.md", "-25k README.md", "-25f README.md", "-25 --follow README.md",
			"-q -25 README.md", "README.md -25", "-25 -12 README.md",
			"-25 --unknown README.md", "-25 > output", "-25 README.md >> output",
		]) {
			const source = `${executable} ${args}`;
			assert.equal((await check(source, config))?.block, true, source);
		}
	}
});

test("rg allows bounded path globs after a known search pattern", async () => {
	const previous = process.env.RIPGREP_CONFIG_PATH;
	try {
		delete process.env.RIPGREP_CONFIG_PATH;
		const config = await loadConfigs(ctx);
		for (const source of [
			"rg -n 'pattern' /absolute/*/extensions.md",
			"rg -n 'pattern' /absolute/?/extensions.md",
			"rg -n 'pattern' relative/*/extensions.md",
			"rg -n 'pattern' ./absolute/*/extensions.md",
			"rg -n 'pattern' bash-history-370*.json -m 35",
			"rg -n 'pattern' /absolute/*/extensions.md | head -25",
			"rg -n 'pattern' /absolute/*/extensions.md 2>/dev/null",
			"rg -n 'pattern' /absolute/*/extensions.md; rg -n needle README.md",
			"rg -n 'pattern' docs/{implemented,planned}/index.md && rg -n needle README.md",
		]) assert.equal(await check(source, config), undefined, source);
		for (const source of [
			"rg -n relative/*/extensions.md 'pattern'",
			"rg -n 'pattern' *.json",
			"rg -n 'pattern' -history-*.json",
			"rg -g relative/*/extensions.md 'pattern'",
			"rg -n 'pattern' /absolute/[ab]/extensions.md",
			"rg -n 'pattern' /absolute/**/extensions.md",
			"rg -n /absolute/*/extensions.md 'pattern'",
			"rg -n /absolute/*/extensions.md",
			"rg -e /absolute/*/extensions.md input",
			"rg -g /absolute/*/extensions.md 'pattern'",
			"rg -n 'pattern' /absolute/*/extensions.md > output",
			"rg -n 'pattern' /absolute/*/extensions.md | head -25 > output",
			"rg -n 'pattern' /absolute/$(pwd)/*/extensions.md",
			"rg -n 'pattern' /absolute/`pwd`/*/extensions.md",
			"rg -n 'pattern' /absolute/$UNKNOWN/*/extensions.md",
			"rg -n 'pattern' /absolute/{a,b}/*/extensions.md",
			"rg -n 'pattern' /absolute/*/extensions.md; if true; then",
			"if true; then rg -n 'pattern' /absolute/*/extensions.md; fi",
			"rg -n 'pattern' /absolute/*/extensions.md | (head -25)",
		]) assert.equal((await check(source, config))?.block, true, source);
		process.env.RIPGREP_CONFIG_PATH = join(root, "rg-options");
		assert.equal((await check("rg -n 'pattern' /absolute/*/extensions.md", config))?.block, true);
		assert.equal(await check("rg --no-config -n 'pattern' /absolute/*/extensions.md", config), undefined);
		assert.equal((await check("rg -n 'pattern' bash-history-*.json", config))?.block, true);
		assert.equal(await check("rg --no-config -n 'pattern' bash-history-*.json", config), undefined);
	} finally {
		if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
		else process.env.RIPGREP_CONFIG_PATH = previous;
	}
});

test("ls allows long ISO timestamps and relative globs that cannot expand to options", async () => {
	const config = await loadConfigs(ctx);
	const command = "ls -lt --time-style=long-iso bash-history-*.json";
	for (const source of [command, `${command} | head -n 1`,
		"ls -lt bash-history-*.json", "ls -lt --time-style long-iso ./reports/?.json", "ls {reports,docs} bash-history-*.json"]) {
		assert.equal(await check(source, config), undefined, source);
	}
	for (const source of [
		"ls *.json", "ls ?report.json", "ls --*", "ls -*.json", "ls [ab]*.json", "ls reports/**/*.json",
		"ls --time-style=+%s bash-history-*.json", "ls --time-style long-iso*", "ls --time-style=long-iso*",
		"ls --time-style=long-iso --time-style long-iso", "ls --unknown bash-history-*.json",
		`${command} > output`, `${command} | head -n 1 > output`,
		"cat bash-history-*.json",
	]) assert.equal((await check(source, config))?.block, true, source);
	const deny = compileStoredBashRule((await readSystemPolicy()).find(({ id }) => id === "ls.list")!, "session", "deny");
	assert.match((await confirmShell(ctx, command, [], [deny], config))!.reason, /denied by session deny rule/);
});

test("absolute globs remain nonmatching outside opted-in rg rules", async () => {
	const config = await loadConfigs(ctx);
	for (const source of [
		"fd pattern /absolute/*/extensions.md", "ls /absolute/*/extensions.md",
		"cat /absolute/*/extensions.md", "head -25 /absolute/*/extensions.md",
		"grep pattern /absolute/*/extensions.md", "git grep pattern /absolute/*/extensions.md",
	]) assert.equal((await check(source, config))?.block, true, source);
});

test("CLI operand glob opt-in survives compilation without satisfying operand counts", async () => {
	const entry = {
		id: "fixture.globs",
		bashCommand: {
			executable: ["fixture-globs"], redirects: "read-or-discard",
			arguments: {
				options: [{ names: ["-e"], takes: "token" }],
				operands: { type: "known-value", min: 2, absolutePathGlobs: true },
				terminator: "--", unknownOptions: "no-match",
			},
		},
	};
	const rule = compileStoredBashRule(entry, "session", "allow");
	assert.deepEqual(rule.cliRule, entry);
	const config = await loadConfigs(ctx);
	assert.equal(await check("fixture-globs pattern input /absolute/*/extensions.md", config, [rule]), undefined);
	for (const source of [
		"fixture-globs pattern /absolute/*/extensions.md",
		"fixture-globs /absolute/*/extensions.md pattern input",
		"fixture-globs pattern input relative/*/extensions.md",
		"fixture-globs -e /absolute/*/extensions.md pattern input",
	]) assert.equal((await check(source, config, [rule]))?.block, true, source);
	for (const override of [{ absolutePathGlobs: false }, { absolutePathGlobs: "true" }, { absolutePathGlobs: 1 },
		{ absolutePathGlobs: null }, { max: 2 }, { valuePattern: "input" }]) {
		assert.throws(() => compileStoredBashRule({ ...entry, bashCommand: { ...entry.bashCommand, arguments: {
			...entry.bashCommand.arguments, operands: { ...entry.bashCommand.arguments.operands, ...override },
		} } }, "session", "allow"), /Invalid Bash CLI rule/);
	}
});

test("CLI leading option pattern survives compilation and matches only the first token", async () => {
	const entry = {
		id: "fixture.legacy-lines",
		bashCommand: {
			executable: ["fixture-head"], redirects: "read-or-discard",
			arguments: {
				leadingOptionPattern: "-[0-9]+", options: [],
				operands: { type: "known-value", min: 0 }, terminator: "--", unknownOptions: "no-match",
			},
		},
	};
	const rule = compileStoredBashRule(entry, "session", "allow");
	assert.deepEqual(rule.cliRule, entry);
	const config = await loadConfigs(ctx);
	for (const source of ["fixture-head -25", "fixture-head -25 input"]) {
		assert.equal(await check(source, config, [rule]), undefined, source);
	}
	for (const source of [
		"fixture-head", "fixture-head input -25", "fixture-head -q -25", "fixture-head -25c",
		"fixture-head -25 -12", "fixture-head -25 --unknown", "fixture-head -25 > output",
	]) assert.equal((await check(source, config, [rule]))?.block, true, source);
	for (const value of [true, 25, null, "["]) {
		assert.throws(() => compileStoredBashRule({ ...entry, bashCommand: { ...entry.bashCommand, arguments: {
			...entry.bashCommand.arguments, leadingOptionPattern: value,
		} } }, "session", "allow"), /Invalid Bash CLI rule/);
	}
});

test("global prototype disables carry over to System overrides", async () => {
	await writeFile(globalPath, JSON.stringify({ bash: { defaults: { disabled: ["fd.search"] } } }));
	invalidateConfigCache();
	assert.equal((await check(fd, await loadConfigs(ctx)))?.block, true);
	await setSystemPolicyEnabled(ctx, "disable", "pwd.print");
	const saved = JSON.parse(await readFile(globalPath, "utf8"));
	assert.equal(saved.bash.defaults, undefined);
	assert.deepEqual(saved.bash.system.disabled, ["fd.search", "pwd.print"]);
});

test("invalid global overrides disable shipped rules without discarding valid denies", async () => {
	await writeFile(globalPath, JSON.stringify({ bash: { system: { enabled: "false" }, deny: [invocation("pwd")] } }));
	invalidateConfigCache();
	const config = await loadConfigs(ctx);
	assert.match(config.errors.join("\n"), /enabled must be a boolean/);
	assert.equal((await check(fd, config))?.block, true);
	assert.match((await check("pwd", config))!.reason, /denied by global deny rule/);
});

test("CLI rules reject unsupported schema and allow matching a different executable without new code", async () => {
	const entry = (await readSystemPolicy()).find(({ id }) => id === "fd.search")!;
	for (const change of [
		{ id: "bad id" }, { extra: true },
		{ bashCommand: { ...entry.bashCommand, redirects: "any" } },
		{ bashCommand: { ...entry.bashCommand, arguments: { ...entry.bashCommand.arguments, options: [{ names: ["-x", "-x"], takes: "none" }] } } },
	]) assert.throws(() => compileStoredBashRule({ ...entry, ...change }, "session", "allow"), /Invalid Bash CLI rule/);
	assert.throws(() => compileStoredBashRule({ ...entry, source: ".*" }, "session", "allow"), /Full-command regex rules are unsupported/);
	const deny = compileStoredBashRule(entry, "global", "deny");
	assert.equal(deny.list, "deny");
	assert.deepEqual(deny.cliRule, entry);
	const rule = compileStoredBashRule({ ...entry, id: "fixture.search", bashCommand: { ...entry.bashCommand, executable: ["fixture-search"] } }, "session", "allow");
	const config = await loadConfigs(ctx);
	assert.equal(await check("fixture-search -d 2 .", config, [rule]), undefined);
	assert.equal((await check("fixture-search -d 2 . > output", config, [rule]))?.block, true);
});
