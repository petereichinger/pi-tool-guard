import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "guard-git-deny-")));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const { removePersistentRule, invalidateConfigCache, loadConfigs } =
	await import("../extensions/tool-guard/config-store.ts");
const { loadSessionRules, persistedSessionRules } = await import("../extensions/tool-guard/session-rules.ts");
test.after(async () => {
	if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
	await rm(root, { recursive: true, force: true });
});
const target = { gitDir: join(root, "repo", ".git"), workTree: join(root, "repo") };
const bare = { gitDir: join(root, "bare.git") };
function load(data: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [
		{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data },
	] } });
}

test("session Git deny targets round-trip independently and default to empty", () => {
	const stored = persistedSessionRules([], [], [root], [target, bare]);
	assert.deepEqual(stored.git?.denyTargets, [target, bare]);
	const loaded = load(JSON.parse(JSON.stringify(stored)));
	assert.equal("gitAllowTargets" in loaded, false);
	assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual(persistedSessionRules([], [], []).git?.denyTargets, []);
	assert.deepEqual(load({}).gitDenyTargets, []);
	assert.deepEqual(loadSessionRules({ sessionManager: { getEntries: () => [] } }).gitDenyTargets, []);
});

test("session Git deny validation rejects malformed entries and preserves valid targets", () => {
	const invalid = [null, [], {}, { gitDir: "relative" }, { gitDir: root, workTree: null }, { gitDir: `${root}\0bad` }];
	const loaded = load({ git: { allowTargets: [target], denyTargets: [target, ...invalid, bare] } });
	assert.equal("gitAllowTargets" in loaded, false);
	assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
	assert.equal(loaded.errors.length, invalid.length);
	for (const entry of invalid) assert.throws(() => persistedSessionRules([], [], [], [entry as any]));
	assert.match(load({ git: { denyTargets: "bad" } }).errors[0], /denyTargets must be an array/);
});

test("persistent Git deny targets load and remove independently while migrating legacy allows", async () => {
	const cwd = join(root, "directory");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	const path = join(cwd, ".pi", "tool-guard.json");
	await writeFile(path, JSON.stringify({ bash: { allow: [invocation("ok")], deny: [invocation("bad")] },
		write: { allowDirectories: [root] }, git: { allowTargets: [target], denyTargets: [target, bare] } }));
	const ctx = { cwd, isProjectTrusted: () => true };
	invalidateConfigCache();
	const loaded = await loadConfigs(ctx);
	assert.deepEqual(loaded.directory.gitDenyTargets, [target, bare]);
	assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
	assert.deepEqual((await loadConfigs({ cwd, isProjectTrusted: () => false })).gitDenyTargets, []);
	await removePersistentRule(ctx, loaded.directory, "git-deny", 0);
	assert.deepEqual((await loadConfigs(ctx)).gitDenyTargets, [bare]);
	let stored = JSON.parse(await readFile(path, "utf8"));
	assert.deepEqual(stored.git, { denyTargets: [bare] });
	assert.deepEqual(stored.bash, { allow: [invocation("ok")], deny: [invocation("bad")] });
	assert.deepEqual(stored.write.allowDirectories, [root]);
	await removePersistentRule(ctx, (await loadConfigs(ctx)).directory, "git-deny", 0);
	stored = JSON.parse(await readFile(path, "utf8"));
	assert.deepEqual(stored.git, { denyTargets: [] });
});

test("persistent Git deny validation reports malformed entries without discarding valid targets", async () => {
	const cwd = join(root, "invalid");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	const path = join(cwd, ".pi", "tool-guard.json");
	const original = JSON.stringify({ git: { allowTargets: [target], denyTargets: [target, {}] } });
	await writeFile(path, original);
	const ctx = { cwd, isProjectTrusted: () => true };
	invalidateConfigCache();
	const loaded = await loadConfigs(ctx);
	assert.deepEqual(loaded.gitDenyTargets, [target]);
	assert.equal(loaded.errors.length, 1);
	assert.equal("gitAllowTargets" in loaded, false);
	assert.equal(await readFile(path, "utf8"), original);
});

test("Git deny targets canonicalize symlinks", { skip: process.platform === "win32" }, async () => {
	const physical = join(root, "physical");
	const alias = join(root, "alias");
	await mkdir(physical);
	await symlink(physical, alias);
	const input = { gitDir: join(alias, "missing", ".git"), workTree: alias };
	const expected = { gitDir: join(physical, "missing", ".git"), workTree: physical };
	assert.deepEqual(load({ git: { denyTargets: [input] } }).gitDenyTargets, [expected]);
	assert.deepEqual(persistedSessionRules([], [], [], [input]).git?.denyTargets, [expected]);
});
