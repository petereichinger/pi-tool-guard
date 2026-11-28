import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SESSION_RULES_ENTRY_TYPE } from "../extensions/tool-guard/constants.ts";
import { addPersistentWritePathRule, invalidateConfigCache, loadConfigs, removePersistentRule } from "../extensions/tool-guard/config-store.ts";
import { loadSessionRules, persistedSessionRules } from "../extensions/tool-guard/session-rules.ts";
import { compileWritePathRule, exactWriteGlob, exactWriteRegex, matchesWritePathRule } from "../extensions/tool-guard/write-path-rules.ts";

function matches(kind: "exact" | "glob" | "regex", pattern: string, target: string): boolean {
	return matchesWritePathRule(compileWritePathRule({ kind, pattern }, "session"), target);
}

function session(data: unknown) {
	return loadSessionRules({ sessionManager: { getEntries: () => [{ type: "custom", customType: SESSION_RULES_ENTRY_TYPE, data }] } });
}

test("exact paths and regexes match the full path, case-sensitively", () => {
	assert.equal(matches("exact", "/tmp/file", "/tmp/file"), true);
	for (const target of ["/tmp/File", "/tmp/file/child", "/prefix/tmp/file", "/tmp/file\n"]) {
		assert.equal(matches("exact", "/tmp/file", target), false);
		assert.equal(matches("regex", "/tmp/(?:file|other)", target), false);
	}
	assert.equal(matches("regex", "/tmp/(?:file|other)", "/tmp/other"), true);
	assert.equal(matches("regex", "/tmp/file$", "/tmp/file\n"), false);
	assert.equal(matches("regex", "/one|/two", "/prefix/two"), false);
	assert.equal(matches("regex", "/one|/two", "/two/child"), false);
});

test("glob stars and questions respect separators and globstar includes zero directories", () => {
	assert.equal(matches("glob", "/tmp/*.txt", "/tmp/a.txt"), true);
	assert.equal(matches("glob", "/tmp/*.txt", "/tmp/deep/a.txt"), false);
	assert.equal(matches("glob", "/tmp/?.txt", "/tmp/a.txt"), true);
	assert.equal(matches("glob", "/tmp/?.txt", "/tmp/ab.txt"), false);
	assert.equal(matches("glob", "/tmp/?.txt", "/tmp//.txt"), false);
	assert.equal(matches("glob", "/tmp/?.txt", "/tmp/😀.txt"), true);
	for (const target of ["/tmp/a.txt", "/tmp/one/a.txt", "/tmp/one/two/a.txt"]) {
		assert.equal(matches("glob", "/tmp/**/*.txt", target), true);
	}
	assert.equal(matches("glob", "/tmp/**", "/tmp/one/two"), true);
	assert.equal(matches("glob", "/tmp/**/*.txt", "/tmp2/a.txt"), false);
	assert.equal(matches("glob", "/tmp/{a,b}[0].txt", "/tmp/{a,b}[0].txt"), true);
	assert.equal(matches("glob", "/tmp/$HOME/~", "/tmp/$HOME/~"), true);
	assert.equal(matches("glob", "C:/Temp/**/*.txt", "C:/Temp/a.txt"), true);
	assert.equal(matches("glob", "C:/Temp/**/*.txt", "c:/temp/a.txt"), false);
});

test("prefills escape literal metacharacters without widening access", () => {
	const targets = ["/tmp/a*?[b]{c}.(d)+$^|file", "/tmp/a\nfile"];
	if (process.platform !== "win32") targets.push("/tmp/a\\*file");
	for (const target of targets) {
		for (const [kind, pattern] of [["glob", exactWriteGlob(target)], ["regex", exactWriteRegex(target)]] as const) {
			assert.equal(matches(kind, pattern, target), true);
			assert.equal(matches(kind, pattern, `${target}/child`), false);
			assert.equal(matches(kind, pattern, `${target}\n`), false);
			assert.equal(matches(kind, pattern, target.replace("*?", "ab")), !target.includes("*?"));
		}
	}
});

test("invalid rule shapes, relative paths, globs and regexes are rejected", () => {
	for (const entry of [null, [], "/tmp/file", {}, { kind: "bad", pattern: "/tmp/file" },
		{ kind: "exact", pattern: "relative" }, { kind: "glob", pattern: "relative/*" },
		{ kind: "glob", pattern: "/tmp/escape\\" }, { kind: "regex", pattern: "[" },
		{ kind: "regex", pattern: "/tmp/file)|(?:.*" }, { kind: "regex", pattern: "" }, { kind: "regex", pattern: "\0" }]) {
		assert.throws(() => compileWritePathRule(entry, "session"));
	}
});

test("session path rules roundtrip separately from legacy directory rules", () => {
	const stored = [{ kind: "glob", pattern: "/tmp/**/*.txt" }, { kind: "regex", pattern: "/outside/file" }];
	const loaded = session({ write: { allowDirectories: ["/legacy"], allowPaths: [null, ...stored] } });
	assert.equal(loaded.errors.length, 1);
	assert.deepEqual(loaded.writeAllowDirectories, ["/legacy"]);
	assert.equal(loaded.writeAllowPaths?.length, 2);
	assert.ok(loaded.writeAllowPaths?.every((rule) => rule.scope === "session"));
	const saved = persistedSessionRules([], [], loaded.writeAllowDirectories, [], loaded.writeAllowPaths);
	assert.deepEqual(saved.write, { allowDirectories: [{ path: "/legacy" }], allowPaths: stored });
	assert.deepEqual(session(saved).errors, []);
	assert.equal(session({ write: { allowPaths: "invalid" } }).errors.length, 1);
	assert.deepEqual(loadSessionRules({ sessionManager: { getEntries: () => [] } }).writeAllowPaths, []);
});

test("persistent rules preserve config, trust boundaries and guarded visible-index removal", async () => {
	const root = await mkdtemp(join(tmpdir(), "guard-write-paths-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const cwd = join(root, "project");
		const path = join(cwd, ".pi", "tool-guard.json");
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await mkdir(join(cwd, ".git"));
		const invalid = { kind: "unknown", pattern: "/bad" };
		const first = { kind: "exact" as const, pattern: "/first" };
		const second = { kind: "glob" as const, pattern: "/second/**" };
		await writeFile(path, JSON.stringify({
			metadata: { keep: true }, bash: { allow: ["^keep$"] },
			write: { allowDirectories: ["/legacy"], allowPaths: [invalid, first] },
		}));
		const ctx = { cwd, isProjectTrusted: () => true };
		await addPersistentWritePathRule(ctx, "directory", second);
		await addPersistentWritePathRule(ctx, "repo", { kind: "exact", pattern: "/repo" });
		await addPersistentWritePathRule(ctx, "global", { kind: "exact", pattern: "/global" });
		const loaded = await loadConfigs(ctx);
		assert.deepEqual(loaded.writeAllowPaths?.map((rule) => rule.scope), ["directory", "directory", "repo", "global"]);
		assert.equal(loaded.directory.errors.length, 1);
		await removePersistentRule(ctx, loaded.directory, "write-path", 0);
		const saved = JSON.parse(await readFile(path, "utf8"));
		assert.deepEqual(saved.write, { allowDirectories: ["/legacy"], allowPaths: [invalid, second] });
		assert.deepEqual(saved.metadata, { keep: true });
		assert.deepEqual(saved.bash.allow, ["^keep$"]);
		await assert.rejects(removePersistentRule(ctx, loaded.directory, "write-path", 0), /rules changed/);
		invalidateConfigCache();
		const untrusted = await loadConfigs({ cwd, isProjectTrusted: () => false });
		assert.deepEqual(untrusted.writeAllowPaths?.map((rule) => rule.scope), ["global"]);
		await assert.rejects(addPersistentWritePathRule({ cwd, isProjectTrusted: () => false }, "directory", first), /untrusted/);
		await assert.rejects(addPersistentWritePathRule(ctx, "directory", { kind: "regex", pattern: "[" }));
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")).write.allowPaths, [invalid, second]);

		saved.write.allowPaths = "malformed";
		await writeFile(path, JSON.stringify(saved));
		invalidateConfigCache();
		const malformed = await loadConfigs(ctx);
		assert.match(malformed.directory.errors.join("\n"), /allowPaths must be an array/);
		await assert.rejects(addPersistentWritePathRule(ctx, "directory", first), /allowPaths must be an array/);
		assert.equal(JSON.parse(await readFile(path, "utf8")).write.allowPaths, "malformed");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		invalidateConfigCache();
		await rm(root, { recursive: true, force: true });
	}
});
