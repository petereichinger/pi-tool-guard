import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { invocation } from "./fixtures/bash-rules.ts";
import { loadSessionRules } from "../extensions/tool-guard/session-rules.ts";
import type { BashArgumentPattern } from "../extensions/tool-guard/bash-argument-rules.ts";
import type { BashRule, BashRuleScope, StoredBashRule } from "../extensions/tool-guard/types.ts";

const root = await mkdtemp(join(tmpdir(), "guard-update-rule-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const { invalidateConfigCache, loadConfigs, updateBashAllowRule } = await import("../extensions/tool-guard/config-store.ts");
const { compileStoredBashRule, storedBashRule } = await import("../extensions/tool-guard/rule-utils.ts");
const scopes: BashRuleScope[] = ["session", "directory", "repo", "global"];
const previousPattern: BashArgumentPattern = { executable: "review-tool", arguments: [{ kind: "regex", source: "123" }] };
const pattern: BashArgumentPattern = { executable: "review-tool", arguments: [{ kind: "number" }] };
const original = { argumentPattern: previousPattern, description: "Keep description", extra: { owner: "test", nested: [1, true] } };
const updated = { ...original, argumentPattern: pattern };
const beforeRule = invocation("before");
const afterRule = invocation("after");
const otherRule = invocation("other");
let fixtureId = 0;

async function fixture(source: BashRuleScope, entries: StoredBashRule[] = [original]) {
	const cwd = join(root, `project-${fixtureId++}`);
	const paths = {
		directory: join(cwd, ".pi", "tool-guard.json"),
		repo: join(cwd, ".git", "pi-tool-guard.json"),
		global: join(root, "agent", "extensions", "tool-guard.json"),
	};
	const config = (allow: StoredBashRule[]) => ({
		version: 1, extraConfig: { preserve: true }, bash: { allow, deny: [invocation("blocked")] },
		write: { allowDirectories: ["/keep"] }, git: { denyTargets: [{ gitDir: "/keep/repo.git" }] },
	});
	for (const [scope, path] of Object.entries(paths)) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify(config(scope === source ? [beforeRule, ...entries, afterRule] : [otherRule])));
	}
	const ctx = { cwd, isProjectTrusted: () => true };
	invalidateConfigCache();
	const loaded = await loadConfigs(ctx);
	const sessionRules: BashRule[] = loadSessionRules({ sessionManager: { getEntries: () => [{
		type: "custom", customType: "tool-guard-session-rules",
		data: { bash: { allow: source === "session" ? [beforeRule, ...entries, afterRule] : [otherRule] } },
	}] } }).allowRules;
	const rule = source === "session" ? sessionRules[1] : loaded[source]!.allowRules[1];
	const events: StoredBashRule[][] = [];
	const changed = () => { events.push(sessionRules.map(storedBashRule)); };
	const allow = async (scope: BashRuleScope): Promise<StoredBashRule[]> => scope === "session"
		? sessionRules.map(storedBashRule) : JSON.parse(await readFile(paths[scope], "utf8")).bash.allow;
	const snapshot = async () => ({
		session: await allow("session"),
		files: await Promise.all(Object.values(paths).map(async (path) => {
			const value = await readFile(path, "utf8");
			try { return JSON.parse(value); } catch { return value; }
		})),
	});
	return { ctx, paths, sessionRules, rule, changed, events, allow, snapshot, config };
}

test.after(async () => {
	invalidateConfigCache();
	await rm(root, { recursive: true, force: true });
});

for (const scope of scopes) {
	test(`updates ${scope} in place without losing metadata or other rules`, async () => {
		const f = await fixture(scope);
		const untouchedSession = f.sessionRules[0];
		await updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed);
		for (const current of scopes) {
			const expected = current === scope ? [beforeRule, updated, afterRule] : [otherRule];
			assert.deepEqual(await f.allow(current), expected);
			if (current !== "session") assert.deepEqual(JSON.parse(await readFile(f.paths[current], "utf8")), f.config(expected));
		}
		assert.equal(f.sessionRules[0], untouchedSession);
		assert.equal(f.events.length, scope === "session" ? 1 : 0);
		const reloaded = scope === "session" ? f.sessionRules : (await loadConfigs(f.ctx))[scope]!.allowRules;
		const result = reloaded.find((rule) => rule.argumentPattern !== undefined)!;
		assert.equal(result.scope, scope);
		assert.deepEqual(storedBashRule(result), updated);
	});
}

for (const scope of scopes) {
	test(`rejects missing, changed, and non-unique ${scope} sources without mutation`, async () => {
		for (const entries of [[], [{ ...original, description: "changed" }], [original, original]]) {
			const f = await fixture(scope, entries);
			const stale = compileStoredBashRule(original, scope, "allow");
			const before = await f.snapshot();
			await assert.rejects(updateBashAllowRule(f.ctx, stale, pattern, f.sessionRules, f.changed), /no longer exists or has changed, or is not unique/);
			assert.deepEqual(await f.snapshot(), before);
			assert.deepEqual(f.events, []);
		}
	});

	test(`rejects a duplicate in the same ${scope} scope`, async () => {
		const f = await fixture(scope, [original, updated]);
		const before = await f.snapshot();
		await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed), /already contains/);
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("updates exact invocation rules to argument rules without retaining the invocation", async () => {
	for (const scope of scopes) {
		const entry = { ...invocation("review-tool", "123"), description: "Keep" };
		const f = await fixture(scope, [entry]);
		await updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed);
		assert.deepEqual((await f.allow(scope))[1], { argumentPattern: pattern, description: "Keep" });
	}
});

test("legacy session rules stay outside the normal rule-update list with metadata intact", () => {
	for (const entry of ["^review-tool 123$", { source: "^review-tool 123$", description: "Keep", extra: [1, 2] }]) {
		const loaded = loadSessionRules({ sessionManager: { getEntries: () => [{
			type: "custom", customType: "tool-guard-session-rules", data: { bash: { allow: [entry] } },
		}] } });
		assert.deepEqual(loaded.allowRules, []);
		assert.deepEqual(loaded.legacyBashRules?.map(({ entry }) => entry), [entry]);
	}
});

test("rejects invalid patterns, deny rules, and untrusted or unavailable scopes", async () => {
	const f = await fixture("directory");
	const before = await f.snapshot();
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, {} as BashArgumentPattern, f.sessionRules, f.changed), /Invalid Bash argument pattern/);
	await assert.rejects(updateBashAllowRule(f.ctx, compileStoredBashRule(invocation("blocked"), "directory", "deny"), pattern, f.sessionRules, f.changed), /Only Bash allow/);
	await assert.rejects(updateBashAllowRule({ ...f.ctx, isProjectTrusted: () => false }, f.rule, pattern, f.sessionRules, f.changed), /untrusted project/);
	const repo = await fixture("repo");
	await rm(join(repo.ctx.cwd, ".git"), { recursive: true });
	await assert.rejects(updateBashAllowRule(repo.ctx, repo.rule, pattern, repo.sessionRules, repo.changed), /repo scope is unavailable/);
	assert.deepEqual(await f.snapshot(), before);
});

test("refuses a malformed source config without overwriting it", async () => {
	const f = await fixture("directory");
	await writeFile(f.paths.directory, "{invalid");
	const before = await f.snapshot();
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed), /failed to parse JSON/);
	assert.deepEqual(await f.snapshot(), before);
});

function interceptRename(t: any, intercept: (destination: string) => Promise<void> | void) {
	const rename = fs.rename;
	t.mock.method(fs, "rename", async (source: string, destination: string) => {
		await intercept(destination);
		return rename(source, destination);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test("restores a same-scope session update when its persistence callback fails", async () => {
	const f = await fixture("session");
	const before = await f.snapshot();
	let calls = 0;
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, () => {
		if (calls++ === 0) throw new Error("session save failed");
	}), /session save failed/);
	assert.deepEqual(await f.snapshot(), before);
	assert.equal(calls, 2);
});

for (const scope of ["directory", "repo", "global"] as const) {
	test(`leaves a same-scope ${scope} rule unchanged when saving fails`, async (t) => {
		const f = await fixture(scope);
		const before = await f.snapshot();
		interceptRename(t, () => { throw new Error("update save failed"); });
		await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed), /update save failed/);
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("updates a legacy allow list without restoring its old entry", async () => {
	const f = await fixture("directory");
	await writeFile(f.paths.directory, JSON.stringify({ bashAllowRules: [original], extraConfig: { preserve: true } }));
	invalidateConfigCache();
	const rule = (await loadConfigs(f.ctx)).directory.allowRules[0];
	await updateBashAllowRule(f.ctx, rule, pattern, f.sessionRules, f.changed);
	assert.deepEqual((await loadConfigs(f.ctx)).directory.allowRules.map(storedBashRule), [updated]);
	const saved = JSON.parse(await readFile(f.paths.directory, "utf8"));
	assert.deepEqual(saved.bash.allow, [updated]);
});

test("preserves invalid and unrelated entries during an update", async () => {
	const invalid = { argumentPattern: {} };
	const f = await fixture("directory", [original, invalid]);
	await updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, f.changed);
	assert.deepEqual(await f.allow("directory"), [beforeRule, updated, invalid, afterRule]);
});

test("reports session rollback failure explicitly", async () => {
	const f = await fixture("session");
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, f.sessionRules, () => {
		throw new Error("session storage unavailable");
	}), (error: any) => {
		assert.ok(error instanceof AggregateError);
		assert.match(error.message, /rollback failed/);
		assert.equal(error.errors.length, 2);
		return true;
	});
	assert.deepEqual(await f.allow("session"), [beforeRule, original, afterRule]);
});
