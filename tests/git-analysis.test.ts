import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import { analyzeBash } from "../extensions/tool-guard/bash-analysis.ts";
import { analyzeGitInvocation } from "../extensions/tool-guard/git-analysis.ts";
import { bashCommandContexts } from "../extensions/tool-guard/bash-context.ts";
import { getBashParser } from "../extensions/tool-guard/tree-sitter.ts";

function freshNode(node: any): any {
	if (!node) return node;
	return {
		type: node.type, text: node.text, startIndex: node.startIndex, endIndex: node.endIndex,
		hasError: node.hasError, isNamed: node.isNamed,
		get parent() { return freshNode(node.parent); },
		get children() { return node.children.map(freshNode); },
		get namedChildren() { return node.namedChildren.map(freshNode); },
		childForFieldName: (field: string) => freshNode(node.childForFieldName(field)),
		childrenForFieldName: (field: string) => node.childrenForFieldName(field).map(freshNode),
		descendantsOfType: (type: string) => node.descendantsOfType(type).map(freshNode),
	};
}

async function analyze(command: string, cwd?: string, freshWrappers = false) {
	const { parser, error } = await getBashParser();
	assert.ok(parser, error);
	const tree = parser.parse(command);
	const commands = tree.rootNode.descendantsOfType("command");
	assert.ok(commands.length > 0);
	return analyzeGitInvocation(freshWrappers ? freshNode(commands[0]) : commands[0], cwd);
}

async function metadata(path: string, bare = false) {
	await mkdir(join(path, "objects"), { recursive: true });
	await mkdir(join(path, "refs"));
	await writeFile(join(path, "HEAD"), "ref: refs/heads/main\n");
	await writeFile(join(path, "config"), `[core]\n\tbare = ${bare}\n`);
}

async function fixture(t: any) {
	const root = await mkdtemp(join(tmpdir(), "tool-guard-git-"));
	const repo = join(root, "repo");
	await mkdir(repo);
	await metadata(join(repo, ".git"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const keys = ["HOME", "XDG_CONFIG_HOME", "TOOL_GUARD_TEST_TARGET", "REPO", "VALUE"];
	const inherited = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	t.after(() => {
		for (const key of keys) {
			if (inherited[key] === undefined) delete process.env[key];
			else process.env[key] = inherited[key];
		}
	});
	process.env.HOME = root.replaceAll("\\", "/");
	process.env.XDG_CONFIG_HOME = join(root, ".config");
	process.env.TOOL_GUARD_TEST_TARGET = repo.replaceAll("\\", "/");
	delete process.env.REPO;
	delete process.env.VALUE;
	return { root: await realpath(root), repo: await realpath(repo), gitDir: await realpath(join(repo, ".git")) };
}

const inheritedGitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")));
const inheritedHome = process.env.HOME;
const inheritedXdg = process.env.XDG_CONFIG_HOME;
for (const key of Object.keys(inheritedGitEnv)) delete process.env[key];
test.after(() => {
	Object.assign(process.env, inheritedGitEnv);
	if (inheritedHome === undefined) delete process.env.HOME;
	else process.env.HOME = inheritedHome;
	if (inheritedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = inheritedXdg;
});

test("Git target resolution does not depend on parser wrapper identity", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	for (const [command, normalized] of [
		["git -C repo diff --stat", "git diff --stat"],
		["git -C repo log -1 --oneline; git -C repo diff --stat", "git log -1 --oneline"],
		["GIT_DIR=repo/.git GIT_WORK_TREE=repo git --no-pager diff -- 'git' >output", "git --no-pager diff -- 'git' >output"],
	]) {
		assert.deepEqual(await analyze(command, root, true), {
			command: normalized, target: { gitDir, workTree: repo },
		}, command);
	}
});

test("cd contexts do not depend on parser wrapper identity", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	const { parser, error } = await getBashParser();
	assert.ok(parser, error);
	for (const command of ["cd repo && git diff --stat", "cd repo >output && git diff --stat"]) {
		const tree = parser.parse(command);
		const contexts = await bashCommandContexts(freshNode(tree.rootNode), root);
		const git = tree.rootNode.descendantsOfType("command").find((node: any) => node.text.startsWith("git "));
		assert.ok(git);
		assert.equal(contexts.get(git.startIndex)?.cwd, repo);
		assert.deepEqual(await analyzeGitInvocation(freshNode(git), contexts.get(git.startIndex)?.cwd), {
			command: "git diff --stat", target: { gitDir, workTree: repo },
		}, command);
	}
});

test("discovers metadata from a nested working directory", async (t) => {
	const { repo, gitDir } = await fixture(t);
	const nested = join(repo, "nested", "directory");
	await mkdir(nested, { recursive: true });
	assert.deepEqual(await analyze("git status --short", nested), {
		command: "git status --short", target: { gitDir, workTree: repo },
	});
});

test("resolves inherited home and simple variables in Git target arguments", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	for (const target of ["~/repo", "$HOME/repo", "${HOME}/repo", '"$HOME/repo"', '"${HOME}/repo"', "$TOOL_GUARD_TEST_TARGET", '"${TOOL_GUARD_TEST_TARGET}"']) {
		assert.deepEqual(await analyze(`git -C ${target} status`, root), {
			command: "git status", target: { gitDir, workTree: repo },
		}, target);
	}
	assert.deepEqual(await analyze('git --git-dir="${HOME}/repo/.git" --work-tree=$HOME/repo status', root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("requires quotes around expanded Git paths containing spaces", async (t) => {
	const { root } = await fixture(t);
	const repo = join(root, "some repo");
	await mkdir(repo);
	const gitDir = join(repo, ".git");
	await metadata(gitDir);
	process.env.TOOL_GUARD_TEST_TARGET = repo.replaceAll("\\", "/");
	assert.deepEqual(await analyze('git -C "$TOOL_GUARD_TEST_TARGET" status', root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
	const command = "git -C $TOOL_GUARD_TEST_TARGET status";
	const result = await analyze(command, root);
	assert.equal(result.command, command);
	assert.equal(result.target, undefined);
	assert.ok(result.error);
});

test("resolves inline Git target assignments using the inherited environment", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	for (const command of [
		"GIT_DIR=${HOME}/repo/.git GIT_WORK_TREE=$HOME/repo git status",
		'GIT_DIR="$HOME/repo/.git" GIT_WORK_TREE="${HOME}/repo" git status',
	]) {
		assert.deepEqual(await analyze(command, root), {
			command: "git status", target: { gitDir, workTree: repo },
		});
	}
	const otherHome = join(root, "other-home");
	await mkdir(otherHome);
	const prefix = `HOME='${otherHome.replaceAll("\\", "/")}'`;
	assert.deepEqual(await analyze(`${prefix} git -C "$HOME/repo" status`, root), {
		command: `${prefix} git status`, target: { gitDir, workTree: repo },
	});
	const otherRepo = join(otherHome, "repo");
	await mkdir(otherRepo);
	const otherGitDir = join(otherRepo, ".git");
	await metadata(otherGitDir);
	assert.deepEqual(await analyze(`${prefix} GIT_DIR=\${HOME}/repo/.git GIT_WORK_TREE=$HOME/repo git status`, root), {
		command: `${prefix} git status`, target: { gitDir: otherGitDir, workTree: otherRepo },
	});
});

test("resolves MSYS Git target paths on Windows", { skip: process.platform !== "win32" }, async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	const msys = (path: string) => path.replace(/^([a-zA-Z]):[\\/]/, (_match, drive) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/");
	for (const command of [
		`git -C '${msys(repo)}' status`,
		`git --git-dir='${msys(gitDir)}' --work-tree='${msys(repo)}' status`,
	]) {
		assert.deepEqual(await analyze(command, root), {
			command: "git status", target: { gitDir, workTree: repo },
		});
	}
});

test("normalizes repeated and attached -C options relative to each preceding directory", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await mkdir(join(repo, "nested"));
	assert.deepEqual(await analyze("git -C repo -Cnested -C '' --no-pager status --short", root), {
		command: "git --no-pager status --short", target: { gitDir, workTree: repo },
	});
});

test("resolves relative metadata and worktree options against the final -C directory", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	assert.deepEqual(await analyze("git --git-dir=.git --work-tree . -C repo status", root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("handles split and repeated target options with the last value taking precedence", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	assert.deepEqual(await analyze("git --git-dir missing --work-tree missing --git-dir repo/.git --work-tree=repo diff", root), {
		command: "git diff", target: { gitDir, workTree: repo },
	});
});

test("removes only target assignments and options, preserving operation arguments and redirects", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	assert.deepEqual(await analyze("FOO='keep me' GIT_DIR=repo/.git GIT_WORK_TREE=repo git --no-pager diff -- 'some file' >output", root), {
		command: "FOO='keep me' git --no-pager diff -- 'some file' >output", target: { gitDir, workTree: repo },
	});
});

test("inherits Git target environment variables and allows command-line overrides", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	process.env.GIT_DIR = "missing";
	process.env.GIT_WORK_TREE = "missing";
	t.after(() => {
		delete process.env.GIT_DIR;
		delete process.env.GIT_WORK_TREE;
	});
	assert.deepEqual(await analyze("GIT_DIR=repo/.git GIT_WORK_TREE=repo git status", root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
	process.env.GIT_DIR = "repo/.git";
	process.env.GIT_WORK_TREE = "repo";
	assert.deepEqual(await analyze("git status", root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
	assert.deepEqual(await analyze("git --git-dir=repo/.git --work-tree=repo status", root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("uses the effective current directory as worktree for an explicit non-bare gitDir", async (t) => {
	const { root, gitDir } = await fixture(t);
	assert.deepEqual(await analyze("git --git-dir=repo/.git status", root), {
		command: "git status", target: { gitDir, workTree: root },
	});
});

test("discovers a linked worktree gitfile without approving its common repository", async (t) => {
	const { root, gitDir } = await fixture(t);
	const linked = join(root, "linked worktree");
	const linkedMetadata = join(gitDir, "worktrees", "linked");
	await mkdir(linked);
	await mkdir(linkedMetadata, { recursive: true });
	await writeFile(join(linkedMetadata, "HEAD"), "ref: refs/heads/linked\n");
	await writeFile(join(linkedMetadata, "commondir"), "../..\n");
	await writeFile(join(linked, ".git"), `gitdir: ${relative(linked, linkedMetadata)}\n`);
	assert.deepEqual(await analyze("git -C 'linked worktree' status", root), {
		command: "git status", target: { gitDir: linkedMetadata, workTree: linked },
	});
});

test("canonicalizes symlinked working directories and metadata", { skip: process.platform === "win32" }, async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await symlink(repo, join(root, "alias"));
	await symlink(gitDir, join(root, "metadata-alias"));
	assert.deepEqual(await analyze("git status", join(root, "alias")), {
		command: "git status", target: { gitDir, workTree: repo },
	});
	assert.deepEqual(await analyze("git --git-dir=metadata-alias --work-tree=alias diff", root), {
		command: "git diff", target: { gitDir, workTree: repo },
	});
});

test("uses physical directories for repeated -C and parent traversal", { skip: process.platform === "win32" }, async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await mkdir(join(repo, "nested"));
	await symlink(join(repo, "nested"), join(root, "alias"));
	assert.deepEqual(await analyze("git -Calias -C .. status", root), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("supports explicit bare metadata without a worktree", async (t) => {
	const { root } = await fixture(t);
	const gitDir = join(root, "bare.git");
	await metadata(gitDir, true);
	assert.deepEqual(await analyze("git --git-dir bare.git log", root), {
		command: "git log", target: { gitDir },
	});
	assert.deepEqual(await analyze("git -Cbare.git --bare log", root), {
		command: "git --bare log", target: { gitDir },
	});
});

test("--bare captures the directory at its position before a later -C", async (t) => {
	const { root } = await fixture(t);
	const gitDir = join(root, "bare.git");
	await metadata(gitDir, true);
	await mkdir(join(gitDir, "nested"));
	assert.deepEqual(await analyze("git --bare -Cnested log", gitDir), {
		command: "git --bare log", target: { gitDir },
	});
});

test("keeps arguments after the subcommand, even when they resemble target options", async (t) => {
	const { repo, gitDir } = await fixture(t);
	assert.deepEqual(await analyze("git grep -- -C --git-dir=elsewhere", repo), {
		command: "git grep -- -C --git-dir=elsewhere", target: { gitDir, workTree: repo },
	});
});

test("returns the original command for dynamic, ambiguous, or unsupported invocations", async (t) => {
	const { repo } = await fixture(t);
	for (const command of [
		'git -C "$REPO" status', "git -C ~other/repo status", "git -C repo* status", "git -C $(pwd) status",
		"git status *.ts", "GIT_DIR=$REPO git status", "GIT_DIR=~/repo git status", "FOO=$VALUE git status",
		'git -C "${HOME:-/elsewhere}/repo" status', 'git -C "${HOME}/repo" status "$REPO"',
		"git -C", "git --git-dir", "git --work-tree", "git --git-dir= status", "git --work-tree= status",
		"git -c core.worktree=/elsewhere status", "git -ccore.bare=true status", "git --config-env=core.worktree=TARGET status",
		"git --namespace=other status", "git --exec-path=/elsewhere status", "git --unknown status",
		"GIT_COMMON_DIR=/elsewhere git status", "GIT_INDEX_FILE=/elsewhere git status", "GIT_OBJECT_DIRECTORY=/elsewhere git status",
		"GIT_CONFIG_COUNT=1 git status", "git --bare --work-tree=. status", "git init /elsewhere", "git clone url /elsewhere",
		"git -C missing status >output", "git custom-command", "git for-each-repo --config=targets status",
	]) {
		const result = await analyze(command, repo);
		assert.equal(result.command, command, command);
		assert.equal(result.target, undefined, command);
		assert.ok(result.error, command);
	}
});

test("rejects explicit Git environment overrides without normalizing", async (t) => {
	const { repo } = await fixture(t);
	const keys = [
		"GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_IMPLICIT_WORK_TREE",
		"GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_REPLACE_REF_BASE", "GIT_QUARANTINE_PATH", "GIT_REFERENCE_BACKEND",
		"GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_PARAMETERS",
		"GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_12", "GIT_ATTR_SOURCE", "GIT_ATTR_NOSYSTEM",
		"GIT_EXEC_PATH", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_SSH",
		"GIT_SSH_COMMAND", "GIT_PROXY_COMMAND", "GIT_ASKPASS", "GIT_MAN_VIEWER", "GIT_ASK_YESNO",
		"GIT_STRACE_COMMANDS", "GIT_TEST_FSMONITOR", "GIT_TEST_MAINT_SCHEDULER",
		"GIT_TRACE", "GIT_TRACE_BARE", "GIT_TRACE_CURL", "GIT_TRACE_FSMONITOR", "GIT_TRACE_PACKET",
		"GIT_TRACE_PACKFILE", "GIT_TRACE_PACK_ACCESS", "GIT_TRACE_PERFORMANCE", "GIT_TRACE_REFS", "GIT_TRACE_SETUP",
		"GIT_TRACE_SHALLOW", "GIT_TRACE_WORKING_TREE_ENCODING", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF",
		"GIT_REDIRECT_STDIN", "GIT_REDIRECT_STDOUT", "GIT_REDIRECT_STDERR",
	];
	t.after(() => {
		for (const key of keys) delete process.env[key];
	});
	for (const key of keys) {
		for (const value of ["", "/elsewhere"]) {
			process.env[key] = value;
			const inherited = await analyze("git -C . status", repo);
			delete process.env[key];
			const command = `${key}='${value}' git -C . status`;
			const inline = await analyze(command, repo);
			for (const [result, original] of [[inherited, "git -C . status"], [inline, command]] as const) {
				assert.equal(result.command, original, key);
				assert.equal(result.target, undefined, key);
				assert.equal(result.error, `Git environment variable ${key} cannot be resolved safely`, key);
			}
		}
	}
});

test("resolves targets with unrelated Git environment variables", async (t) => {
	const { repo, gitDir } = await fixture(t);
	const keys = ["GIT_INSTALL_ROOT", "GIT_AUTHOR_NAME", "GIT_TERMINAL_PROMPT", "GIT_CUSTOM_SETTING", "GIT_CONFIG_KEY_CUSTOM"];
	t.after(() => {
		for (const key of keys) delete process.env[key];
	});
	for (const key of keys) {
		process.env[key] = "value";
		assert.deepEqual(await analyze("git -C . status", repo), {
			command: "git status", target: { gitDir, workTree: repo },
		}, key);
		delete process.env[key];
		assert.deepEqual(await analyze(`${key}=value git -C . status`, repo), {
			command: `${key}=value git status`, target: { gitDir, workTree: repo },
		}, key);
	}
});

test("rejects an unknown working directory, including remote invocations", async () => {
	for (const cwd of [undefined, "relative/path"]) {
		assert.deepEqual(await analyze("git status", cwd), { command: "git status", error: "Git working directory is unknown" });
	}
});

test("rejects missing or invalid metadata without normalizing", async (t) => {
	const { root, repo } = await fixture(t);
	await mkdir(join(root, "unversioned"));
	await mkdir(join(root, "invalid"));
	await writeFile(join(root, "invalid", ".git"), "not a gitfile\n");
	await mkdir(join(root, "empty"));
	await mkdir(join(root, "empty", ".git"));
	for (const command of ["git -Cunversioned status", "git -Cinvalid status", "git -Cempty status", "git --git-dir=missing status"]) {
		const result = await analyze(command, root);
		assert.equal(result.command, command);
		assert.equal(result.target, undefined);
		assert.ok(result.error);
	}
	assert.ok((await analyze("git --git-dir=. status", repo)).error);
});

test("rejects target-changing config and conditional includes", async (t) => {
	const { repo, gitDir } = await fixture(t);
	for (const config of [
		"[core]\nworktree = /elsewhere\n",
		'[includeIf "gitdir:*"]\npath = /elsewhere\n', "[core]\nbare = maybe\n",
	]) {
		await writeFile(join(gitDir, "config"), config);
		const result = await analyze("git -C . status", repo);
		assert.equal(result.command, "git -C . status");
		assert.equal(result.target, undefined);
		assert.ok(result.error);
	}
	await writeFile(join(gitDir, "config"), "[core]\nbare = false\n");
	for (const config of ["[core]\nworktree = /elsewhere\n", "[core]\nbare = true\n"]) {
		await writeFile(join(gitDir, "config.worktree"), config);
		assert.ok((await analyze("git status", repo)).error);
	}
});

test("rejects target-changing global config selected by the inherited or inline environment", async (t) => {
	const { root, repo } = await fixture(t);
	await writeFile(join(root, ".gitconfig"), "[core]\nworktree = /elsewhere\n");
	const inherited = await analyze("git -C . status", repo);
	assert.equal(inherited.command, "git -C . status");
	assert.equal(inherited.target, undefined);
	assert.match(inherited.error!, /core.worktree/);
	await rm(join(root, ".gitconfig"));
	const otherHome = join(root, "other-home");
	await mkdir(otherHome);
	await writeFile(join(otherHome, ".gitconfig"), "[include]\npath = unsafe.gitconfig\n");
	await writeFile(join(otherHome, "unsafe.gitconfig"), "[core]\nworktree = /elsewhere\n");
	const command = `HOME='${otherHome}' git -C . status`;
	const inline = await analyze(command, repo);
	assert.equal(inline.command, command);
	assert.equal(inline.target, undefined);
	assert.match(inline.error!, /core.worktree/);
});

test("resolves a safe global include using a home-relative path", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await writeFile(join(root, ".gitconfig"), "[include]\npath = ~/delta.gitconfig\n");
	await writeFile(join(root, "delta.gitconfig"), "[core]\npager = delta\n[delta]\nside-by-side = true\n");
	assert.deepEqual(await analyze("git -C . status", repo), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("resolves nested relative includes against each containing config in order", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await mkdir(join(gitDir, "includes", "nested"), { recursive: true });
	await writeFile(join(gitDir, "config"), "[include]\npath = includes/first.config\npath = includes/last.config\n");
	await writeFile(join(gitDir, "includes", "first.config"), "[core]\nbare = false\n[include]\npath = nested/bare.config\n");
	await writeFile(join(gitDir, "includes", "nested", "bare.config"), "[core]\nbare = true\n");
	await writeFile(join(gitDir, "includes", "last.config"), "[core]\nbare = false\n");
	assert.deepEqual(await analyze("git status", repo), {
		command: "git status", target: { gitDir, workTree: repo },
	});
	await writeFile(join(gitDir, "includes", "last.config"), "[core]\nbare = true\n");
	assert.deepEqual(await analyze("git status", repo), {
		command: "git status", target: { gitDir },
	});
	await writeFile(join(gitDir, "config"), "[include]\npath = includes/first.config\n[core]\nbare = false\n");
	assert.deepEqual(await analyze("git status", repo), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("resolves quoted absolute include paths with spaces", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	const included = join(root, "safe config.gitconfig");
	await writeFile(included, "[delta]\nside-by-side = true\n");
	await writeFile(join(gitDir, "config"), `[include]\npath = ${JSON.stringify(included)}\n`);
	assert.deepEqual(await analyze("git status", repo), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("decodes supported Git string escapes in quoted include paths", { skip: process.platform === "win32" }, async (t) => {
	const { repo, gitDir } = await fixture(t);
	for (const [encoded, filename] of [
		["back\\\\slash.config", "back\\slash.config"],
		['double\\"quote.config', 'double"quote.config'],
		["new\\nline.config", "new\nline.config"],
		["tab\\tname.config", "tab\tname.config"],
		["back\\bspace.config", "back\bspace.config"],
	]) {
		await writeFile(join(gitDir, filename), "[core]\nworktree = /elsewhere\n");
		await writeFile(join(gitDir, "config"), `[include]\npath = "${encoded}"\n`);
		const result = await analyze("git -C . status", repo);
		assert.equal(result.command, "git -C . status", encoded);
		assert.equal(result.target, undefined, encoded);
		assert.match(result.error!, /core.worktree/, encoded);
	}
});

test("rejects target-changing and malformed core settings reached through includes", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await writeFile(join(gitDir, "config"), "[include]\npath = included.config\n");
	for (const config of ["[core]\nworktree = /elsewhere\n", "[core]\nbare = maybe\n"]) {
		await writeFile(join(gitDir, "included.config"), config);
		const result = await analyze("git -C . status", repo);
		assert.equal(result.command, "git -C . status");
		assert.equal(result.target, undefined);
		assert.match(result.error!, /core\.(worktree|bare)/);
	}
	await writeFile(join(gitDir, "config"), "[core]\nbare = false\n");
	await writeFile(join(gitDir, "config.worktree"), "[include]\npath = included.config\n");
	await writeFile(join(gitDir, "included.config"), "[core]\nbare = true\n");
	assert.ok((await analyze("git status", repo)).error);
});

test("rejects conditional includes reached through unconditional includes", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await writeFile(join(gitDir, "config"), "[include]\npath = included.config\n");
	await writeFile(join(gitDir, "included.config"), '[includeIf "gitdir:*"]\npath = missing.config\n');
	const result = await analyze("git -C . status", repo);
	assert.equal(result.command, "git -C . status");
	assert.equal(result.target, undefined);
	assert.ok(result.error);
});

test("rejects config include cycles and excessive nesting", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await writeFile(join(gitDir, "config"), "[include]\npath = first.config\n");
	await writeFile(join(gitDir, "first.config"), "[include]\npath = second.config\n");
	await writeFile(join(gitDir, "second.config"), "[include]\npath = first.config\n");
	let result = await analyze("git -C . status", repo);
	assert.equal(result.command, "git -C . status");
	assert.equal(result.target, undefined);
	assert.ok(result.error);
	await writeFile(join(gitDir, "config"), "[include]\npath = depth-1.config\n");
	for (let depth = 1; depth <= 12; depth += 1) {
		await writeFile(join(gitDir, `depth-${depth}.config`), depth === 12
			? "[delta]\nside-by-side = true\n"
			: `[include]\npath = depth-${depth + 1}.config\n`);
	}
	result = await analyze("git -C . status", repo);
	assert.equal(result.command, "git -C . status");
	assert.equal(result.target, undefined);
	assert.ok(result.error);
});

test("ignores absent unconditional include files", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await writeFile(join(root, ".gitconfig"), "[include]\npath = ~/missing.config\n");
	const missingAbsolutePath = join(root, "missing-absolute.config").replaceAll("\\", "/");
	await writeFile(join(gitDir, "config"), `[core]\nbare = false\n[include]\npath = missing.config\npath = "${missingAbsolutePath}"\n`);
	assert.deepEqual(await analyze("git -C . status", repo), {
		command: "git status", target: { gitDir, workTree: repo },
	});
});

test("does not resolve Git aliases that can select another repository", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await writeFile(join(gitDir, "config"), "[core]\nbare = false\n[alias]\nelsewhere = -C /elsewhere status\n");
	const result = await analyze("git -C . elsewhere", repo);
	assert.equal(result.command, "git -C . elsewhere");
	assert.equal(result.target, undefined);
	assert.match(result.error!, /cannot be resolved safely/);
});

test("requires metadata object and reference directories before returning a target", async (t) => {
	const { repo, gitDir } = await fixture(t);
	await rm(join(gitDir, "objects"), { recursive: true });
	const result = await analyze("git -C . status", repo);
	assert.equal(result.command, "git -C . status");
	assert.equal(result.target, undefined);
	assert.ok(result.error);
});

test("resolves symlink traversal before parent segments in a single path", { skip: process.platform === "win32" }, async (t) => {
	const { root, repo } = await fixture(t);
	const other = join(root, "other");
	await mkdir(join(other, "child"), { recursive: true });
	await metadata(join(other, ".git"));
	await symlink(join(other, "child"), join(repo, "link"));
	assert.deepEqual((await analyze('git -C "${TOOL_GUARD_TEST_TARGET}/link/.." status', repo)).target, {
		gitDir: join(other, ".git"), workTree: other,
	});
	assert.deepEqual((await analyze("git -C link/.. status", repo)).target, {
		gitDir: join(other, ".git"), workTree: other,
	});
	assert.deepEqual((await analyze("git --git-dir=link/../.git --work-tree=link/.. status", repo)).target, {
		gitDir: join(other, ".git"), workTree: other,
	});
});

test("does not discover an enclosing repository from inside nested bare metadata", async (t) => {
	const { repo } = await fixture(t);
	await metadata(join(repo, "bare"), true);
	const result = await analyze("git -C bare status", repo);
	assert.equal(result.target, undefined);
	assert.match(result.error ?? "", /Bare Git repository/);
});

test("tracks successful static cd commands before Git", async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	await mkdir(join(repo, "nested"));
	for (const command of [
		"cd repo && git status",
		"cd -- repo && git status",
		"cd repo && # destination is known\n git status",
		"cd repo </dev/null && git status",
		'cd repo && cd "$PWD" && git -C "$PWD" status',
		'cd repo && cd nested && cd "$OLDPWD" && git status',
		"cd -P repo && git status",
		"cd repo && cd nested && git status && git diff",
		"cd repo && cd nested && cd .. && git status",
		`cd '${repo.replaceAll("\\", "/")}' && git status`,
		'cd "$TOOL_GUARD_TEST_TARGET" && git status',
	]) {
		const analysis = await analyzeBash(command, root);
		const commands = analysis.commands.filter((item) => item.name === "git");
		assert.ok(commands.length);
		for (const item of commands) {
			assert.deepEqual(item.git?.target, { gitDir, workTree: repo }, command);
			assert.equal(item.cliFacts?.gitTargetResolved, true, command);
		}
	}
});

test("keeps Git unresolved after ambiguous cd control flow or destinations", async (t) => {
	const { root } = await fixture(t);
	for (const command of [
		"cd repo; git status",
		"cd repo || git status",
		"cd repo && git diff; git status",
		"true || cd repo && git status",
		"cd missing && git status",
		'cd "$REPO" && git status',
		"cd - && git status",
		"cd && git status",
		"cd --unknown repo && git status",
		"cd repo extra && git status",
		"CDPATH=other cd repo && git status",
		"cd repo | cat; git status",
		"(cd repo) && git status",
		"if true; then cd repo; fi; git status",
		"cd repo & git status",
		'cd repo < "${CDPATH:=other}/file" && git status',
		'cd repo < "$(echo /dev/null)" && git status',
		'cd repo <<< "${CDPATH:=other}" && git status',
	]) {
		const analysis = await analyzeBash(command, root);
		const item = analysis.commands.filter((item) => item.name === "git").at(-1);
		assert.ok(item, command);
		assert.equal(item.git?.target, undefined, command);
		assert.ok(item.git?.error, command);
	}
	process.env.CDPATH = root;
	t.after(() => { delete process.env.CDPATH; });
	assert.equal((await analyzeBash("cd repo && git status", root)).commands.at(-1)?.git?.target, undefined);
});

test("cd keeps logical and physical symlink traversal separate", { skip: process.platform === "win32" }, async (t) => {
	const { root, repo, gitDir } = await fixture(t);
	const other = join(root, "other");
	await mkdir(join(other, "child"), { recursive: true });
	await metadata(join(other, ".git"));
	await symlink(join(other, "child"), join(repo, "link"));
	for (const command of ["cd link/.. && git status", "cd link && cd .. && git status"]) {
		assert.deepEqual((await analyzeBash(command, repo)).commands.at(-1)?.git?.target, { gitDir, workTree: repo }, command);
	}
	for (const command of ["cd -P link/.. && git status", "cd -P link && cd .. && git status"]) {
		assert.deepEqual((await analyzeBash(command, repo)).commands.at(-1)?.git?.target, { gitDir: join(other, ".git"), workTree: other }, command);
	}
});

test("external commands preserve Git context without becoming harmless", async (t) => {
	const { repo, gitDir } = await fixture(t);
	for (const command of [
		"gh stack view; git status --short; git diff --stat; git diff --check",
		"gh stack view && git status",
		"gh stack view || git status",
		"npm test; git status",
		"custom-tool; git status",
		"gh stack view && cd . && git status",
		"cd . && gh stack view && git status",
	]) {
		const analysis = await analyzeBash(command, repo);
		const external = analysis.commands.find((item) => ["gh", "npm", "custom-tool"].includes(item.name));
		assert.ok(external, command);

		for (const item of analysis.commands.filter((item) => item.name === "git")) {
			assert.deepEqual(item.git?.target, { gitDir, workTree: repo }, command);
			assert.equal(item.cliFacts?.gitTargetResolved, true, command);
		}
	}
});

test("does not assume unchanged Git environment after shell mutations", async (t) => {
	const { repo } = await fixture(t);
	for (const command of [
		"GIT_DIR+=other; git status",
		"unset GIT_DIR; git status",
		"read GIT_DIR; git status",
		"readarray GIT_DIR; git status",
		"mapfile GIT_DIR; git status",
		"set -- other; git status",
		"shopt -s cdable_vars; git status",
		"source other; git status",
		". other; git status",
		"eval 'cd other'; git status",
		"command cd other; git status",
		"builtin cd other; git status",
		"pushd other; git status",
		"popd; git status",
		"alias git=other; git status",
		"trap 'cd other' DEBUG; git status",
		"declare GIT_DIR=other; git status",
		"typeset GIT_DIR=other; git status",
		"readonly GIT_DIR=other; git status",
		"custom-tool \"${GIT_DIR:=other}\"; git status",
		"custom-tool > \"${GIT_DIR:=other}/file\"; git status",
		"GIT_DIR=other custom-tool; git status",
		"custom-tool() { cd other; }; custom-tool; git status",
		"printf -v GIT_DIR other; git status",
		"for GIT_DIR in other; do git status; done",
		"export GIT_DIR=other; git status",
		'HOME=/elsewhere; git -C "$HOME/repo" status',
		'export HOME=/elsewhere; git -C "${HOME}/repo" status',
		'printf -v HOME /elsewhere; git -C "$HOME/repo" status',
		'for HOME in /elsewhere; do git -C "$HOME/repo" status; done',
		'TOOL_GUARD_TEST_TARGET=/elsewhere; git -C "$TOOL_GUARD_TEST_TARGET" status',
	]) {
		const analysis = await analyzeBash(command, repo);
		const git = analysis.commands.find((item) => item.name === "git");
		assert.ok(git);
		assert.equal(git.git?.target, undefined, command);
		assert.ok(git.git?.error, command);
	}
});

test("accepts static shell quoting and escaped spaces without evaluating the shell", async (t) => {
	const { root } = await fixture(t);
	const repo = join(root, "some repo");
	await mkdir(repo);
	const gitDir = join(repo, ".git");
	await metadata(gitDir);
	for (const target of ["'some repo'", '"some repo"', "some\\ repo", "'some '\"repo\""]) {
		assert.deepEqual(await analyze(`git -C ${target} status`, root), {
			command: "git status", target: { gitDir, workTree: repo },
		});
	}
});
