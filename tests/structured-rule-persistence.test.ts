import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBashArgumentPattern, parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { addRule, compileStoredBashRule, compileStoredBashRules, formatBashRule, matchingBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { loadSessionRules, persistedSessionRules } from "../extensions/tool-guard/session-rules.ts";
import { addPersistentRule, removePersistentRule, invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import type { BashRule } from "../extensions/tool-guard/types.ts";

function session(config: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: config }] } });
}

test("legacy string and object rules roundtrip without changing their stored shape", () => {
	const allow = ["^old$", { source: "^new$", description: "documented", extra: "preserved" }];
	const deny = [{ source: "^blocked$", description: "denied" }];
	const loaded = session({ bash: { allow, deny } });
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual(persistedSessionRules(loaded.allowRules, loaded.denyRules, []).bash, { allow, deny });
	assert.equal(formatBashRule(loaded.allowRules[0]), "/^old$/");
	assert.equal(matchingBashRule("old", loaded.allowRules), loaded.allowRules[0]);
	assert.equal(matchingBashRule("blocked", loaded.denyRules), loaded.denyRules[0]);
});

test("a structured session rule roundtrips and requires a parsed Bash command to match", async () => {
	const original = await parseBashArgumentCommand("gh run view --run-id=123");
	const variant = await parseBashArgumentCommand("gh run view --run-id=456");
	assert.ok(original);
	assert.ok(variant);
	const argumentPattern = createBashArgumentPattern(original, new Map([[2, { kind: "regex", source: "--run-id=[0-9]+" }]]));
	const rule = compileStoredBashRule({ argumentPattern }, "session", "allow");
	const stored = persistedSessionRules([rule], [], []);
	assert.deepEqual(JSON.parse(JSON.stringify(stored)).bash.allow, [{ argumentPattern }]);
	const loaded = session(stored);
	assert.deepEqual(loaded.errors, []);
	assert.equal(matchingBashRule("gh run view --run-id=456", loaded.allowRules), undefined);
	assert.equal(matchingBashRule("gh run view --run-id=456", loaded.allowRules, variant), loaded.allowRules[0]);
	assert.match(formatBashRule(loaded.allowRules[0]), /gh run view <regex .*--run-id=/);
});

test("new regex rules keep their constructor shape and reset stateful regexes", () => {
	const rules: BashRule[] = [];
	const rule = addRule("^hello$", rules, "session", "allow");
	rule.regex = /^hello$/g;
	assert.equal(matchingBashRule("hello", rules), rule);
	assert.equal(matchingBashRule("hello", rules), rule);
	assert.deepEqual(storedBashRule(rule), { source: "^hello$" });
});

test("structured deny entries and mixed rule formats are rejected", () => {
	assert.throws(() => compileStoredBashRule({ argumentPattern: {} }, "session", "deny"), /only supported in allow/);
	assert.throws(() => compileStoredBashRule({ argumentPattern: {}, source: "safe" }, "session", "allow"), /both source and argumentPattern/);
	const loaded = compileStoredBashRules([null, { argumentPattern: {} }, "^deny$"], "session", "deny", "test");
	assert.equal(loaded.rules.length, 1);
	assert.equal(loaded.errors.length, 2);
	assert.match(loaded.errors[1], /rule #2: structured argument rules/);
});

test("persistent removal uses zero-based visible indices and preserves invalid entries", async () => {
	const root = await mkdtemp(join(tmpdir(), "guard-rule-persistence-"));
	try {
		const path = join(root, ".pi", "tool-guard.json");
		await mkdir(join(root, ".pi"));
		const invalid = { argumentPattern: {} };
		await writeFile(path, JSON.stringify({ bash: { allow: [invalid, "^first$", { source: "^second$", description: "keep" }] } }));
		const ctx = { cwd: root, isProjectTrusted: () => true };
		invalidateConfigCache();
		const loaded = await loadConfigs(ctx);
		assert.equal(loaded.directory.allowRules.length, 2);
		await removePersistentRule(ctx, loaded.directory, "allow", 0);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).bash.allow, [invalid, { source: "^second$", description: "keep" }]);
		await assert.rejects(addPersistentRule(ctx, "directory", "deny", {} as never), /only supported in allow/);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).bash.deny ?? [], []);
	} finally {
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	}
});
