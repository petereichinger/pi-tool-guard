import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocationFromCommand } from "./fixtures/bash-rules.ts";

const root = await mkdtemp(join(tmpdir(), "guard-git-inspection-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.HOME = root;
process.env.XDG_CONFIG_HOME = join(root, ".config");
const { confirmShell } = await import("../extensions/tool-guard/bash-confirm.ts");
const { loadConfigs } = await import("../extensions/tool-guard/config-store.ts");
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");

test.after(() => rm(root, { recursive: true, force: true }));

async function fixture(name: string) {
	const cwd = join(root, name);
	const gitDir = join(cwd, ".git");
	await mkdir(join(gitDir, "objects"), { recursive: true });
	await mkdir(join(gitDir, "refs"));
	await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	const ctx = { cwd, hasUI: false, isProjectTrusted: () => true };
	const config = await loadConfigs(ctx);
	return { ctx, config, gitDir, run: (source: string) => confirmShell(ctx, source, [], [], config) };
}

const inspections = [
	["git show --stat --oneline HEAD", "git.show"],
	["git branch --show-current", "git.branch-list"],
	["git log --decorate", "git.log"],
	["git status --ignored --no-renames", "git.status"],
	["git status --porcelain=v2 -z", "git.status"],
	["git diff --unified=0", "git.diff"],
	["git log --graph --oneline -4", "git.log"],
	["git show --name-status HEAD", "git.show"],
	["git show -s --format=%s v0.29.0", "git.show"],
	["git tag --sort=-version:refname", "git.tag-list"],
	["git ls-tree -l --full-name HEAD", "git.ls-tree"],
	["git blame -L 10,20 README.md", "git.blame"],
	["git worktree list --porcelain -z", "git.worktree-list"],
	["git check-ignore -v README.md", "git.check-ignore"],
] as const;

test("named Git inspections match existing bounded System rules", async () => {
	const { ctx, config, run } = await fixture("supported");
	for (const [source, id] of inspections) {
		const rule = config.allowRules.find((entry) => entry.scope === "system" && entry.cliRule?.id === id);
		assert.ok(rule, id);
		assert.equal(rule.cliRule.bashCommand.gitExternalHelpers, "absent-or-trusted", id);
		assert.equal(await run(source), undefined, source);
		assert.equal(await run(`${source} 2>/dev/null`), undefined, source);
		assert.equal(await run(`${source} | wc -l`), undefined, source);
		assert.equal(await run(`${source} 2>&1 | wc -l`), undefined, source);
		const deny = compileStoredBashRule(await invocationFromCommand(source), "session", "deny");
		assert.match((await confirmShell(ctx, source, [], [deny], config))?.reason ?? "", /denied by/);
		const disabled = { ...config, allowRules: config.allowRules.filter((entry) => entry !== rule) };
		assert.equal((await confirmShell(ctx, source, [], [], disabled))?.block, true, id);
	}
	for (const source of [
		"git diff --unified=0 -- README.md", "git show --oneline --stat HEAD", "git log --decorate --oneline -4 HEAD",
		"git log --reverse --name-only -4", "git log --no-patch HEAD", "git show --patch HEAD",
		"git show --numstat HEAD", "git ls-tree -d HEAD dir",
		"git worktree list", "git worktree list --verbose", "git -C . worktree list -v",
		"git check-ignore --quiet -- -file", "git check-ignore -vn --no-index -- one \"two words\"",
		"git check-ignore --stdin < paths", "git check-ignore -z --stdin < paths",
		"git show HEAD:README.md", "git show -1 --shortstat --summary --no-renames HEAD",
		"git show -s --pretty=fuller --decorate=full --no-color HEAD",
		"git show -s --format=%B HEAD", "git show -s --format='%h %s' HEAD", "git show --format= --name-only HEAD",
		"git show -s --pretty='format:subject %s' --no-notes --no-show-signature HEAD",
	]) assert.equal(await run(source), undefined, source);
});

test("git blame accepts literal ranges and read-only inspection options", async () => {
	const { run } = await fixture("blame");
	for (const source of [
		"git blame README.md", "git blame HEAD -- 'file with spaces'", "git blame -L10,20 -- -file",
		"git blame -L 10 README.md", "git blame -L ,20 README.md", "git blame -L 10, README.md",
		"git blame -L 10,+3 -L20,-2 README.md", "git blame -L '/^start/,/^end$/' -L '^:section' -- README.md",
		`git blame ${Array.from({ length: 24 }, (_, i) => `-L${i + 1},${i + 1}`).join(" ")} -- README.md`,
		"git blame -wfn --line-porcelain -- README.md", "git blame --reverse HEAD~1..HEAD -- README.md",
		"git blame -M20 -C -C30 -C --abbrev=12 --diff-algorithm=histogram README.md",
		"git blame --first-parent --no-textconv --ignore-rev=HEAD~2 --ignore-rev HEAD~3 -- README.md",
		"git blame --ignore-revs-file '' --ignore-revs-file .git-blame-ignore-revs README.md",
		"git blame --contents=working-copy -- README.md", "git blame -S revisions -- README.md",
	]) assert.equal(await run(source), undefined, source);
	for (const source of [
		"git blame -L", "git blame -L10,20", "git blame -L '' -- README.md", "git blame -L -- README.md",
		"git blame -L $RANGE -- README.md", "git blame -Cbad README.md", "git blame --contents -- README.md",
		"git blame --output=output README.md", "git blame --textconv README.md", "git blame --ext-diff README.md",
		"git -C missing blame -L 10,20 -- README.md",
	]) assert.equal((await run(source))?.block, true, source);
});

test("diff patch flags retain target checks and allow configured helpers in the trusted worktree", async () => {
	const { ctx, config, gitDir, run } = await fixture("diff-flags");
	const source = "git diff --patch -w --exit-code -- README.md";
	assert.equal(await run(source), undefined);
	const deny = compileStoredBashRule(await invocationFromCommand(source), "session", "deny");
	assert.match((await confirmShell(ctx, source, [], [deny], config))?.reason ?? "", /denied by/);
	for (const disallowed of [
		source + " > output", "git diff --patch --output=output", "git diff --patch --ext-diff",
		"git diff --patch --textconv", "git diff --patch --no-index a b", "git -C missing diff --patch",
	]) assert.equal((await run(disallowed))?.block, true, disallowed);
	await writeFile(join(gitDir, "config"), "[diff \"custom\"]\n\tcommand = helper\n");
	assert.equal(await run(source), undefined);
	assert.match((await confirmShell(ctx, source, [], [deny], config))?.reason ?? "", /denied by/);
});

test("Git inspection additions do not approve writes, execution options, or follow-up forms", async () => {
	const { run } = await fixture("unsupported");
	for (const [source] of inspections) {
		for (const suffix of [" > output", " | wc -l > output", " --unknown"]) {
			assert.equal((await run(source + suffix))?.block, true, source + suffix);
		}
	}
	for (const source of [
		"git show --stat --oneline HEAD --output=output",
		"git show --stat --oneline HEAD --ext-diff",
		"git show --stat --oneline HEAD --textconv",
		"git show --oneline --oneline HEAD",
		"git branch --show-current new-branch",
		"git branch --show-current --delete main",
		"git branch --show-current --move main other",
		"git branch --show-current --show-current",
		"git log --decorate --output=output",
		"git log --decorate --show-signature",
		"git log --decorate --ext-diff",
		"git log --decorate --decorate",
		"git log --decorate=full",
		"git --no-pager log --decorate",
		"git -c core.pager=helper log --decorate",
		"GIT_PAGER=helper git log --decorate",
		"git log --format='%h %s'",
		"git status --ignored=unknown", "git status --ignored README.md",
		"git status --porcelain=v3", "git status --porcelain v2", "git status --porcelain --porcelain=v2",
		"git status --porcelain=v2 README.md", "git -C missing status --porcelain=v2",
		"git diff --unified=1", "git diff --unified 0", "git diff --unified=0 --unified=0",
		"git diff --unified=0 --output=output", "git diff --unified=0 --ext-diff", "git -C missing diff --unified=0",
		"git log --graph --show-signature", "git show --patch --textconv",
		"git ls-tree -dl HEAD", "git ls-tree --full-name --format='%(objectname)' HEAD",
		"git for-each-ref", "git check-ignore --verbose $PATHNAME", "git check-ignore --index-file=list README.md",
		"git worktree", "git worktree add new-worktree", "git worktree list extra", "git worktree list -- add",
		"git worktree move source target", "git worktree prune", "git worktree remove target",
		"git worktree lock target", "git worktree unlock target", "git worktree repair",
		"git tag --sort=-version:refname new-tag", "git tag --sort=refname", "git tag --sort=-version:refname --delete v0.29.0",
		"git show -s --format %s HEAD", "git show --show-signature HEAD", "git show --pretty=local-alias HEAD",
		"git show --format=%G? HEAD", "git show --pretty='format:signature %+G?' HEAD", "git show --format='% G?' HEAD",
		"git show --format=%s --output=output HEAD",
	]) assert.equal((await run(source))?.block, true, source);
});

test("Git inspections allow configured helpers only while the current worktree is trusted", async () => {
	const { ctx, config: loaded, gitDir, run } = await fixture("helpers");
	for (const config of [
		"[core]\n\tpager = helper\n",
		"[core]\n\tfsmonitor = helper\n",
		"[diff \"custom\"]\n\tcommand = helper\n",
		"[diff \"custom\"]\n\ttextconv = helper\n",
		"[log]\n\tshowSignature = true\n",
		"[remote \"origin\"]\n\tpromisor = true\n",
	]) {
		await writeFile(join(gitDir, "config"), config);
		for (const [source] of inspections) {
			assert.equal(await run(source), undefined, `${source}: ${config}`);
			for (const untrusted of [{ ...ctx, isProjectTrusted: () => false }, { cwd: ctx.cwd, hasUI: false }]) {
				assert.equal((await confirmShell(untrusted, source, [], [], loaded))?.block, true, `${source}: ${config}`);
			}
		}
	}
	await rm(join(gitDir, "config"));
	for (const [source] of inspections) assert.equal(await run(source), undefined, source);
});
