import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SESSION_RULES_ENTRY_TYPE, LEGACY_SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { compileStoredBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { invocation } from "./fixtures/bash-rules.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "guard-git-rules-")));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const { addPersistentRule, invalidateConfigCache, loadConfigs } = await import("../extensions/tool-guard/config-store.ts");
const { canonicalizeGitTarget, compileStoredGitDenyTargets } = await import("../extensions/tool-guard/permission-config.ts");
const { loadSessionRules, persistedSessionRules } = await import("../extensions/tool-guard/session-rules.ts");
test.after(async () => {
	if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
	await rm(root, { recursive: true, force: true });
});

function load(data: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [
		{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data },
	] } });
}
const target = { gitDir: join(root, "repo", ".git"), workTree: join(root, "repo") };
const bare = { gitDir: join(root, "bare.git") };

test("session Git denies round-trip independently of shell and write rules", () => {
	const allow = compileStoredBashRule(invocation("git", "push"), "session", "allow");
	const deny = compileStoredBashRule(invocation("git", "reset"), "session", "deny");
	const stored = persistedSessionRules([allow], [deny], [root], [target, bare]);
	assert.deepEqual(stored.git, { denyTargets: [target, bare] });
	const loaded = load(JSON.parse(JSON.stringify(stored)));
	assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
	assert.equal("gitAllowTargets" in loaded, false);
	assert.deepEqual(loaded.allowRules.map(storedBashRule), [storedBashRule(allow)]);
	assert.deepEqual(loaded.denyRules.map(storedBashRule), [storedBashRule(deny)]);
	assert.deepEqual(loaded.writeAllowDirectories, [root]);
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual(persistedSessionRules([], [], []).git, { denyTargets: [] });
});

test("session snapshots ignore legacy Git allows without validating or persisting them", () => {
	for (const allowTargets of [[target, bare], [null, {}, { gitDir: "relative" }], "invalid"]) {
		const loaded = load({ git: { allowTargets, denyTargets: [target] }, bash: { allow: [invocation("ok")] } });
		assert.equal("gitAllowTargets" in loaded, false);
		assert.deepEqual(loaded.gitDenyTargets, [target]);
		assert.deepEqual(loaded.errors, []);
		const stored = persistedSessionRules(loaded.allowRules, loaded.denyRules, loaded.writeAllowDirectories, loaded.gitDenyTargets);
		assert.deepEqual(stored.git, { denyTargets: [target] });
		assert.deepEqual(stored.bash?.allow, [invocation("ok")]);
	}
});

test("session rules use the latest recognized entry and support old entries without Git targets", () => {
	const loaded = loadSessionRules({ sessionManager: { getEntries: () => [
		{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: { git: { denyTargets: [target] } } },
		{ type: "custom", customType: LEGACY_SESSION_RULES_ENTRY_TYPE, data: { bashAllowRules: ["^old$"] } },
		{ type: "custom", customType: "unrelated", data: { git: { denyTargets: [bare] } } },
	] } });
	assert.deepEqual(loaded.gitDenyTargets, []);
	assert.equal("gitAllowTargets" in loaded, false);
	assert.deepEqual(loaded.allowRules, []);
	assert.deepEqual(loaded.legacyBashRules, [{ list: "allow", index: 0, entry: "^old$", source: "^old$" }]);
	assert.deepEqual(loaded.errors, []);
	const empty = loadSessionRules({ sessionManager: { getEntries: () => [] } });
	assert.deepEqual(empty.gitDenyTargets, []);
	assert.equal("gitAllowTargets" in empty, false);
});

test("invalid persisted Git deny targets are rejected while valid entries remain", () => {
	const invalid = [null, [], {}, { gitDir: "relative" }, { gitDir: 1 },
		{ gitDir: root, workTree: "relative" }, { gitDir: `${root}\0bad` }, { gitDir: root, workTree: null }];
	const loaded = load({ git: { denyTargets: [target, ...invalid, bare] } });
	assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
	assert.equal(loaded.errors.length, invalid.length);
	for (const entry of invalid) {
		assert.throws(() => canonicalizeGitTarget(entry));
		assert.throws(() => persistedSessionRules([], [], [], [entry as any]));
	}
	assert.match(load({ git: { denyTargets: "invalid" } }).errors[0], /denyTargets must be an array/);
	assert.deepEqual(compileStoredGitDenyTargets(undefined, "test"), { targets: [], errors: [] });
	assert.deepEqual(compileStoredGitDenyTargets([target, bare], "test"), { targets: [target, bare], errors: [] });
});

test("Git deny target canonicalization resolves symlinks through missing descendants", { skip: process.platform === "win32" }, async () => {
	const physical = join(root, "physical");
	const alias = join(root, "alias");
	await mkdir(physical);
	await symlink(physical, alias);
	const canonical = { gitDir: join(physical, "missing", ".git"), workTree: physical };
	const input = { gitDir: join(alias, "missing", ".git"), workTree: alias };
	assert.deepEqual(canonicalizeGitTarget(input), canonical);
	assert.deepEqual(load({ git: { denyTargets: [input] } }).gitDenyTargets, [canonical]);
	assert.deepEqual(persistedSessionRules([], [], [], [input]).git?.denyTargets, [canonical]);
	await mkdir(join(physical, ".pi"));
	await writeFile(join(physical, ".pi", "tool-guard.json"), JSON.stringify({ git: { denyTargets: [input] } }));
	invalidateConfigCache();
	const loaded = await loadConfigs({ cwd: physical, isProjectTrusted: () => true });
	assert.deepEqual(loaded.directory.gitDenyTargets, [canonical]);
	assert.deepEqual(loaded.gitDenyTargets, [canonical]);
});

test("normal persistent rule writes remove legacy Git allows, not config loads", async () => {
	for (const [index, allowTargets] of [[target, bare], "invalid", [null, {}]].entries()) {
		const cwd = join(root, `migration-${index}`);
		await mkdir(join(cwd, ".pi"), { recursive: true });
		const path = join(cwd, ".pi", "tool-guard.json");
		const config = { version: 1, metadata: { owner: "fixture", tags: ["keep"] },
			bash: { allow: [invocation("npm", "test")], deny: [invocation("rm")] }, write: { allowDirectories: [root] },
			git: { allowTargets, denyTargets: [target, bare], metadata: { keep: true } } };
		const original = JSON.stringify(config);
		await writeFile(path, original);
		const ctx = { cwd, isProjectTrusted: () => true };
		invalidateConfigCache();
		const loaded = await loadConfigs(ctx);
		assert.equal(await readFile(path, "utf8"), original);
		assert.equal("gitAllowTargets" in loaded, false);
		assert.equal("gitAllowTargets" in loaded.directory, false);
		assert.deepEqual(loaded.gitDenyTargets, [target, bare]);
		assert.deepEqual(loaded.errors, []);
		await addPersistentRule(ctx, "directory", "allow", invocation("git", "push"));
		const stored = JSON.parse(await readFile(path, "utf8"));
		assert.deepEqual(stored.git, { denyTargets: [target, bare], metadata: { keep: true } });
		assert.deepEqual(stored.metadata, config.metadata);
		assert.deepEqual(stored.bash.deny, config.bash.deny);
		assert.equal(stored.bash.allow.length, 2);
		assert.deepEqual(stored.write, config.write);
		invalidateConfigCache();
		assert.deepEqual((await loadConfigs(ctx)).gitDenyTargets, [target, bare]);
	}
});
