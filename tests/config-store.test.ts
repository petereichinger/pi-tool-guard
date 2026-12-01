import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import type { BashRule } from "../extensions/tool-guard/types.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "pi-tool-guard-config-")));
const agentDir = join(root, "agent");
const repository = join(root, "project");
const cwd = join(repository, "packages", "api");
process.env.PI_CODING_AGENT_DIR = agentDir;

const {
	addPersistentRule,
	invalidateConfigCache,
	loadConfigs,
	saveGlobalDirectoryDecision,
} = await import("../extensions/tool-guard/config-store.ts");
const { canonicalizeGitTarget } = await import("../extensions/tool-guard/permission-config.ts");

test.after(() => rm(root, { recursive: true, force: true }));

test("expands environment variables in stored Git targets", () => {
	const originalHome = process.env.HOME;
	const originalRepoRoot = process.env.TOOL_GUARD_TEST_REPO_ROOT;
	process.env.HOME = root;
	process.env.TOOL_GUARD_TEST_REPO_ROOT = join(root, ".local/share/chezmoi");
	try {
		assert.deepEqual(canonicalizeGitTarget({
			gitDir: "$HOME/.local/share/chezmoi/.git",
			workTree: "${TOOL_GUARD_TEST_REPO_ROOT}",
		}), {
			gitDir: join(root, ".local/share/chezmoi/.git"),
			workTree: join(root, ".local/share/chezmoi"),
		});
		assert.throws(() => canonicalizeGitTarget({
			gitDir: "$TOOL_GUARD_MISSING/.git",
			workTree: root,
		}), /Environment variable \$TOOL_GUARD_MISSING is not set/);
	} finally {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalRepoRoot === undefined) delete process.env.TOOL_GUARD_TEST_REPO_ROOT;
		else process.env.TOOL_GUARD_TEST_REPO_ROOT = originalRepoRoot;
	}
});

test("loads trusted scopes in directory, repo, global order and gates untrusted scopes", async () => {
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await mkdir(join(repository, ".git"), { recursive: true });
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(
		join(agentDir, "extensions", "tool-guard.json"),
		JSON.stringify({ version: 1, bash: { allow: [invocation("global")] } }),
	);
	await writeFile(
		join(repository, ".git", "pi-tool-guard.json"),
		JSON.stringify({ version: 1, bash: { allow: [invocation("repo")] } }),
	);
	await writeFile(
		join(cwd, ".pi", "tool-guard.json"),
		JSON.stringify({ version: 1, bash: { allow: [invocation("directory")] } }),
	);

	const trustedContext = { cwd, isProjectTrusted: () => true };
	const trusted = await loadConfigs(trustedContext);
	assert.deepEqual(
		trusted.allowRules.filter((rule) => rule.scope !== "system").map((rule) => rule.invocation?.executable),
		["directory", "repo", "global"],
	);
	assert.equal(
		trusted.repoLocation?.configPath,
		join(repository, ".git", "pi-tool-guard.json"),
	);

	invalidateConfigCache();
	const untrusted = await loadConfigs({ cwd, isProjectTrusted: () => false });
	assert.deepEqual(
		untrusted.allowRules.filter((rule) => rule.scope !== "system").map((rule) => rule.invocation?.executable),
		["global"],
	);
	assert.equal(untrusted.repo, undefined);
	assert.equal(untrusted.repoLocation, undefined);
});

test("untrusted loads ignore malformed Git metadata", async () => {
	const untrustedRoot = await mkdtemp(join(tmpdir(), "pi-tool-guard-untrusted-"));
	try {
		const untrustedCwd = join(untrustedRoot, "project");
		await mkdir(untrustedCwd, { recursive: true });
		await writeFile(join(untrustedCwd, ".git"), "malformed git metadata", "utf8");
		invalidateConfigCache();

		const loaded = await loadConfigs({
			cwd: untrustedCwd,
			isProjectTrusted: () => false,
		});
		assert.equal(loaded.repo, undefined);
		assert.equal(loaded.repoLocation, undefined);
		assert.deepEqual(loaded.errors, []);
	} finally {
		await rm(untrustedRoot, { recursive: true, force: true });
	}
});

test("persists directory rules through the shared atomic writer", async () => {
	const context = { cwd, isProjectTrusted: () => true };
	await addPersistentRule(context, "directory", "allow", invocation("npm", "test"));

	const saved = JSON.parse(
		await readFile(join(cwd, ".pi", "tool-guard.json"), "utf8"),
	);
	assert.deepEqual(saved.bash.allow, [invocation("directory"), invocation("npm", "test")]);

	const reloaded = await loadConfigs(context);
	assert.deepEqual(
		reloaded.allowRules.filter((rule) => rule.scope !== "system").map((rule) => rule.invocation?.executable),
		["directory", "npm", "repo", "global"],
	);
});

test("saves an argument rule in the chosen directory scope and reloads it", async () => {
	const { confirmShell } = await import("../extensions/tool-guard/bash-confirm.ts");
	const context = { cwd, isProjectTrusted: () => true };
	const answers = [
		"Save allow rule…", "Argument 1: docs/example.md  [Exact]", "Path pattern…",
		"Scope: session", "directory", "Save & allow",
	];
	const sessionRules: BashRule[] = [];
	const result = await confirmShell({
		...context, hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				const answer = answers.shift()!;
				assert.ok(options.includes(answer));
				return answer;
			},
			editor: async (_title: string, prefill: string) => {
				assert.equal(prefill, "<anypath>");
				return prefill;
			},
			notify: () => {},
		},
	}, "review-tool docs/example.md", sessionRules, [], await loadConfigs(context));
	assert.equal(result, undefined);
	assert.deepEqual(answers, []);
	assert.deepEqual(sessionRules, []);

	invalidateConfigCache();
	const reloaded = await loadConfigs(context);
	const variant = "review-tool subdir/elsewhere.txt";
	const structured = reloaded.allowRules.filter((rule) => rule.argumentPattern !== undefined);
	assert.equal(structured.length, 1);
	assert.equal(structured[0]!.scope, "directory");
	const saved = JSON.parse(await readFile(join(cwd, ".pi", "tool-guard.json"), "utf8"));
	assert.ok(saved.bash.allow.some((rule: any) => rule.argumentPattern));
	assert.equal(await confirmShell({ ...context, hasUI: false }, variant, [], [], reloaded), undefined);
});

test("global directory decisions reuse folder allows and canonicalize and deduplicate paths", async () => {
	const context = { cwd, isProjectTrusted: () => false };
	const path = join(agentDir, "extensions", "tool-guard.json");
	const target = join(root, "shared");
	const alias = join(root, "shared-link");
	await mkdir(target);
	await symlink(target, alias, "dir");
	await writeFile(path, JSON.stringify({
		write: { allowDirectories: [{ path: target, description: "keep" }] },
		metadata: { keep: true },
	}));
	await saveGlobalDirectoryDecision(context, "allow", alias);
	await saveGlobalDirectoryDecision(context, "allow", join(alias, "new"));
	await saveGlobalDirectoryDecision(context, "allow", join(target, "new"));
	await saveGlobalDirectoryDecision(context, "deny", alias);
	await saveGlobalDirectoryDecision(context, "deny", target);
	const saved = JSON.parse(await readFile(path, "utf8"));
	assert.deepEqual(saved.write.allowDirectories, [{ path: target, description: "keep" }, join(target, "new")]);
	assert.deepEqual(saved.directory.deny, [target]);
	assert.deepEqual(saved.metadata, { keep: true });
	const loaded = await loadConfigs(context);
	assert.deepEqual(loaded.directoryDenies, [{ path: target, scope: "global" }]);
	assert.deepEqual(loaded.global.directoryDenies, loaded.directoryDenies);
});

test("directory decision saves reject invalid existing lists without changing the file", async () => {
	const path = join(agentDir, "extensions", "tool-guard.json");
	const context = { cwd, isProjectTrusted: () => false };
	for (const config of [
		{ directory: { deny: "bad" } },
		{ directory: { deny: ["relative"] } },
		{ directory: { deny: [null] } },
		{ directory: [] },
		{ write: { allowDirectories: "bad" } },
		{ write: { allowDirectories: null } },
		{ write: { allowDirectories: [{}] } },
	]) {
		const original = JSON.stringify(config);
		await writeFile(path, original);
		for (const action of ["allow", "deny"] as const) {
			await assert.rejects(saveGlobalDirectoryDecision(context, action, root));
			assert.equal(await readFile(path, "utf8"), original);
		}
	}
	await assert.rejects(saveGlobalDirectoryDecision(context, "deny", "relative"), /absolute/);
});

test("directory denies load only from global config and report invalid entries", async () => {
	const path = join(agentDir, "extensions", "tool-guard.json");
	const directoryPath = join(cwd, ".pi", "tool-guard.json");
	await writeFile(path, JSON.stringify({ directory: { deny: ["relative", root, null] } }));
	await writeFile(directoryPath, JSON.stringify({ directory: { deny: [cwd] } }));
	invalidateConfigCache();
	const loaded = await loadConfigs({ cwd, isProjectTrusted: () => true });
	assert.deepEqual(loaded.directoryDenies, [{ path: root, scope: "global" }]);
	assert.deepEqual(loaded.directory.directoryDenies, []);
	assert.ok(loaded.errors.some((error) => error.includes("global-only")));
	assert.ok(loaded.errors.some((error) => error.includes("directory deny #1")));
	assert.ok(loaded.errors.some((error) => error.includes("directory deny #3")));
});
