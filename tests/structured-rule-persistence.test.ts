import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { confirmShell } from "../extensions/tool-guard/bash-confirm.ts";
import { createBashArgumentPattern, parseBashArgumentCommand } from "../extensions/tool-guard/bash-argument-rules.ts";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { compileStoredBashRule, compileStoredBashRules, formatBashRule, matchingBashRule, storedBashRule } from "../extensions/tool-guard/rule-utils.ts";
import { legacyBashWarnings } from "../extensions/tool-guard/permission-config.ts";
import { loadSessionRules, persistedSessionRules } from "../extensions/tool-guard/session-rules.ts";
import { addPersistentRule, removePersistentRule, invalidateConfigCache, loadConfigs } from "../extensions/tool-guard/config-store.ts";
import { invocation } from "./fixtures/bash-rules.ts";

function session(config: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data: config }] } });
}

test("legacy string and object rules stay inactive and preserve their stored shape", () => {
	const allow = ["^old$", { source: "^new$", description: "documented", extra: "preserved" }];
	const deny = [{ source: "^blocked$", description: "denied" }];
	const loaded = session({ bash: { allow, deny } });
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual(loaded.allowRules, []);
	assert.deepEqual(loaded.denyRules, []);
	assert.deepEqual(persistedSessionRules(loaded.allowRules, loaded.denyRules, [], [], [], loaded.legacyBashRules).bash, { allow, deny });
	assert.deepEqual(loaded.legacyBashRules?.map(({ list, index }) => [list, index]), [["allow", 0], ["allow", 1], ["deny", 0]]);
});

test("old tool-specific sets stay inactive and are preserved across saves", async () => {
	const entry = { description: "old fields", argumentPattern: { executable: "gh", arguments: [
		{ kind: "exact", raw: "pr" }, { kind: "exact", raw: "list" }, { kind: "exact", raw: "--json" },
		{ kind: "set", syntax: "csv-fields", values: ["title", "state"] },
	] } };
	assert.throws(() => compileStoredBashRule(entry, "session", "allow"), /argument-set rules are unsupported/);
	const loaded = session({ bash: { allow: [entry, invocation("other")] } });
	assert.match(legacyBashWarnings("session", loaded.legacyBashRules)[0], /unsupported tool-specific Bash argument-set rule/);
	assert.deepEqual(persistedSessionRules(loaded.allowRules, [], [], [], [], loaded.legacyBashRules).bash?.allow, [entry, invocation("other")]);
	const command = "gh pr list --json state,title";
	const root = await mkdtemp(join(tmpdir(), "guard-legacy-set-"));
	try {
		const path = join(root, ".pi", "tool-guard.json");
		await mkdir(join(root, ".pi"));
		await writeFile(path, JSON.stringify({ bash: { allow: [entry] } }));
		const ctx = { cwd: root, hasUI: false, isProjectTrusted: () => true };
		const config = await loadConfigs(ctx);
		assert.deepEqual(config.directory.legacyBashRules?.map(({ entry }) => entry), [entry]);
		assert.equal((await confirmShell(ctx, command, loaded.allowRules, [], config))?.block, true);
		await addPersistentRule(ctx, "directory", "allow", invocation("other"));
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).bash.allow, [entry, invocation("other")]);
	} finally {
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	}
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
	assert.equal(matchingBashRule(loaded.allowRules), undefined);
	assert.equal(matchingBashRule(loaded.allowRules, () => variant), loaded.allowRules[0]);
	assert.match(formatBashRule(loaded.allowRules[0]), /gh run view <regex .*--run-id=/);
});

test("exact invocation rules roundtrip and match parsed arguments rather than command text", async () => {
	const entry = invocation("hello", "two words");
	for (const list of ["allow", "deny"] as const) {
		const rule = compileStoredBashRule(entry, "session", list);
		assert.deepEqual(storedBashRule(rule), entry);
		const analysis = await analyzeBash('hello "two words"', process.cwd());
		const facts = analysis.commands[0].cliFacts;
		assert.ok(facts);
		assert.equal(matchingBashRule([rule]), undefined);
		assert.equal(matchingBashRule([rule], undefined, facts), rule);
		assert.equal(matchingBashRule([rule], undefined, { ...facts, argv: ["two", "words"] }), undefined);
	}
});

test("argument denies and mixed legacy formats are rejected; legacy entries do not compile", () => {
	assert.throws(() => compileStoredBashRule({ argumentPattern: {} }, "session", "deny"), /only supported in allow/);
	assert.throws(() => compileStoredBashRule({ argumentPattern: {}, source: "safe" }, "session", "allow"), /Full-command regex rules are unsupported/);
	assert.throws(() => compileStoredBashRule("^hello$", "session", "allow"), /Full-command regex rules are unsupported/);
	const loaded = compileStoredBashRules([null, { argumentPattern: {} }, "^deny$", invocation("deny")], "session", "deny", "test");
	assert.equal(loaded.rules.length, 1);
	assert.equal(loaded.errors.length, 2);
	assert.match(loaded.errors[1], /rule #2: .*only supported in allow/);
});

test("persistent removal uses visible indices and preserves invalid and legacy entries", async () => {
	const root = await mkdtemp(join(tmpdir(), "guard-rule-persistence-"));
	try {
		const path = join(root, ".pi", "tool-guard.json");
		await mkdir(join(root, ".pi"));
		const invalid = { argumentPattern: {} };
		const legacy = { source: "^old$", description: "migration required" };
		const second = { ...invocation("second"), description: "keep" };
		await writeFile(path, JSON.stringify({ bash: { allow: [invalid, legacy, invocation("first"), second] } }));
		const ctx = { cwd: root, isProjectTrusted: () => true };
		invalidateConfigCache();
		const loaded = await loadConfigs(ctx);
		assert.equal(loaded.directory.allowRules.length, 2);
		await removePersistentRule(ctx, loaded.directory, "allow", 0);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).bash.allow, [invalid, legacy, second]);
		await assert.rejects(addPersistentRule(ctx, "directory", "deny", {} as never), /only supported in allow/);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).bash.deny ?? [], []);
	} finally {
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	}
});

test("only remaining legacy denies block Bash while legacy allows stay inactive", async () => {
	const root = await mkdtemp(join(tmpdir(), "guard-legacy-policy-"));
	try {
		const ctx = { cwd: root, hasUI: false, isProjectTrusted: () => true };
		const config = await loadConfigs(ctx);
		const allow = session({ bash: { allow: ["^custom-tool$"] } });
		const deny = session({ bash: { deny: ["^unrelated-command$"] } });
		const check = (command: string, rules: typeof allow) => confirmShell(ctx, command, [], [], config,
			undefined, undefined, undefined, undefined, [], undefined, undefined, undefined, { legacySessionRules: rules.legacyBashRules });
		assert.equal(await check("pwd", allow), undefined);
		assert.match((await check("custom-tool", allow))?.reason ?? "", /no UI/);
		for (const command of ["pwd", "custom-tool", "assignment=literal"]) {
			assert.match((await check(command, deny))?.reason ?? "", /blocked by unsupported full-command regex denies \(session\)/, command);
		}
	} finally {
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	}
});
