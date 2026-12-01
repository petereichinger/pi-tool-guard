import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { loadSessionRules, persistedSessionRules } from "../extensions/tool-guard/session-rules.ts";
import { invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import { invocation } from "./fixtures/bash-rules.ts";

function session(data: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: structuredClone(data) }] } });
}

test("shared decoding preserves fallback, diagnostics, and scope-specific directory policy", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guard-decode-")));
	try {
		const configDir = join(root, ".pi");
		await mkdir(configDir);
		const path = join(configDir, "tool-guard.json");
		const input = { bashAllowRules: [invocation("fallback")], bash: { allow: [], deny: [null, "^old$"] }, write: { allowDirectories: [{ path: "relative", description: "kept" }, null, "bad\0path"], allowPaths: [null] }, git: { denyTargets: [null] } };
		const text = JSON.stringify(input);
		await writeFile(path, text);
		invalidateConfigCache();
		const persistent = (await loadConfigs({ cwd: root, isProjectTrusted: () => true })).directory;
		const loaded = session(input);
		assert.equal(await readFile(path, "utf8"), text);
		assert.equal(persistent.allowRules[0].invocation?.executable, "fallback");
		assert.equal(loaded.allowRules[0].invocation?.executable, "fallback");
		assert.equal(persistent.legacyBashRules?.[0].list, "deny");
		assert.equal(loaded.legacyBashRules?.[0].list, "deny");
		assert.deepEqual(persistent.writeAllowDirectories, [{ path: join(configDir, "relative"), scope: "directory", description: "kept" }]);
		assert.deepEqual(loaded.writeAllowDirectories, ["relative", "bad\0path"]);
		for (const errors of [persistent.errors, loaded.errors]) {
			assert.equal(errors.length, errors === persistent.errors ? 5 : 4);
			assert.match(errors[0], /deny.*#1/);
			assert.match(errors[1], /write allow directory #2/);
			assert.match(errors.at(-2)!, /write.*#1/i);
			assert.match(errors.at(-1)!, /Git target #1/);
		}
		assert.deepEqual(persistedSessionRules(loaded.allowRules, loaded.denyRules, loaded.writeAllowDirectories, loaded.gitDenyTargets, [], loaded.legacyBashRules).write?.allowDirectories, [{ path: "relative" }, { path: "bad\0path" }]);
		const populated = { ...input, bash: { allow: [invocation("new")], deny: [] } };
		assert.equal(session(populated).allowRules[0].invocation?.executable, "new");
		await writeFile(path, JSON.stringify(populated));
		invalidateConfigCache();
		assert.equal((await loadConfigs({ cwd: root, isProjectTrusted: () => true })).directory.allowRules[0].invocation?.executable, "new");
	} finally { invalidateConfigCache(); await rm(root, { recursive: true, force: true }); }
});

test("malformed directory containers differ and persistent paths follow symlinks", { skip: process.platform === "win32" }, async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "guard-decode-link-")));
	try {
		await mkdir(join(root, ".pi"));
		await mkdir(join(root, "actual"));
		await symlink(join(root, "actual"), join(root, ".pi", "link"));
		const path = join(root, ".pi", "tool-guard.json");
		await writeFile(path, JSON.stringify({ write: { allowDirectories: "bad" } }));
		invalidateConfigCache();
		assert.match((await loadConfigs({ cwd: root, isProjectTrusted: () => true })).directory.errors[0], /allowDirectories must be an array/);
		assert.deepEqual(session({ write: { allowDirectories: "bad" } }).errors, []);
		await writeFile(path, JSON.stringify({ write: { allowDirectories: ["link/missing"] } }));
		invalidateConfigCache();
		assert.equal((await loadConfigs({ cwd: root, isProjectTrusted: () => true })).directory.writeAllowDirectories[0].path, join(root, "actual", "missing"));
		assert.deepEqual(session({ write: { allowDirectories: ["link/missing"] } }).writeAllowDirectories, ["link/missing"]);
	} finally { invalidateConfigCache(); await rm(root, { recursive: true, force: true }); }
});
