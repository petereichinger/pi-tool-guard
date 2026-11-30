import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocation, invocationFromCommand } from "./fixtures/bash-rules.ts";
import type { BashRule, GitTarget, LoadedConfigState } from "../extensions/tool-guard/types.ts";
import { SESSION_SYSTEM_SETS_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "guard-system-sets-")));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.HOME = root;
process.env.XDG_CONFIG_HOME = join(root, "config");
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
const { confirmShell } = await import("../extensions/tool-guard/bash-confirm.ts");
const { default: toolGuard } = await import("../extensions/tool-guard/main.ts");
const configStore = await import("../extensions/tool-guard/config-store.ts");
const { invalidateConfigCache, loadConfigs, setSystemPolicyEnabled } = configStore;
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");
const globalPath = join(process.env.PI_CODING_AGENT_DIR, "extensions", "tool-guard.json");
const defaultUrl = new URL("../extensions/tool-guard/system/default.system.json", import.meta.url);
const workflowUrl = new URL("../extensions/tool-guard/system/git-workflow.system.json", import.meta.url);
const mutations = ["git add README.md", "git add -A", "git commit -m 'fixture commit'", "git commit -m first --message=second", "git commit --amend --no-edit"];

test.after(() => rm(root, { recursive: true, force: true }));

async function fixture(t: any) {
	await rm(globalPath, { force: true });
	invalidateConfigCache();
	const directory = await mkdtemp(join(root, "case-"));
	async function repository(name: string): Promise<GitTarget> {
		const workTree = join(directory, name);
		const gitDir = join(workTree, ".git");
		await mkdir(join(gitDir, "objects"), { recursive: true });
		await mkdir(join(gitDir, "refs"));
		await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		await writeFile(join(gitDir, "config"), "[core]\n\tbare = false\n");
		await writeFile(join(workTree, "README.md"), "fixture\n");
		return { gitDir, workTree };
	}
	const target = await repository("repo");
	const other = await repository("other");
	let trusted = true;
	const ctx = { cwd: target.workTree!, hasUI: false, isProjectTrusted: () => trusted };
	const allow: BashRule[] = [];
	const deny: BashRule[] = [];
	const deniedTargets: GitTarget[] = [];
	async function saveGlobal(value: unknown) {
		await mkdir(join(process.env.PI_CODING_AGENT_DIR!, "extensions"), { recursive: true });
		await writeFile(globalPath, JSON.stringify(value));
		invalidateConfigCache();
	}
	async function run(command: string, config?: LoadedConfigState, paused?: ReadonlySet<string>) {
		return confirmShell(ctx, command, allow, deny, config ?? await loadConfigs(ctx),
			undefined, undefined, undefined, undefined, deniedTargets, undefined, paused);
	}
	t.after(async () => {
		await rm(globalPath, { force: true });
		invalidateConfigCache();
		await rm(directory, { recursive: true, force: true });
	});
	return { ctx, target, other, directory, allow, deny, deniedTargets, run, saveGlobal,
		setTrusted: (value: boolean) => { trusted = value; } };
}

async function bundledRules(url: URL): Promise<{ id: string }[]> {
	const policy = JSON.parse(await readFile(url, "utf8"));
	assert.equal(policy.version, 1);
	assert.ok(Array.isArray(policy.rules));
	return policy.rules;
}

async function assertBlocked(result: Awaited<ReturnType<typeof confirmShell>>, command: string) {
	assert.equal(result?.block, true, command);
	assert.match(result?.reason ?? "", /no UI/, command);
}

test("default System set preserves stable shipped rule IDs", async () => {
	const defaultIds = [
		"bash.version", "pwd.print", "true.exit", "false.exit", "ls.list", "wc.count", "cat.read", "head.read", "head.legacy-lines",
		"tail.read", "tail.legacy-lines", "fd.search", "colon.noop", "echo.print", "printf.print", "test.empty", "test.n", "test.z",
		"bracket.empty", "bracket.n", "bracket.z", "command.short-lookup", "command.verbose-lookup",
		"command.default-path-short-lookup", "command.default-path-verbose-lookup", "cd.inside", "whoami.print",
		"set.options", "set.pipefail", "id.print", "uname.print", "which.lookup", "whereis.lookup", "type.lookup", "date.print", "ps.print", "ps.aux", "stat.inspect",
		"file.inspect", "du.measure", "df.measure", "cut.select", "cmp.compare", "comm.compare", "sort.print", "uniq.print", "diff.compare",
		"less.help", "less.version", "more.help", "more.version", "grep.search", "jq.filter", "rg.search", "rg.search-no-config", "ag.search",
		"realpath.resolve", "readlink.inspect", "basename.print", "dirname.print", "tr.translate", "paste.merge", "nl.number",
		"sha256sum.compute", "cksum.compute", "od.dump", "man.locate", "help.print", "dirs.print", "umask.print",
		"find.paths", "find.print", "sed.select-lines", "awk.print", "git.status", "git.diff", "git.log", "git.show", "git.rev-parse",
		"git.rev-list", "git.ls-files", "git.ls-tree", "git.grep", "git.worktree-list", "git.check-ignore", "git.blame", "git.branch-list", "git.tag-list", "git.remote-list", "shell.assign-local",
	];
	assert.deepEqual((await bundledRules(defaultUrl)).map(({ id }) => id).sort(), defaultIds.sort());
	const workflow = await bundledRules(workflowUrl);
	assert.ok(workflow.length > 0);
	const ids = [...defaultIds, ...workflow.map(({ id }) => id)];
	assert.equal(new Set(ids).size, ids.length, "Bundled rule IDs must remain unique across sets");
});

test("trusted current repository automatically allows add, commit, and amend but not push", async (t) => {
	const f = await fixture(t);
	const config = await loadConfigs(f.ctx);
	assert.deepEqual(config.errors, []);
	assert.deepEqual(config.global.allowRules, []);
	for (const command of [...mutations, mutations.join(" && "), "git status && git add README.md && git commit -m fixture"]) {
		assert.equal(await f.run(command, config), undefined, command);
	}
	for (const command of ["git push", "git push origin main", "git push --force", "git add README.md > output", "git commit -m fixture > output", `git commit${" -m fixture".repeat(9)}`]) {
		await assertBlocked(await f.run(command, config), command);
	}
});

test("routine diff, ls-files and quoted ripgrep searches are allowed", async (t) => {
	const f = await fixture(t);
	const config = await loadConfigs(f.ctx);
	for (const command of ["git diff -- README.md 'path with spaces'", "git ls-files -c -o", "git ls-files -co --exclude-standard",
		"git ls-files --cached --full-name", "rg 'literal with spaces .* $ {}'", "rg -- '-dash-led pattern'"]) {
		assert.equal(await f.run(command, config), undefined, command);
	}
	for (const command of ["git diff --ext-diff -- README.md", "git ls-files --unknown --cached", "rg --pre fixture 'pattern'", "rg 'pattern' > output"]) {
		await assertBlocked(await f.run(command, config), command);
	}
});

test("configured Git helpers do not block supported forms in the current trusted worktree", async (t) => {
	const f = await fixture(t);
	await writeFile(join(root, ".gitconfig"), "[core]\n\tpager = custom-pager\n\thooksPath = custom-hooks\n[diff]\n\tcolorMoved = default\n" +
		'[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
	t.after(() => rm(join(root, ".gitconfig"), { force: true }));
	const config = await loadConfigs(f.ctx);
	for (const command of [...mutations, "git status", "git diff -- README.md other.md", "git ls-files -c -o"]) {
		assert.equal(await f.run(command, config), undefined, command);
	}
	for (const operation of ["diff -- README.md other.md", "ls-files -c -o", "add README.md"]) {
		const command = `git -C '${f.other.workTree}' ${operation}`;
		await assertBlocked(await f.run(command, config), command);
	}
	for (const setting of ['[core]\n\tfsmonitor = custom-monitor\n', '[filter "lfs"]\n\tprocess = custom-process\n', '[diff]\n\texternal = custom-diff\n']) {
		await writeFile(join(f.target.gitDir, "config"), `[core]\n\tbare = false\n${setting}`);
		for (const command of ["git status", "git diff -- README.md other.md", "git ls-files -c -o", ...mutations]) {
			assert.equal(await f.run(command, config), undefined, `${command}: ${setting}`);
		}
	}
});

test("configured helpers require an exact current resolved worktree and live project trust", async (t) => {
	const f = await fixture(t);
	const helper = "[core]\n\tbare = false\n\tfsmonitor = custom-monitor\n";
	await writeFile(join(f.target.gitDir, "config"), helper);
	await writeFile(join(f.other.gitDir, "config"), helper);
	const linked = join(f.directory, "linked");
	const metadata = join(f.target.gitDir, "worktrees", "linked");
	await mkdir(linked);
	await mkdir(metadata, { recursive: true });
	await writeFile(join(metadata, "HEAD"), "ref: refs/heads/linked\n");
	await writeFile(join(metadata, "commondir"), "../..\n");
	await writeFile(join(linked, ".git"), `gitdir: ${metadata}\n`);
	const alias = join(f.directory, "repo-alias");
	await symlink(f.target.workTree!, alias, process.platform === "win32" ? "junction" : "dir");
	const config = await loadConfigs(f.ctx);
	for (const operation of ["status", "diff --stat", "ls-files", "add README.md", "commit -m fixture"]) {
		for (const prefix of ["git", `git -C '${alias}'`, `git --git-dir='${f.target.gitDir}' --work-tree='${f.target.workTree}'`]) {
			assert.equal(await f.run(`${prefix} ${operation}`, config), undefined, `${prefix} ${operation}`);
		}
		for (const workTree of [f.other.workTree!, linked]) {
			const command = `git -C '${workTree}' ${operation}`;
			await assertBlocked(await f.run(command, config), command);
		}
		for (const command of [
			`git --git-dir='${f.target.gitDir}' --work-tree='${f.other.workTree}' ${operation}`,
			`git --git-dir='${f.other.gitDir}' --work-tree='${f.target.workTree}' ${operation}`,
		]) await assertBlocked(await f.run(command, config), command);
	}
	f.setTrusted(false);
	for (const command of ["git status", "git diff --stat", ...mutations]) {
		await assertBlocked(await f.run(command, config), command);
	}
	f.setTrusted(true);
	assert.equal(await f.run("git status", config), undefined);
	f.ctx.cwd = linked;
	const linkedConfig = await loadConfigs(f.ctx);
	assert.equal(await f.run("git status", linkedConfig), undefined);
	await assertBlocked(await f.run(`git -C '${f.target.workTree}' status`, linkedConfig), "other worktree with shared config");
});

test("pausing git-workflow retains read-only decisions and explicit user allows", async (t) => {
	const f = await fixture(t);
	const config = await loadConfigs(f.ctx);
	const paused = new Set(["git-workflow"]);
	for (const command of mutations) await assertBlocked(await f.run(command, config, paused), command);
	for (const command of ["pwd", "git status", "git diff -- README.md other.md"]) assert.equal(await f.run(command, config, paused), undefined, command);
	f.allow.push(compileStoredBashRule(invocation("git", "add", "README.md"), "session", "allow"));
	assert.equal(await f.run(mutations[0], config, paused), undefined);
	paused.clear();
	assert.equal(await f.run("git add -A", config, paused), undefined);
});

test("a browser pause is persisted and applied to ordinary and delegated Bash after reopening", async (t) => {
	const f = await fixture(t);
	const entries: { type: "custom"; customType: string; data: unknown }[] = [];
	let choice = "Pause for this session";
	let nextScreen = true;
	const ctx = {
		...f.ctx,
		sessionManager: { getEntries: () => entries },
		ui: {
			notify() {},
			select: async () => choice,
			custom: (factory: Function) => new Promise((resolve) => {
				const view = factory({ requestRender() {} }, {}, { matches: (data: string, bind: string) => data === bind }, resolve);
				if (nextScreen) {
					nextScreen = false;
					view.handleInput("\x1b[D");
					view.handleInput("tui.select.down");
					view.handleInput("tui.select.confirm");
					view.handleInput("tui.select.confirm");
				} else view.handleInput("tui.select.cancel");
			}),
		},
	};
	async function open() {
		const hooks = new Map<string, Function>();
		const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
		const events = new EventEmitter();
		toolGuard({ events, on: (name: string, hook: Function) => hooks.set(name, hook),
			registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
			appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		} as unknown as ExtensionAPI);
		await hooks.get("session_start")?.({}, ctx);
		return {
			async manage() {
				ctx.hasUI = true;
				nextScreen = true;
				await commands.get("guard")!.handler("", ctx as unknown as ExtensionCommandContext);
				ctx.hasUI = false;
			},
			call: (command: string) => hooks.get("tool_call")!({ toolName: "bash", input: { command } }, ctx),
			delegate: (command: string) => new Promise<string | null>((respond) => {
				events.emit("tool-guard:authorize-shell:v1", { ctx, command, shell: "bash", respond });
			}),
		};
	}
	const first = await open();
	assert.equal(await first.call("git add -A"), undefined);
	await first.manage();
	assert.deepEqual(entries.at(-1), { type: "custom", customType: SESSION_SYSTEM_SETS_ENTRY_TYPE, data: ["git-workflow"] });
	await assertBlocked(await first.call("git add -A"), "git add -A");
	const reopened = await open();
	await assertBlocked(await reopened.call("git add -A"), "git add -A");
	assert.match((await reopened.delegate("git add -A"))!, /no UI/);
	assert.equal(await reopened.call("git status"), undefined);
	choice = "Resume for this session";
	await reopened.manage();
	assert.deepEqual(entries.at(-1)?.data, []);
	assert.equal(await reopened.delegate("git add -A"), null);
});

test("untrusted and missing-trust contexts retain default readers but cannot use workflow approvals", async (t) => {
	const f = await fixture(t);
	f.setTrusted(false);
	for (const ctx of [f.ctx, { cwd: f.ctx.cwd, hasUI: false }]) {
		const config = await loadConfigs(ctx);
		assert.deepEqual(config.errors, []);
		for (const command of ["pwd", "git status"]) assert.equal(await confirmShell(ctx, command, [], [], config), undefined, command);
		for (const command of mutations) await assertBlocked(await confirmShell(ctx, command, [], [], config), command);
	}
});

test("workflow runtime checks reject another Git repository, including one nested in trusted cwd", async (t) => {
	const f = await fixture(t);
	const nested = join(f.target.workTree!, "nested-repo");
	await mkdir(nested);
	await mkdir(join(nested, ".git", "objects"), { recursive: true });
	await mkdir(join(nested, ".git", "refs"));
	await writeFile(join(nested, ".git", "HEAD"), "ref: refs/heads/main\n");
	await writeFile(join(nested, ".git", "config"), "[core]\n\tbare = false\n");
	const config = await loadConfigs(f.ctx);
	assert.equal(await f.run(`git -C '${f.target.workTree}' add README.md`, config), undefined);
	for (const workTree of [f.other.workTree!, nested]) {
		assert.equal(await f.run(`git -C '${workTree}' status`, config), undefined);
		for (const operation of ["add README.md", "commit -m fixture", "commit --amend --no-edit"]) {
			const command = `git -C '${workTree}' ${operation}`;
			await assertBlocked(await f.run(command, config), command);
		}
	}
	for (const command of [`git --git-dir='${f.other.gitDir}' --work-tree='${f.other.workTree}' add README.md`,
		"cd nested-repo && git add README.md", `git add README.md && git -C '${f.other.workTree}' commit -m fixture`]) {
		await assertBlocked(await f.run(command, config), command);
	}
});

test("workflow eligibility follows live project trust even with previously loaded config", async (t) => {
	const f = await fixture(t);
	const config = await loadConfigs(f.ctx);
	assert.equal(await f.run(mutations[0], config), undefined);
	f.setTrusted(false);
	for (const command of mutations) await assertBlocked(await f.run(command, config), command);
	f.setTrusted(true);
	assert.equal(await f.run(mutations[0], config), undefined);
});

test("global disabledSets disables only git-workflow without changing default approvals", async (t) => {
	const f = await fixture(t);
	await f.saveGlobal({ bash: { system: { disabledSets: ["git-workflow"] } } });
	const config = await loadConfigs(f.ctx);
	assert.deepEqual(config.errors, []);
	for (const command of mutations) await assertBlocked(await f.run(command, config), command);
	for (const command of ["pwd", "fd .", "git status"]) assert.equal(await f.run(command, config), undefined, command);
	assert.deepEqual(config.global.allowRules, []);
});

test("System enabled false disables both sets while explicit user allows still work", async (t) => {
	const f = await fixture(t);
	await f.saveGlobal({ bash: { system: { enabled: false } } });
	const config = await loadConfigs(f.ctx);
	assert.deepEqual(config.errors, []);
	assert.deepEqual(config.allowRules, []);
	for (const command of ["pwd", "git status", ...mutations]) await assertBlocked(await f.run(command, config), command);
	f.allow.push(compileStoredBashRule(invocation("git", "add", "README.md"), "session", "allow"));
	assert.equal(await f.run("git add README.md", config), undefined);
});

test("per-rule disables continue to apply to default and workflow sets", async (t) => {
	const f = await fixture(t);
	const workflowIds = (await bundledRules(workflowUrl)).map(({ id }) => id);
	await f.saveGlobal({ bash: { system: { disabled: ["pwd.print", ...workflowIds] } } });
	let config = await loadConfigs(f.ctx);
	assert.deepEqual(config.errors, []);
	for (const command of ["pwd", ...mutations]) await assertBlocked(await f.run(command, config), command);
	assert.equal(await f.run("git status", config), undefined);
	for (const id of workflowIds) await setSystemPolicyEnabled(f.ctx, "restore", id);
	config = await loadConfigs(f.ctx);
	for (const command of mutations) assert.equal(await f.run(command, config), undefined, command);
	await assertBlocked(await f.run("pwd", config), "pwd");
});

test("set disable and restore persist globally and preserve existing per-rule disables", async (t) => {
	const f = await fixture(t);
	await f.saveGlobal({ bash: { system: { disabled: ["pwd.print"] }, deny: [invocation("git", "push")] }, write: { allowDirectories: [] } });
	assert.equal(typeof configStore.setSystemPolicySetEnabled, "function");
	await configStore.setSystemPolicySetEnabled(f.ctx, "disable", "git-workflow");
	await configStore.setSystemPolicySetEnabled(f.ctx, "disable", "git-workflow");
	let saved = JSON.parse(await readFile(globalPath, "utf8"));
	assert.deepEqual(saved.bash.system.disabledSets, ["git-workflow"]);
	assert.deepEqual(saved.bash.system.disabled, ["pwd.print"]);
	assert.deepEqual(saved.bash.deny, [invocation("git", "push")]);
	for (const command of mutations) await assertBlocked(await f.run(command), command);
	await configStore.setSystemPolicySetEnabled(f.ctx, "restore", "git-workflow");
	saved = JSON.parse(await readFile(globalPath, "utf8"));
	assert.ok(!saved.bash.system.disabledSets?.includes("git-workflow"));
	assert.deepEqual(saved.bash.system.disabled, ["pwd.print"]);
	for (const command of mutations) assert.equal(await f.run(command), undefined, command);
	await assertBlocked(await f.run("pwd"), "pwd");
});

test("session and global command denies override automatic workflow approvals with configured helpers", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = custom-monitor\n");
	const raw = `git -C '${f.target.workTree}' add README.md`;
	for (const entry of [invocation("git", "add", "README.md"), await invocationFromCommand(raw)]) {
		for (const scope of ["session", "global"] as const) {
			f.deny.splice(0);
			await f.saveGlobal(scope === "global" ? { bash: { deny: [entry] } } : {});
			if (scope === "session") f.deny.push(compileStoredBashRule(entry, scope, "deny"));
			for (const command of [raw, `git status && ${raw}`, `unknown-command; ${raw}`]) {
				const result = await f.run(command);
				assert.equal(result?.block, true, command);
				assert.match(result?.reason ?? "", new RegExp(`denied by ${scope} deny rule`));
			}
		}
	}
});

test("session and persistent Git target denies override approvals with configured helpers", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = custom-monitor\n");
	for (const scope of ["session", "global"] as const) {
		f.deniedTargets.splice(0);
		await f.saveGlobal(scope === "global" ? { git: { denyTargets: [f.target] } } : {});
		if (scope === "session") f.deniedTargets.push(f.target);
		for (const command of [...mutations, "git status", "git diff --stat", "git status && git add README.md && git commit -m fixture"]) {
			const result = await f.run(command);
			assert.equal(result?.block, true, command);
			assert.match(result?.reason ?? "", /Git target denied/);
		}
	}
});
