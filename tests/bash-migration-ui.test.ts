import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { reviewBashMigration } from "../extensions/tool-guard/bash-migration-ui.ts";
import type { LegacyBashRule, StoredBashRule } from "../extensions/tool-guard/types.ts";

type Screen = { render(width: number): string[]; handleInput(data: string): void };
const keys = { up: "up", down: "down", enter: "confirm", esc: "cancel" };
const legacy = (source: string, list: "allow" | "deny" = "allow"): LegacyBashRule => ({ source, list, index: 0, entry: source });

function fixture() {
	const screens: ((press: (key: keyof typeof keys) => string, render: () => string) => void)[] = [];
	const confirmations: ((title: string, message: string) => boolean)[] = [];
	const selections: ((title: string, choices: string[]) => string | undefined)[] = [];
	const notices: string[] = [];
	const applied: (StoredBashRule | undefined)[][] = [];
	const context = {
		hasUI: true,
		ui: {
			notify: (text: string) => notices.push(text),
			confirm: (title: string, message: string) => { assert.ok(confirmations.length); return confirmations.shift()!(title, message); },
			select: (title: string, choices: string[]) => { assert.ok(selections.length); return selections.shift()!(title, choices); },
			custom: (factory: (...args: any[]) => Screen) => new Promise((resolve, reject) => {
				try {
					const screen = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_: string, text: string) => text }, {
						matches: (data: string, name: string) => name === `tui.select.${data}`,
					}, resolve);
					const render = () => screen.render(100).join("\n");
					assert.ok(screens.length);
					screens.shift()!((key) => { screen.handleInput(keys[key]); return render(); }, render);
				} catch (error) { reject(error); }
			}),
		},
	};
	const run = async (rules: LegacyBashRule[]) => {
		await reviewBashMigration(context as unknown as ExtensionCommandContext, "Session", rules, (replacements) => { applied.push(replacements); });
		assert.equal(screens.length, 0);
		assert.equal(confirmations.length, 0);
		assert.equal(selections.length, 0);
	};
	return { context, screens, confirmations, selections, notices, applied, run };
}

test("cancelling migration writes nothing", async () => {
	const f = fixture();
	f.screens.push((press, render) => {
		assert.match(render(), /Allow #1 · Replace · Review required/);
		assert.match(render(), /Cancel writes nothing/);
		press("esc");
	});
	await f.run([legacy("^npm test$")]);
	assert.deepEqual(f.applied, []);
});

test("scope apply requires review and confirms exact replacement", async () => {
	const f = fixture();
	f.screens.push((press) => {
		press("down");
		assert.match(press("enter"), /review all rules first/);
		press("up");
		const detail = press("enter");
		assert.match(detail, /Before \(inactive legacy rule\)/);
		assert.match(detail, /\^npm test\$/);
		assert.match(detail, /"bashInvocation"/);
		assert.match(detail, /"executable": "npm"/);
		press("esc");
		press("down");
		press("enter");
	});
	f.confirmations.push((title) => { assert.equal(title, "Apply Session Bash migration?"); assert.equal(f.applied.length, 0); return true; });
	await f.run([legacy("^npm test$")]);
	assert.deepEqual(f.applied, [[{ bashInvocation: { executable: "npm", argv: ["test"] } }]]);
});

test("declining deny removal leaves the whole migration unchanged", async () => {
	const f = fixture();
	f.screens.push((press) => {
		assert.match(press("enter"), /After: REMOVE rule/);
		press("esc");
		press("down");
		press("enter");
	}, (press) => { press("esc"); });
	f.confirmations.push((title, message) => {
		assert.equal(title, "Remove legacy Bash denies?");
		assert.match(message, /matching allow/);
		assert.match(message, /sudo/);
		return false;
	});
	await f.run([legacy("^sudo\\b", "deny")]);
	assert.deepEqual(f.applied, []);
});

test("deny removal is confirmed separately from applying the scope", async () => {
	const f = fixture();
	f.screens.push((press) => { press("enter"); press("esc"); press("down"); press("enter"); });
	f.confirmations.push((title) => { assert.equal(title, "Remove legacy Bash denies?"); return true; },
		(title) => { assert.equal(title, "Apply Session Bash migration?"); return true; });
	await f.run([legacy("^sudo\\b", "deny")]);
	assert.deepEqual(f.applied, [[undefined]]);
});

test("AI proposals remain unreviewed until their changed examples are opened", async () => {
	const f = fixture();
	const entry = { id: "migration.ls", bashCommand: { executable: ["ls"], redirects: "read-or-discard", arguments: {
		options: [], operands: { type: "known-value", min: 0, max: 0 }, terminator: "--", unknownOptions: "no-match",
	} } };
	Object.assign(f.context, {
		model: { provider: "test", id: "model" },
		modelRegistry: { complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ entry, changedExamples: ["May narrow matching of ls flags"] }) }] }) },
	});
	Object.assign(f.context.ui, { editor: async (_title: string, source: string) => source });
	f.screens.push((press) => { press("enter"); press("enter"); }, (press, render) => {
		assert.match(render(), /Review required/);
		press("down");
		assert.match(press("enter"), /review all rules first/);
		press("up");
		let detail = press("enter");
		for (let index = 0; index < 30; index++) detail += `\n${press("down")}`;
		assert.match(detail, /AI-reported changed examples \(not an equivalence proof\)/);
		assert.match(detail, /May narrow matching of ls flags/);
		press("esc");
		press("down");
		press("enter");
	});
	f.selections.push((_title, choices) => choices[0]);
	f.confirmations.push((title) => { assert.equal(title, "Send this rule for AI migration advice?"); return true; },
		(title) => { assert.equal(title, "Apply Session Bash migration?"); return true; });
	await f.run([legacy("^ls(?: -l)?$")]);
	assert.equal(f.applied.length, 1);
	assert.equal((f.applied[0]![0] as { id: string }).id, "migration.ls");
});

test("migration does not prompt or apply without a UI", async () => {
	const f = fixture();
	f.context.hasUI = false;
	await f.run([legacy("^npm test$")]);
	assert.deepEqual(f.applied, []);
});
