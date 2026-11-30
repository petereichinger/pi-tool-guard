import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LegacyBashRule, StoredBashRule } from "../extensions/tool-guard/types.ts";

const { default: toolGuard } = await import("../extensions/tool-guard/main.ts");
const { registerGuardCommands } = await import("../extensions/tool-guard/commands.ts");
const { compileStoredBashRule } = await import("../extensions/tool-guard/rule-utils.ts");
const { invalidateConfigCache, loadConfigs } = await import("../extensions/tool-guard/config-store.ts");

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Screen = { render(width: number): string[]; handleInput(data: string): void };
const keys = { left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b" };
const bindings = { up: "tui.select.up", down: "tui.select.down", enter: "tui.select.confirm", esc: "tui.select.cancel" };

test("Tool Guard registers only /guard and /yolo and overrides Bash without exposing history", async () => {
	const commands = new Map<string, Command>();
	const tools: string[] = [];
	toolGuard({
		registerCommand: (name: string, command: Command) => commands.set(name, command),
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		on() {}, events: new EventEmitter(),
	} as unknown as ExtensionAPI);
	assert.deepEqual([...commands.keys()].sort(), ["guard", "yolo"]);
	assert.deepEqual(tools, ["bash"]);
	assert.equal((await commands.get("guard")?.getArgumentCompletions?.("ex"))?.[0]?.value, "export");
});

const invocation = (executable: string, ...argv: string[]) => ({ bashInvocation: { executable, argv } });

async function fixture(t: TestContext, options: { trusted?: boolean; allow?: StoredBashRule[]; deny?: StoredBashRule[]; legacy?: LegacyBashRule[] } = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "guard-browser-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
	t.after(async () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		invalidateConfigCache();
		await rm(cwd, { recursive: true, force: true });
	});
	const globalPath = join(process.env.PI_CODING_AGENT_DIR, "extensions", "tool-guard.json");
	await mkdir(dirname(globalPath), { recursive: true });
	const allow = (options.allow ?? []).map((rule) => compileStoredBashRule(rule, "session", "allow"));
	const deny = (options.deny ?? []).map((rule) => compileStoredBashRule(rule, "session", "deny"));
	let saves = 0;
	const pausedSystemSets = new Set<string>();
	let command!: Command;
	const legacy = options.legacy ?? [];
	registerGuardCommands({ registerCommand: (_name: string, value: Command) => { command = value; } } as ExtensionAPI, {
		bashAllowRules: allow, bashDenyRules: deny, writeAllowDirectories: [], writeAllowPaths: [], gitDenyTargets: [],
		legacyBashRules: legacy,
		applySessionBashMigration: (entries, replacements) => {
			assert.deepEqual(entries, legacy);
			replacements.forEach((entry, index) => {
				if (entry !== undefined) (entries[index]!.list === "allow" ? allow : deny).push(compileStoredBashRule(entry, "session", entries[index]!.list));
			});
			legacy.splice(0);
			saves++;
		},
		saveSessionRules: () => { saves++; }, getSessionRuleErrors: () => [],
		pausedSystemSets,
		setSystemSetPaused: (id, paused) => { if (paused) pausedSystemSets.add(id); else pausedSystemSets.delete(id); },
	});
	const screens: ((press: (key: keyof typeof keys) => string, render: () => string) => void)[] = [];
	const confirmations: ((title: string, message: string) => boolean | Promise<boolean>)[] = [];
	const selections: ((title: string, choices: string[]) => string | undefined)[] = [];
	const notices: string[] = [];
	const context = {
		cwd, hasUI: true, isProjectTrusted: () => options.trusted ?? true,
		ui: {
			notify: (message: string) => notices.push(message),
			confirm: (title: string, message: string) => { assert.ok(confirmations.length); return confirmations.shift()!(title, message); },
			select: (title: string, choices: string[]) => { assert.ok(selections.length); return selections.shift()!(title, choices); },
			custom: (factory: (...args: any[]) => Screen) => new Promise((resolve, reject) => {
				try {
					const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_: string, text: string) => text }, {
						matches: (data: string, name: string) => Object.entries(bindings).some(([key, bind]) => bind === name && keys[key as keyof typeof bindings] === data),
					}, resolve);
					const render = () => screen.render(100).join("\n");
					assert.ok(screens.length);
					screens.shift()!((key) => { screen.handleInput(keys[key]); return render(); }, render);
				} catch (error) { reject(error); }
			}),
		},
	};
	const run = async (args = "") => {
		await command.handler(args, context as unknown as Parameters<Command["handler"]>[1]);
		assert.equal(screens.length, 0);
		assert.equal(confirmations.length, 0);
		assert.equal(selections.length, 0);
	};
	return { allow, deny, cwd, context, globalPath, screens, confirmations, selections, pausedSystemSets, notices, run, saves: () => saves };
}

test("browse scopes and inspect details without saving", async (t) => {
	const f = await fixture(t, { trusted: false, allow: [invocation("npm", "test")], deny: [invocation("sudo")] });
	f.screens.push((press, render) => {
		assert.match(render(), /\[All\].*Session.*Directory.*Repo.*Global.*System/);
		const list = press("right");
		assert.match(list, /\[Session\]/);
		assert.match(list, /Allow · Exact · "npm" "test"/);
		assert.match(list, /Deny · Exact/);
		assert.doesNotMatch(list, /Regex/);
		const details = press("enter");
		assert.match(details, /"executable": "npm"/);
		assert.match(details, /Enter Remove/);
		press("esc");
		assert.match(press("right"), /untrusted project/);
		press("esc");
	});
	await f.run();
	assert.equal(f.saves(), 0);
	assert.equal(f.allow.length, 1);
});

test("removing a session deny needs confirmation and warns about matching allows", async (t) => {
	const f = await fixture(t, { deny: [invocation("sudo")] });
	f.screens.push((press) => { press("right"); press("enter"); press("enter"); },
		(press) => { press("enter"); press("enter"); },
		(press, render) => { assert.match(render(), /No session rules/); press("esc"); });
	f.confirmations.push(
		(title, message) => { assert.equal(title, "Remove rule?"); assert.match(message, /matching allow/); return false; },
		() => { assert.equal(f.deny.length, 1); assert.equal(f.saves(), 0); return true; },
	);
	await f.run();
	assert.deepEqual(f.deny, []);
	assert.equal(f.saves(), 1);
});

test("remove the selected persistent entry without changing unrelated settings", async (t) => {
	const f = await fixture(t);
	const config = { bash: { allow: [invocation("first"), invocation("second")] }, metadata: { keep: true } };
	await writeFile(f.globalPath, JSON.stringify(config));
	f.screens.push((press) => { press("left"); press("left"); press("down"); press("enter"); press("enter"); },
		(press, render) => { assert.match(render(), /first/); assert.doesNotMatch(render(), /second/); press("esc"); });
	f.confirmations.push((title, message) => { assert.equal(title, "Remove rule?"); assert.ok(message.includes(f.globalPath)); return true; });
	await f.run();
	const saved = JSON.parse(await readFile(f.globalPath, "utf8"));
	assert.deepEqual(saved.bash.allow, [invocation("first")]);
	assert.deepEqual(saved.metadata, config.metadata);
});

test("browse and remove a write path rule without removing a legacy folder rule", async (t) => {
	const f = await fixture(t);
	const write = { allowDirectories: ["/legacy"], allowPaths: [{ kind: "glob", pattern: "/notes/*.md" }] };
	await writeFile(f.globalPath, JSON.stringify({ write }));
	f.screens.push((press, render) => {
		assert.match(render(), /\[All\]/);
		press("left");
		assert.match(press("left"), /Allow · Directory/);
		assert.match(press("down"), /Write glob · \/notes\/\*\.md/);
		assert.match(press("enter"), /"kind": "glob"/);
		press("enter");
	}, (press) => { press("esc"); });
	f.confirmations.push(() => true);
	assert.equal(await f.run(), undefined);
	assert.deepEqual(JSON.parse(await readFile(f.globalPath, "utf8")).write, { allowDirectories: ["/legacy"], allowPaths: [] });
});

test("do not remove a stale row after the config changes", async (t) => {
	const f = await fixture(t);
	await writeFile(f.globalPath, JSON.stringify({ bash: { deny: [invocation("first")] } }));
	f.screens.push((press) => { press("left"); press("left"); press("enter"); press("enter"); }, (press) => { press("esc"); });
	f.confirmations.push(async () => {
		await writeFile(f.globalPath, JSON.stringify({ bash: { deny: [invocation("different")] } }));
		return true;
	});
	await f.run();
	assert.deepEqual(JSON.parse(await readFile(f.globalPath, "utf8")).bash.deny, [invocation("different")]);
	assert.match(f.notices.join("\n"), /rules changed/);
});

test("browse and remove a global directory deny, retaining shared folder allows", async (t) => {
	const f = await fixture(t, { trusted: false });
	const config = {
		write: { allowDirectories: [f.cwd] },
		directory: { deny: ["relative", f.cwd] },
		metadata: { keep: true },
	};
	await writeFile(f.globalPath, JSON.stringify(config));
	f.screens.push((press, render) => {
		assert.match(render(), /Global · Allow · Directory/);
		assert.match(render(), /Global · Deny · Directory/);
		press("left");
		press("left");
		press("down");
		assert.match(press("enter"), /Global · Deny · Directory/);
		press("enter");
	}, (press, render) => {
		assert.doesNotMatch(render(), /Deny · Directory/);
		assert.match(render(), /Allow · Directory/);
		press("esc");
	});
	f.confirmations.push((title, message) => {
		assert.equal(title, "Remove rule?");
		assert.match(message, /matching allow/);
		assert.ok(message.includes(f.globalPath));
		return true;
	});
	await f.run();
	const saved = JSON.parse(await readFile(f.globalPath, "utf8"));
	assert.deepEqual(saved.directory.deny, ["relative"]);
	assert.deepEqual(saved.write, config.write);
	assert.deepEqual(saved.metadata, config.metadata);
});

test("do not remove a stale directory deny after the config changes", async (t) => {
	const f = await fixture(t);
	await writeFile(f.globalPath, JSON.stringify({ directory: { deny: [f.cwd] } }));
	f.screens.push((press) => {
		press("left"); press("left"); press("enter"); press("enter");
	}, (press) => { press("esc"); });
	f.confirmations.push(async () => {
		await writeFile(f.globalPath, JSON.stringify({ directory: { deny: [join(f.cwd, "different")] } }));
		return true;
	});
	await f.run();
	assert.deepEqual(JSON.parse(await readFile(f.globalPath, "utf8")).directory.deny, [join(f.cwd, "different")]);
	assert.match(f.notices.join("\n"), /rules changed/);
});

test("disable and restore System rules individually after confirmation", async (t) => {
	const f = await fixture(t);
	f.screens.push((press) => {
		assert.match(press("left"), /\[System\]/);
		press("down");
		press("down");
		assert.match(press("enter"), /Bundled policy/);
		press("enter");
	},
		(press, render) => { assert.match(render(), /Off · pwd\.print/); press("enter"); press("enter"); },
		(press, render) => { assert.match(render(), /On · pwd\.print/); press("esc"); });
	f.confirmations.push(
		(title, message) => { assert.equal(title, "Disable rule?"); assert.match(message, /all projects/); return true; },
		(title) => { assert.equal(title, "Restore rule?"); return true; },
	);
	await f.run();
	assert.deepEqual(JSON.parse(await readFile(f.globalPath, "utf8")).bash.system.disabled, []);
});

test("pause and resume a System set for the session without confirmation", async (t) => {
	const f = await fixture(t);
	f.screens.push((press) => {
		const list = press("left");
		assert.match(list, /\[System\]/);
		assert.match(list, /> Set · default · On\n\s+Set · git-workflow · On/);
		assert.match(press("enter"), /Enter Manage set/);
		press("enter");
	}, (press, render) => {
		assert.match(render(), /> Set · default · Paused for this session/);
		assert.match(render(), /Paused · pwd\.print/);
		assert.deepEqual([...f.pausedSystemSets], ["default"]);
		press("enter");
		press("enter");
	}, (press, render) => {
		assert.match(render(), /> Set · default · On/);
		assert.match(render(), /On · pwd\.print/);
		assert.equal(f.pausedSystemSets.size, 0);
		press("esc");
	});
	f.selections.push((title, choices) => {
		assert.match(title, /Set · default · On/);
		assert.deepEqual(choices, ["Pause for this session", "Disable globally"]);
		return "Pause for this session";
	}, (title, choices) => {
		assert.match(title, /Paused for this session/);
		assert.deepEqual(choices, ["Resume for this session", "Disable globally"]);
		return "Resume for this session";
	});
	await f.run();
	assert.equal(f.saves(), 0);
	await assert.rejects(readFile(f.globalPath, "utf8"), { code: "ENOENT" });
});

test("disable a System set globally only after confirmation", async (t) => {
	const f = await fixture(t);
	f.screens.push((press) => {
		press("left");
		press("down");
		assert.match(press("enter"), /System · Set · git-workflow/);
		press("enter");
	}, (press, render) => {
		assert.match(render(), /> Set · git-workflow · On/);
		press("enter");
		press("enter");
	}, (press, render) => {
		assert.match(render(), /> Set · git-workflow · Disabled globally/);
		assert.match(render(), /Set · default · On/);
		press("esc");
	});
	f.selections.push((_title, choices) => {
		assert.deepEqual(choices, ["Pause for this session", "Disable globally"]);
		return "Disable globally";
	}, () => "Disable globally");
	f.confirmations.push((title, message) => {
		assert.equal(title, "Disable globally?");
		assert.match(message, /git-workflow/);
		assert.match(message, /all projects/);
		return false;
	}, async () => {
		await assert.rejects(readFile(f.globalPath, "utf8"), { code: "ENOENT" });
		return true;
	});
	await f.run();
	assert.deepEqual(JSON.parse(await readFile(f.globalPath, "utf8")).bash.system.disabledSets, ["git-workflow"]);
	assert.equal(f.pausedSystemSets.size, 0);
	assert.equal(f.saves(), 0);
});

test("restoring one System rule from an entirely disabled scope does not restore the others", async (t) => {
	const f = await fixture(t);
	await writeFile(f.globalPath, JSON.stringify({ bash: { system: { enabled: false } } }));
	f.screens.push((press) => { press("left"); press("down"); press("down"); press("enter"); press("enter"); }, (press) => { press("esc"); });
	f.confirmations.push(() => true);
	await f.run();
	const config = await loadConfigs(f.context);
	assert.deepEqual(config.allowRules.flatMap((rule) => rule.scope === "system" ? [rule.cliRule.id] : []), ["pwd.print"]);
});

test("All shows migration status, scope tabs alone expose review, and System has no migration control", async (t) => {
	const legacy: LegacyBashRule[] = [{ source: "^npm test$", entry: "^npm test$", list: "allow", index: 0 }];
	const f = await fixture(t, { legacy, trusted: false });
	const raw = JSON.stringify({ bash: { allow: ["^ls$", "^pwd$"] } });
	await writeFile(f.globalPath, raw);
	f.screens.push((press, render) => {
		assert.match(render(), /Session: 1 pending/);
		assert.match(render(), /Directory: unavailable/);
		assert.match(render(), /Global: 2 pending/);
		assert.doesNotMatch(render(), /legacy rule\(s\)/);
		assert.doesNotMatch(press("left"), /Bash migration/);
		press("right");
		assert.match(press("right"), /Bash migration · 1 legacy rule\(s\)/);
		assert.match(press("enter"), /Enter Review migration/);
		press("enter");
	}, (press, render) => {
		assert.match(render(), /Bash migration · Session/);
		assert.doesNotMatch(render(), /Global/);
		press("esc");
	}, (press) => { press("esc"); });
	await f.run();
	assert.equal(f.saves(), 0);
	assert.equal(await readFile(f.globalPath, "utf8"), raw);
	assert.equal(legacy.length, 1);
});

test("session migration applies only the selected scope", async (t) => {
	const legacy: LegacyBashRule[] = [{ source: "^npm test$", entry: "^npm test$", list: "allow", index: 0 }];
	const f = await fixture(t, { legacy });
	const raw = JSON.stringify({ bash: { allow: ["^ls$"] } });
	await writeFile(f.globalPath, raw);
	f.screens.push((press) => { press("right"); press("enter"); press("enter"); }, (press) => {
		press("enter"); press("esc"); press("down"); press("enter");
	}, (press, render) => {
		assert.match(render(), /Allow · Exact · "npm" "test"/);
		assert.doesNotMatch(render(), /Bash migration/);
		press("esc");
	});
	f.confirmations.push((title) => { assert.equal(title, "Apply Session Bash migration?"); return true; });
	await f.run();
	assert.equal(f.saves(), 1);
	assert.deepEqual(legacy, []);
	assert.equal(await readFile(f.globalPath, "utf8"), raw);
});

test("persistent migration reviews and applies a whole scope without changing unrelated fields", async (t) => {
	const f = await fixture(t);
	const config = { bash: { allow: [invocation("pwd"), "^npm test$"], deny: ["^sudo\\b"] }, metadata: { keep: true } };
	await writeFile(f.globalPath, JSON.stringify(config));
	f.screens.push((press) => { press("left"); press("left"); press("enter"); press("enter"); }, (press, render) => {
		assert.match(render(), /Bash migration · Global/);
		assert.match(render(), /Allow #2/);
		assert.match(render(), /Deny #1/);
		press("enter"); press("esc"); press("down");
		assert.match(press("enter"), /After: REMOVE rule/);
		press("esc"); press("down"); press("enter");
	}, (press, render) => {
		assert.doesNotMatch(render(), /legacy rule\(s\)/);
		assert.match(render(), /"npm" "test"/);
		press("esc");
	});
	f.confirmations.push((title) => { assert.equal(title, "Remove legacy Bash denies?"); return true; },
		(title) => { assert.equal(title, "Apply Global Bash migration?"); return true; });
	await f.run();
	const saved = JSON.parse(await readFile(f.globalPath, "utf8"));
	assert.deepEqual(saved.bash.allow, [invocation("pwd"), invocation("npm", "test")]);
	assert.deepEqual(saved.bash.deny, []);
	assert.deepEqual(saved.metadata, config.metadata);
	assert.equal(f.saves(), 0);
});
