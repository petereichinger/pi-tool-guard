import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { captureBashDecision } from "../extensions/tool-guard/bash-decision-history.ts";
import { buildBashHistoryExport } from "../extensions/tool-guard/bash-history-export.ts";
import { loadSystemPolicy } from "../extensions/tool-guard/system-policy.ts";
import { compileStoredBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { invocation, invocationFromCommand } from "./fixtures/bash-rules.ts";
import type { BashRule, GitTarget, LoadedConfigState } from "../extensions/tool-guard/types.ts";

async function rule(command: string, list: "allow" | "deny" = "allow"): Promise<BashRule> {
	return compileStoredBashRule(await invocationFromCommand(command), "session", list);
}

async function fixture(t: any) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guard-git-confirm-")));
	const previous = { ...process.env };
	for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
	delete process.env.REPO;
	process.env.HOME = root;
	process.env.XDG_CONFIG_HOME = join(root, "config");
	t.after(async () => {
		for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
		Object.assign(process.env, previous);
		await rm(root, { recursive: true, force: true });
	});
	async function repository(name: string): Promise<GitTarget> {
		const workTree = join(root, name);
		const gitDir = join(workTree, ".git");
		await mkdir(join(gitDir, "objects"), { recursive: true });
		await mkdir(join(gitDir, "refs"));
		await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
		await writeFile(join(gitDir, "config"), "[core]\n\tbare = false\n");
		return { gitDir, workTree };
	}
	const target = await repository("repo");
	const prompts: { title: string; choices: string[] }[] = [];
	const answers: string[] = [];
	const sessionDenyTargets: GitTarget[] = [];
	const allow: BashRule[] = [];
	const deny: BashRule[] = [];
	const system = await loadSystemPolicy({});
	const config = { allowRules: system.rules, systemPolicyEntries: system.entries, denyRules: [], gitDenyTargets: [] } as unknown as LoadedConfigState;
	const ctx = {
		cwd: root, hasUI: true,
		ui: {
			select: async (title: string, choices: string[]) => {
				prompts.push({ title, choices });
				const answer = answers.shift();
				assert.ok(answer, `Unexpected prompt: ${title}`);
				assert.ok(choices.includes(answer), `${answer} not in ${choices}`);
				return answer;
			},
			notify: () => {},
		},
	};
	const run = (command: string) => confirmShell(ctx, command, allow, deny, config,
		undefined, undefined, undefined, undefined, sessionDenyTargets);
	return { root, target, repository, ctx, config, prompts, answers, sessionDenyTargets, allow, deny, run };
}

function assertOperationPrompts(prompts: { title: string; choices: string[] }[], count: number) {
	assert.equal(prompts.length, count);
	for (const prompt of prompts) {
		assert.match(prompt.title, /^Allow bash command\?/);
		assert.ok(!prompt.choices.includes("Save Git target allow…"));
	}
}

test("read-only Git in the current repository needs no UI", async (t) => {
	const f = await fixture(t);
	f.ctx.cwd = f.target.workTree!;
	f.ctx.hasUI = false;
	assert.equal(await f.run("git status"), undefined);
	assert.equal(await f.run(`git -C '${f.target.workTree}' status`), undefined);
	assert.deepEqual(f.prompts, []);
});

test("Git helpers require approval without hiding the target from deny rules", async (t) => {
	const f = await fixture(t);
	f.ctx.hasUI = false;
	const source = "git -C repo status | wc -l";
	assert.equal(await f.run(source), undefined);
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tbare = false\n\tfsmonitor = monitor-fixture\n");
	assert.match((await f.run(source))?.reason ?? "", /no UI/);
	f.sessionDenyTargets.push(f.target);
	assert.match((await f.run(source))?.reason ?? "", /Git target denied/);
});

test("read-only Git in other repositories and linked worktrees needs no UI", async (t) => {
	const f = await fixture(t);
	const other = await f.repository("other");
	const linked = join(f.root, "linked worktree");
	const linkedMetadata = join(other.gitDir, "worktrees", "linked");
	await mkdir(linked);
	await mkdir(linkedMetadata, { recursive: true });
	await writeFile(join(linkedMetadata, "HEAD"), "ref: refs/heads/linked\n");
	await writeFile(join(linkedMetadata, "commondir"), "../..\n");
	await writeFile(join(linked, ".git"), `gitdir: ${linkedMetadata}\n`);
	f.ctx.cwd = f.target.workTree!;
	f.ctx.hasUI = false;
	for (const workTree of [other.workTree!, linked]) {
		const path = workTree.replaceAll("\\", "/");
		assert.equal(await f.run(`git -C '${path}' status && git -C '${path}' diff --stat`), undefined);
	}
	assert.deepEqual(f.prompts, []);
});

test("static cd preserves Git command checks and target denies", async (t) => {
	const f = await fixture(t);
	f.ctx.cwd = f.target.workTree!;
	f.ctx.hasUI = false;
	await mkdir(join(f.ctx.cwd, "nested"));
	for (const command of ["cd . && git status", "cd nested && git status && git diff", `cd '${f.ctx.cwd.replaceAll("\\", "/")}' && git status`]) {
		assert.equal(await f.run(command), undefined, command);
	}
	f.sessionDenyTargets.push(f.target);
	assert.match((await f.run("cd . && git status"))?.reason ?? "", /Git target denied/);
	assert.deepEqual(f.prompts, []);
});

test("external commands and Git operations use only ordinary command prompts", async (t) => {
	const f = await fixture(t);
	const other = await f.repository("other");
	f.ctx.cwd = f.target.workTree!;
	const command = `gh stack view; git -C '${other.workTree!.replaceAll("\\", "/")}' status; git diff --stat; git diff --check`;
	f.answers.push("Allow once");
	assert.equal(await f.run(command), undefined);
	assertOperationPrompts(f.prompts, 1);
	assert.ok(f.prompts[0].title.includes("gh stack view"));
	f.allow.push(await rule("gh stack view"));
	f.ctx.hasUI = false;
	assert.equal(await f.run(command), undefined);
	f.sessionDenyTargets.push(other);
	assert.match((await f.run(command))?.reason ?? "", /Git target denied/);
	assertOperationPrompts(f.prompts, 1);
});

test("safe global includes preserve read-only Git and explicit target denies", async (t) => {
	const f = await fixture(t);
	await mkdir(join(f.root, ".config", "delta"), { recursive: true });
	await writeFile(join(f.root, ".config", "delta", "delta.gitconfig"), "[delta]\n\tside-by-side = true\n");
	await writeFile(join(f.root, ".gitconfig"), "[include]\n\tpath = ~/.config/delta/delta.gitconfig\n");
	f.ctx.cwd = f.target.workTree!;
	f.ctx.hasUI = false;
	assert.equal(await f.run("git status --short --branch"), undefined);
	f.sessionDenyTargets.push(f.target);
	assert.match((await f.run("git status --short --branch"))?.reason ?? "", /Git target denied/);
	assert.deepEqual(f.prompts, []);
});

test("mutating Git in another repository has only an operation prompt and once does not persist", async (t) => {
	const f = await fixture(t);
	for (let call = 0; call < 2; call += 1) {
		f.answers.push("Allow once");
		assert.equal(await f.run("git -C repo push"), undefined);
	}
	assertOperationPrompts(f.prompts, 2);
	assert.ok(f.prompts.every((prompt) => prompt.title.includes("git push")));
	assert.deepEqual(f.allow, []);
});

test("normalized command allow rules apply across resolved repositories", async (t) => {
	const f = await fixture(t);
	await f.repository("other");
	f.ctx.hasUI = false;
	f.allow.push(await rule("git push"));
	assert.equal(await f.run("git -C repo push && git -C other push"), undefined);
	assert.deepEqual(f.prompts, []);
});

test("legacy Git target allows are not consulted", async (t) => {
	const f = await fixture(t);
	Object.defineProperty(f.config, "gitAllowTargets", {
		get: () => { throw new Error("Legacy Git target allows must not be read"); },
	});
	f.ctx.hasUI = false;
	assert.equal(await f.run("git -C repo status"), undefined);
	assert.match((await f.run("git -C repo push"))?.reason ?? "", /no UI.*potentially harmful/);
	f.allow.push(await rule("git push"));
	assert.equal(await f.run("git -C repo push"), undefined);
	f.sessionDenyTargets.push(f.target);
	assert.match((await f.run("git -C repo push"))?.reason ?? "", /Git target denied/);
	assert.deepEqual(f.prompts, []);
});

test("session and persistent Git target denies override command allows before any operation prompt", async (t) => {
	for (const scope of ["session", "persistent"]) {
		const f = await fixture(t);
		const other = await f.repository("other");
		f.ctx.cwd = f.target.workTree!;
		f.allow.push(await rule("git push"));
		if (scope === "session") f.sessionDenyTargets.push(other);
		else f.config.gitDenyTargets = [other];
		const otherGit = `git -C '${other.workTree!.replaceAll("\\", "/")}'`;
		for (const command of [`${otherGit} push`, `${otherGit} status`, `git push && ${otherGit} status`, `unknown-command; ${otherGit} push`]) {
			const result = await f.run(command);
			assert.equal(result?.block, true, `${scope}: ${command}`);
			assert.match(result?.reason ?? "", /Git target denied/);
		}
		assert.deepEqual(f.prompts, []);
	}
});

test("raw and normalized command denies precede operation prompts even in compound commands", async (t) => {
	for (const scope of ["session", "persistent"]) {
		const f = await fixture(t);
		f.allow.push(await rule("git push"));
		for (const denied of ["git -C repo push", "git push"]) {
			const rules = scope === "session" ? f.deny : f.config.denyRules;
			rules.splice(0, rules.length, await rule(denied, "deny"));
			for (const command of ["git -C repo push", "unknown-command; git -C repo push", "git -C repo status && git -C repo push"]) {
				const result = await f.run(command);
				assert.equal(result?.block, true);
				assert.match(result?.reason ?? "", /denied by/);
			}
		}
		assert.deepEqual(f.prompts, []);
	}
});

test("Git target denies require exact metadata and worktree", async (t) => {
	for (const scope of ["session", "persistent"]) {
		const f = await fixture(t);
		f.ctx.hasUI = false;
		const targets = scope === "session" ? f.sessionDenyTargets : (f.config.gitDenyTargets = []);
		for (const target of [{ gitDir: f.target.gitDir }, { ...f.target, workTree: f.root },
			{ ...f.target, gitDir: join(f.root, "other.git") }]) {
			targets.splice(0, targets.length, target);
			assert.equal(await f.run("git -C repo status"), undefined);
		}
		targets.splice(0, targets.length, f.target);
		assert.match((await f.run("git -C repo status"))?.reason ?? "", /Git target denied/);
		assert.deepEqual(f.prompts, []);
	}
});

test("compound mutating Git commands have one ordinary operation prompt", async (t) => {
	const f = await fixture(t);
	await f.repository("second");
	f.answers.push("Allow once");
	assert.equal(await f.run("git -C repo status && git -C repo push && git -C second push"), undefined);
	assertOperationPrompts(f.prompts, 1);
	assert.deepEqual(f.allow, []);
});

test("saving a normalized command rule reuses it without target prompts", async (t) => {
	const f = await fixture(t);
	f.answers.push("Save allow rule…", "Save & allow");
	assert.equal(await f.run("git -C repo push"), undefined);
	assert.equal(f.allow.length, 1);
	assert.deepEqual(storedBashRule(f.allow[0]), invocation("git", "push"));
	assert.equal(f.prompts.length, 2);
	assertOperationPrompts(f.prompts.slice(0, 1), 1);
	await f.repository("other");
	f.ctx.hasUI = false;
	assert.equal(await f.run("git -C other push"), undefined);
	assert.equal(f.prompts.length, 2);
});

test("non-UI Git requests fail closed only when ordinary operation approval is needed", async (t) => {
	const f = await fixture(t);
	f.ctx.hasUI = false;
	assert.match((await f.run("git -C repo push"))?.reason ?? "", /no UI.*potentially harmful/);
	assert.equal(await f.run("git -C repo status"), undefined);
	f.allow.push(await rule("git push"));
	assert.equal(await f.run("git -C repo push"), undefined);
	assert.deepEqual(f.prompts, []);
});

test("unknown Git targets use the ordinary command prompt without normalization", async (t) => {
	const f = await fixture(t);
	f.allow.push(await rule("git status"), await rule("git push"));
	for (const command of ['git -C "$REPO" status', 'git -C "$REPO" push', "git -C missing status"]) {
		f.ctx.hasUI = false;
		const reason = (await f.run(command))?.reason ?? "";
		assert.match(reason, /no UI.*potentially harmful/);
		assert.ok(reason.includes(command.includes("$REPO")
			? "command arguments use unresolved shell expansion"
			: "Git target could not be resolved"), reason);
		f.ctx.hasUI = true;
		f.answers.push("Allow once");
		assert.equal(await f.run(command), undefined);
		assert.ok(f.prompts.at(-1)!.title.includes(command));
	}
	assertOperationPrompts(f.prompts, 3);
	f.ctx.hasUI = false;
	assert.match((await f.run('git -C "$REPO" status'))?.reason ?? "", /unresolved shell expansion/);
	assertOperationPrompts(f.prompts, 3);
});

test("Git helper approval reasons require an otherwise matching active rule", async (t) => {
	const f = await fixture(t);
	f.ctx.hasUI = false;
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = monitor-fixture\n");
	const source = "git -C repo status";
	const helperReason = "configured Git helpers require the current trusted worktree";
	const result = await f.run(source);
	assert.equal(result?.block, true);
	assert.ok(result?.reason.includes(helperReason), result?.reason);

	for (const command of ["git -C repo push", "git -C repo status --unknown", "git -C repo diff --ext-diff"]) {
		const blocked = await f.run(command);
		assert.equal(blocked?.block, true, command);
		assert.match(blocked?.reason ?? "", /Approval required: no matching Bash allow rule/, command);
		assert.ok(!blocked?.reason.includes(helperReason), command);
	}
	const withoutStatusRule = { ...f.config, allowRules: f.config.allowRules.filter((entry) => entry.cliRule?.id !== "git.status") };
	assert.match((await confirmShell(f.ctx, source, [], [], withoutStatusRule))?.reason ?? "",
		/Approval required: no matching Bash allow rule/);
	assert.match((await confirmShell(f.ctx, source, [], [], f.config,
		undefined, undefined, undefined, undefined, [], undefined, new Set(["default"])))?.reason ?? "",
		/Approval required: no matching Bash allow rule/);

	f.allow.push(await rule("git status"));
	assert.equal(await f.run(source), undefined);
	f.deny.push(await rule("git status", "deny"));
	assert.match((await f.run(source))?.reason ?? "", /denied by/);
	f.deny.length = 0;
	f.sessionDenyTargets.push(f.target);
	assert.match((await f.run(source))?.reason ?? "", /Git target denied/);
	assert.deepEqual(f.prompts, []);
});

test("Git helper approval reasons use exact current trusted worktree identity", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = monitor-fixture\n");
	const source = "git -C repo status";
	for (const trustedGitTarget of [undefined, { gitDir: f.target.gitDir },
		{ ...f.target, workTree: f.root }, { ...f.target, gitDir: join(f.root, "other.git") }]) {
		const result = await confirmShell({ ...f.ctx, hasUI: false, isProjectTrusted: () => true }, source, [], [],
			{ ...f.config, trustedGitTarget });
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /configured Git helpers require the current trusted worktree/);
	}
	const config = { ...f.config, trustedGitTarget: f.target };
	assert.equal(await confirmShell({ ...f.ctx, hasUI: false, isProjectTrusted: () => true }, source, [], [], config), undefined);
	for (const isProjectTrusted of [undefined, () => false]) {
		const result = await confirmShell({ ...f.ctx, hasUI: false, isProjectTrusted }, source, [], [], config);
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /configured Git helpers require the current trusted worktree/);
	}
});

test("Git approval reasons survive manual approval and history export", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = monitor-fixture\n");
	for (const [source, reason] of [
		["git -C missing status", "Git target could not be resolved"],
		["git -C repo status", "configured Git helpers require the current trusted worktree for an otherwise matching rule"],
		["git -C repo push", "no matching Bash allow rule"],
	]) {
		const history = captureBashDecision({ toolCallId: "git-approval" }, source);
		f.answers.push("Inspect command…", "Back to approval", "Allow once");
		assert.equal(await confirmShell(f.ctx, source, [], [], f.config,
			undefined, undefined, undefined, undefined, [], history), undefined);
		const exported = JSON.parse(buildBashHistoryExport({
			sessionManager: { getBranch: () => [{ type: "custom", customType: "tool-guard:bash-decision", data: history.record }] },
		} as any, {}));
		assert.equal(exported.records.length, 1);
		assert.equal(exported.records[0].command, source);
		assert.equal(exported.records[0].outcome, "allowed");
		assert.equal(exported.records[0].items[0].approvalReason, reason);
		assert.equal(exported.records[0].items[0].decision, "approved-once");
		const inspection = f.prompts.at(-2)?.title;
		assert.match(inspection ?? "", /^Inspect command/);
		assert.ok(inspection?.includes(`Approval required: ${reason}`));
	}
	assertOperationPrompts(f.prompts.filter(({ title }) => !title.startsWith("Inspect command")), 6);
});

test("Git diagnostics retain existing syntax reasons", async (t) => {
	const f = await fixture(t);
	f.ctx.hasUI = false;
	await writeFile(join(f.target.gitDir, "config"), "[core]\n\tfsmonitor = monitor-fixture\n");
	for (const [source, reason] of [
		['git -C "$REPO" status', "command arguments use unresolved shell expansion"],
		["MODE=fixture git -C repo status", "inline shell environment assignment"],
		["git -C repo status > output", "writes via shell redirection"],
	]) {
		const result = await f.run(source);
		assert.equal(result?.block, true, source);
		assert.ok(result?.reason.includes(`Approval required: ${reason}`), result?.reason);
	}
});

test("command denies fail closed when unresolved Git arguments could match", async (t) => {
	const f = await fixture(t);
	f.deny.push(await rule("git status", "deny"));
	const result = await f.run('git -C "$REPO" status');
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /denied by/);
	assert.deepEqual(f.prompts, []);
});

test("queued Git requests resolve targets again before session and persistent deny checks", async (t) => {
	for (const scope of ["session", "persistent"]) {
		const f = await fixture(t);
		const other = await f.repository("other");
		const redirected = { gitDir: other.gitDir, workTree: f.target.workTree };
		f.allow.push(await rule("git push"));
		f.ctx.hasUI = false;
		if (scope === "session") f.sessionDenyTargets.push(redirected);
		else f.config.gitDenyTargets = [redirected];
		const result = await confirmShell(f.ctx, "git -C repo push", f.allow, f.deny, f.config,
			undefined, async (request) => {
				await rm(f.target.gitDir, { recursive: true });
				await writeFile(f.target.gitDir, `gitdir: ${other.gitDir}\n`);
				return request();
			}, undefined, undefined, f.sessionDenyTargets);
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /Git target denied/);
		assert.ok(result?.reason.includes(other.gitDir));
		assert.deepEqual(f.prompts, []);
	}
});

test("queued Git requests reload persistent target denies before operation approval", async (t) => {
	const f = await fixture(t);
	f.allow.push(await rule("git push"));
	let reloaded = false;
	const result = await confirmShell(f.ctx, "git -C repo push", f.allow, f.deny, f.config,
		undefined, undefined, async () => {
			reloaded = true;
			return { ...f.config, gitDenyTargets: [f.target] };
		}, undefined, f.sessionDenyTargets);
	assert.equal(reloaded, true);
	assert.match(result?.reason ?? "", /Git target denied/);
	assert.deepEqual(f.prompts, []);
});

test("Git output redirects still require ordinary operation approval", async (t) => {
	const f = await fixture(t);
	f.answers.push("Deny");
	assert.equal((await f.run("git -C repo status > output"))?.block, true);
	assertOperationPrompts(f.prompts, 1);
	assert.match(f.prompts[0].title, /> output/);
});
