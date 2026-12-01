import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import type { BashArgumentPattern } from "../extensions/tool-guard/bash-argument-rules.ts";
import type { PersistentBashRuleScope } from "../extensions/tool-guard/types.ts";

const root = await mkdtemp(join(tmpdir(), "guard-replace-rule-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const { invalidateConfigCache, loadConfigs, updateBashAllowRule } = await import("../extensions/tool-guard/config-store.ts");
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");
const pattern: BashArgumentPattern = { executable: "review-tool", arguments: [{ kind: "number" }] };
const previousPattern: BashArgumentPattern = { executable: "review-tool", arguments: [{ kind: "regex", source: "123" }] };

test.after(async () => {
	invalidateConfigCache();
	await rm(root, { recursive: true, force: true });
});

for (const scope of ["directory", "repo", "global"] as PersistentBashRuleScope[]) {
	test(`replaces a ${scope} allow rule in place and preserves metadata and other entries`, async () => {
		const cwd = join(root, scope);
		await mkdir(join(cwd, ".git"), { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await mkdir(join(root, "agent", "extensions"), { recursive: true });
		const path = scope === "directory" ? join(cwd, ".pi", "tool-guard.json")
			: scope === "repo" ? join(cwd, ".git", "pi-tool-guard.json")
				: join(root, "agent", "extensions", "tool-guard.json");
		const original = { argumentPattern: previousPattern, description: "Keep this", extra: { owner: "test" } };
		const invalid = { argumentPattern: {} };
		const config = { version: 1, extraConfig: true, write: { allowDirectories: [] }, bash: { allow: [invalid, invocation("before"), original, invocation("after")], deny: [invocation("blocked")] } };
		await writeFile(path, JSON.stringify(config));
		const ctx = { cwd, isProjectTrusted: () => true };
		invalidateConfigCache();
		const loaded = await loadConfigs(ctx);
		const rule = loaded[scope]!.allowRules[1];
		await updateBashAllowRule(ctx, rule, pattern, scope, [], () => {});
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
			...config,
			bash: { ...config.bash, allow: [invalid, invocation("before"), { ...original, argumentPattern: pattern }, invocation("after")] },
		});
		const reloaded = await loadConfigs(ctx);
		assert.deepEqual(reloaded[scope]!.allowRules[1].argumentPattern?.pattern, pattern);
	});
}

test("legacy strings and regex objects are preserved but cannot be compiled", async () => {
	const cwd = join(root, "legacy");
	const path = join(cwd, ".pi", "tool-guard.json");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	const ctx = { cwd, isProjectTrusted: () => true };
	for (const original of ["^review-tool 123$", { source: "^review-tool 123$", description: "Keep", extra: 42 }]) {
		const content = JSON.stringify({ bash: { allow: [original] } });
		await writeFile(path, content);
		invalidateConfigCache();
		const loaded = (await loadConfigs(ctx)).directory;
		assert.deepEqual(loaded.allowRules, []);
		assert.deepEqual(loaded.legacyBashRules?.map(({ entry }) => entry), [original]);
		assert.equal(await readFile(path, "utf8"), content);
		assert.throws(() => compileStoredBashRule(original, "directory", "allow"), /Full-command regex rules are unsupported/);
	}
});

test("rejects stale rules, invalid patterns, and deny rules without writing", async () => {
	const cwd = join(root, "stale");
	const path = join(cwd, ".pi", "tool-guard.json");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	const ctx = { cwd, isProjectTrusted: () => true };
	await writeFile(path, JSON.stringify({ bash: { allow: [{ argumentPattern: previousPattern, description: "original" }] } }));
	invalidateConfigCache();
	const rule = (await loadConfigs(ctx)).directory.allowRules[0];
	const changed = JSON.stringify({ bash: { allow: [{ argumentPattern: previousPattern, description: "changed" }] } });
	await writeFile(path, changed);
	await assert.rejects(updateBashAllowRule(ctx, rule, pattern, "directory", [], () => {}), /no longer exists or has changed/);
	await assert.rejects(updateBashAllowRule(ctx, rule, {} as BashArgumentPattern, "directory", [], () => {}), /Invalid Bash argument pattern/);
	await assert.rejects(updateBashAllowRule(ctx, compileStoredBashRule(invocation("test"), "directory", "deny"), pattern, "directory", [], () => {}), /Only Bash allow/);
	assert.equal(await readFile(path, "utf8"), changed);
	await assert.rejects(updateBashAllowRule({ ...ctx, isProjectTrusted: () => false }, rule, pattern, "directory", [], () => {}), /untrusted project/);
	assert.equal(await readFile(path, "utf8"), changed);
});
