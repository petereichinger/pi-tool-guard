import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs, { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

for (const source of scopes) {
	for (const destination of scopes) {
		test(`updates ${source} -> ${destination} without losing metadata or other rules`, async () => {
			const f = await fixture(source);
			const untouchedSession = f.sessionRules[0];
			await updateBashAllowRule(f.ctx, f.rule, pattern, destination, f.sessionRules, f.changed);
			for (const scope of scopes) {
				const expected = source === destination && scope === source ? [beforeRule, updated, afterRule]
					: scope === source ? [beforeRule, afterRule]
						: scope === destination ? [otherRule, updated] : [otherRule];
				assert.deepEqual(await f.allow(scope), expected);
				if (scope !== "session") assert.deepEqual(JSON.parse(await readFile(f.paths[scope], "utf8")), f.config(expected));
			}
			assert.equal(f.sessionRules[0], untouchedSession);
			assert.equal(f.events.length, source === "session" || destination === "session" ? 1 : 0);
			const reloaded = destination === "session" ? f.sessionRules : (await loadConfigs(f.ctx))[destination]!.allowRules;
			const result = reloaded.find((rule) => rule.argumentPattern !== undefined)!;
			assert.equal(result.scope, destination);
			assert.deepEqual(storedBashRule(result), updated);
		});
	}
}

for (const scope of scopes) {
	test(`rejects missing, changed, and non-unique ${scope} sources without mutation`, async () => {
		for (const entries of [[], [{ ...original, description: "changed" }], [original, original]]) {
			const f = await fixture(scope, entries);
			const stale = compileStoredBashRule(original, scope, "allow");
			const before = await f.snapshot();
			await assert.rejects(updateBashAllowRule(f.ctx, stale, pattern, "directory", f.sessionRules, f.changed), /no longer exists or has changed, or is not unique/);
			assert.deepEqual(await f.snapshot(), before);
			assert.deepEqual(f.events, []);
		}
	});

	test(`does not overwrite an existing ${scope} destination rule with different metadata`, async () => {
		const source = scope === "session" ? "directory" : "session";
		const f = await fixture(source);
		const duplicate = { argumentPattern: pattern, description: "Destination metadata wins", extra: 99 };
		if (scope === "session") f.sessionRules.push(compileStoredBashRule(duplicate, "session", "allow"));
		else await writeFile(f.paths[scope], JSON.stringify(f.config([otherRule, duplicate])));
		const before = await f.snapshot();
		await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, scope, f.sessionRules, f.changed), /already contains/);
		assert.deepEqual(await f.snapshot(), before);
		assert.deepEqual(f.events, []);
	});

	test(`rejects a duplicate in the same ${scope} scope`, async () => {
		const f = await fixture(scope, [original, updated]);
		const before = await f.snapshot();
		await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, scope, f.sessionRules, f.changed), /already contains/);
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("updates exact invocation rules to argument rules without retaining the invocation", async () => {
	for (const scope of scopes) {
		const entry = { ...invocation("review-tool", "123"), description: "Keep" };
		const f = await fixture(scope, [entry]);
		await updateBashAllowRule(f.ctx, f.rule, pattern, scope, f.sessionRules, f.changed);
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

test("rejects invalid patterns, deny rules, unavailable and untrusted destinations before removing the source", async () => {
	const f = await fixture("session");
	const before = await f.snapshot();
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, {} as BashArgumentPattern, "directory", f.sessionRules, f.changed), /Invalid Bash argument pattern/);
	await assert.rejects(updateBashAllowRule(f.ctx, compileStoredBashRule(invocation("blocked"), "session", "deny"), pattern, "directory", f.sessionRules, f.changed), /Only Bash allow/);
	await assert.rejects(updateBashAllowRule({ ...f.ctx, isProjectTrusted: () => false }, f.rule, pattern, "directory", f.sessionRules, f.changed), /untrusted project/);
	await rm(join(f.ctx.cwd, ".git"), { recursive: true });
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "repo", f.sessionRules, f.changed), /repo scope is unavailable/);
	assert.deepEqual(await f.allow("session"), before.session);
	assert.deepEqual(f.events, []);
});

test("refuses malformed destination configs without deleting the source or overwriting the config", async () => {
	const f = await fixture("directory");
	await writeFile(f.paths.repo, "{invalid");
	const before = await f.snapshot();
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "repo", f.sessionRules, f.changed), /failed to parse JSON/);
	assert.deepEqual(await f.snapshot(), before);
});

for (const alias of ["symlink", "hardlink", "parent-symlink"] as const) {
	test(`refuses cross-scope moves between ${alias} aliases of the same config`, async (t) => {
		const f = await fixture("directory");
		await rm(f.paths.global);
		try {
			if (alias === "parent-symlink") {
				await rm(dirname(f.paths.global), { recursive: true });
				await symlink(dirname(f.paths.directory), dirname(f.paths.global), "junction");
			} else if (alias === "symlink") await symlink(f.paths.directory, f.paths.global);
			else await link(f.paths.directory, f.paths.global);
		} catch (error: any) {
			if (error.code !== "EPERM" && error.code !== "ENOTSUP") throw error;
			t.skip(`File aliases unavailable: ${error.code}`);
			return;
		}
		try {
			const before = await f.snapshot();
			await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "global", f.sessionRules, f.changed), /same config file/);
			assert.deepEqual(await f.snapshot(), before);
		} finally {
			if (alias === "parent-symlink") await rm(dirname(f.paths.global));
			else await rm(f.paths.global);
		}
	});
}

function interceptRename(t: any, intercept: (destination: string) => Promise<void> | void) {
	const rename = fs.rename;
	t.mock.method(fs, "rename", async (source: string, destination: string) => {
		await intercept(destination);
		return rename(source, destination);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test("does not save a destination when persistent source removal fails", async (t) => {
	const f = await fixture("directory");
	const before = await f.snapshot();
	const writes: string[] = [];
	interceptRename(t, (path) => {
		writes.push(path);
		if (path === f.paths.directory) throw new Error("source removal failed");
	});
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "repo", f.sessionRules, f.changed), /source removal failed/);
	assert.deepEqual(writes, [f.paths.directory]);
	assert.deepEqual(await f.snapshot(), before);
});

for (const source of scopes) {
	for (const destination of scopes.filter((scope) => scope !== source)) {
		test(`restores ${source} when saving ${destination} fails, after removing the source first`, async (t) => {
			const f = await fixture(source);
			const before = await f.snapshot();
			let destinationAttempted = false;
			const failDestination = async () => {
				assert.deepEqual(await f.allow(source), [beforeRule, afterRule]);
				destinationAttempted = true;
				throw new Error("destination save failed");
			};
			let sessionCalls = 0;
			const changed = () => {
				f.changed();
				if (destination === "session" && sessionCalls++ === 0) {
					assert.deepEqual(JSON.parse(readFileSync(f.paths[source as Exclude<BashRuleScope, "session">], "utf8")).bash.allow, [beforeRule, afterRule]);
					destinationAttempted = true;
					throw new Error("destination save failed");
				}
			};
			if (destination !== "session") interceptRename(t, async (path) => {
				if (path === f.paths[destination]) await failDestination();
			});
			await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, destination, f.sessionRules, changed), /destination save failed/);
			assert.equal(destinationAttempted, true);
			assert.deepEqual(await f.snapshot(), before);
			if (destination === "session") assert.equal(sessionCalls, 2);
		});
	}
}

test("restores a same-scope session update when its persistence callback fails", async () => {
	const f = await fixture("session");
	const before = await f.snapshot();
	let calls = 0;
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "session", f.sessionRules, () => {
		if (calls++ === 0) throw new Error("session save failed");
	}), /session save failed/);
	assert.deepEqual(await f.snapshot(), before);
	assert.equal(calls, 2);
});

test("does not save a destination when session source persistence fails", async () => {
	const f = await fixture("session");
	const before = await f.snapshot();
	let calls = 0;
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "directory", f.sessionRules, () => {
		if (calls++ === 0) throw new Error("session removal failed");
	}), /session removal failed/);
	assert.deepEqual(await f.snapshot(), before);
});

test("reports persistent rollback failure explicitly and leaves the source removed", async (t) => {
	const f = await fixture("directory");
	let sourceWrites = 0;
	interceptRename(t, (path) => {
		if (path === f.paths.directory && sourceWrites++ > 0) throw new Error("restore failed");
		if (path === f.paths.repo) throw new Error("destination failed");
	});
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "repo", f.sessionRules, f.changed), (error: any) => {
		assert.ok(error instanceof AggregateError);
		assert.match(error.message, /rollback failed to restore/);
		assert.deepEqual(error.errors.map((cause: Error) => cause.message), ["destination failed", "restore failed"]);
		return true;
	});
	assert.deepEqual(await f.allow("directory"), [beforeRule, afterRule]);
	assert.deepEqual(await f.allow("repo"), [otherRule]);
});

for (const scope of ["directory", "repo", "global"] as const) {
	test(`leaves a same-scope ${scope} rule unchanged when saving fails`, async (t) => {
		const f = await fixture(scope);
		const before = await f.snapshot();
		interceptRename(t, () => { throw new Error("update save failed"); });
		await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, scope, f.sessionRules, f.changed), /update save failed/);
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("keeps a legacy allow list empty after moving its last rule out", async () => {
	const f = await fixture("directory");
	await writeFile(f.paths.directory, JSON.stringify({ bashAllowRules: [original], extraConfig: { preserve: true } }));
	invalidateConfigCache();
	const rule = (await loadConfigs(f.ctx)).directory.allowRules[0];
	await updateBashAllowRule(f.ctx, rule, pattern, "session", f.sessionRules, f.changed);
	const loaded = await loadConfigs(f.ctx);
	assert.deepEqual(loaded.directory.allowRules, []);
	const saved = JSON.parse(await readFile(f.paths.directory, "utf8"));
	assert.equal(saved.bashAllowRules, undefined);
	assert.deepEqual(saved.bash.allow, []);
	assert.deepEqual((await f.allow("session"))[1], updated);
});

test("preserves invalid and unrelated source entries during a move", async () => {
	const invalid = { argumentPattern: {} };
	const f = await fixture("directory", [original, invalid]);
	await updateBashAllowRule(f.ctx, f.rule, pattern, "repo", f.sessionRules, f.changed);
	assert.deepEqual(await f.allow("directory"), [beforeRule, invalid, afterRule]);
	assert.deepEqual(await f.allow("repo"), [otherRule, updated]);
});

test("reports failure to restore a session source after a destination failure", async (t) => {
	const f = await fixture("session");
	interceptRename(t, (path) => {
		if (path === f.paths.directory) throw new Error("destination save failed");
	});
	let calls = 0;
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "directory", f.sessionRules, () => {
		if (++calls === 2) throw new Error("session restore failed");
	}), (error: any) => {
		assert.ok(error instanceof AggregateError);
		assert.match(error.message, /rollback failed to restore/);
		assert.deepEqual(error.errors.map((cause: Error) => cause.message), ["destination save failed", "session restore failed"]);
		return true;
	});
	assert.deepEqual(await f.allow("session"), [beforeRule, afterRule]);
	assert.deepEqual(await f.allow("directory"), [otherRule]);
});

test("reports session rollback failure explicitly", async () => {
	const f = await fixture("session");
	await assert.rejects(updateBashAllowRule(f.ctx, f.rule, pattern, "session", f.sessionRules, () => {
		throw new Error("session storage unavailable");
	}), (error: any) => {
		assert.ok(error instanceof AggregateError);
		assert.match(error.message, /rollback failed/);
		assert.equal(error.errors.length, 2);
		return true;
	});
	assert.deepEqual(await f.allow("session"), [beforeRule, original, afterRule]);
});
