import assert from "node:assert/strict";
import test from "node:test";
import { editRegexRule, selectBashDecision } from "../extensions/tool-guard/ui.ts";

test("interactive permissions use Pi's native selector with permission status", async () => {
	let request: { title: string; options: string[]; status: unknown } | undefined;
	const theme = {
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bold: (text: string) => `<bold>${text}</bold>`,
	};
	const ctx = {
		mode: "tui",
		ui: {
			theme,
			select: async (title: string, options: string[], status: unknown) => {
				request = { title, options, status };
				return options[2];
			},
			custom: async () => { throw new Error("custom UI should not be used"); },
		},
	};
	const evaluatedCommand = {
		index: 0,
		command: "npm install foo",
		name: "npm",
		harmless: false,
		reason: "unknown command",
		allowedOnce: false,
	};

	const decision = await selectBashDecision(
		ctx,
		{ commands: [evaluatedCommand], pendingDangerous: [evaluatedCommand] },
		{ parserAvailable: true, commands: [evaluatedCommand] },
		0,
		{ repoLocation: undefined } as any,
	);

	assert.deepEqual(decision, { type: "block" });
	assert.match(request!.title, /^Allow bash command\?\n/);
	assert.match(request!.title, /<mdCode><bold>npm install foo<\/bold><\/mdCode>/);
	assert.deepEqual(request!.options, ["Allow for session (exact command)", "Allow once", "Deny", "Save allow rule…"]);
	assert.deepEqual(request!.status, { blockedKind: "permission" });
});

test("the batch session option uses the pending command indicators", async () => {
	const commands = ["pwd", "npm install foo", "npm test", "already allowed"].map((command, index) => ({
		command, index, name: command.split(" ")[0]!, harmless: index === 0,
		reason: "test", allowedOnce: index === 3,
	}));
	let title = "";
	let calls = 0;
	const decision = await selectBashDecision(
		{ ui: { select: async (value: string, options: string[]) => {
			title = value;
			calls++;
			assert.ok(options.includes("Allow all pending for session (exact commands)"));
			return "Allow all pending for session (exact commands)";
		} } },
		{ commands, pendingDangerous: commands.slice(1, 3) },
		{ parserAvailable: true, commands }, 1, {} as any,
	);
	assert.deepEqual(decision, { type: "allow-session" });
	assert.equal(calls, 1);
	assert.match(title, /^→ 󰹆 npm install foo$/m);
	assert.match(title, /^  󰹆 npm test$/m);
	assert.match(title, /^   pwd$/m);
	assert.match(title, /^   already allowed$/m);
	assert.doesNotMatch(title, /\[remember for session\]/);
});

for (const mode of ["tui", "rpc"] as const) {
	test(`${mode} regex editing uses the same prefilled editor and keeps the command visible`, async () => {
		const calls: unknown[][] = [];
		const ctx = {
			mode,
			ui: {
				editor: async (...args: unknown[]) => {
					calls.push(args);
					return "edited";
				},
				custom: async () => {
					throw new Error("custom UI should not be used");
				},
			},
		};

		const result = await editRegexRule(ctx, "Bash allow regex", "npm install foo", "^npm install foo$");

		assert.equal(result, "edited");
		assert.deepEqual(calls, [["Bash allow regex\n\nCommand: npm install foo", "^npm install foo$"]]);
	});

	test(`${mode} bash permissions use the same sequential dialogs`, async () => {
		const requests: Array<{ title: string; options: string[] }> = [];
		const responses = ["Save allow rule…", "session", "Regex rule"];
		const ctx = {
			mode,
			ui: {
				select: async (title: string, options: string[]) => {
					requests.push({ title, options });
					return responses.shift();
				},
				custom: async () => {
					throw new Error("custom UI should not be used");
				},
			},
		};
		const command = "npm install foo";
		const evaluatedCommand = {
			index: 0,
			command,
			name: "npm",
			harmless: false,
			reason: "unknown command",
			allowedOnce: false,
		};

		const decision = await selectBashDecision(
			ctx,
			{ commands: [evaluatedCommand], pendingDangerous: [evaluatedCommand] },
			{ parserAvailable: true, commands: [evaluatedCommand] },
			0,
			{ repoLocation: undefined } as any,
		);

		assert.deepEqual(decision, { type: "save", scope: "session", mode: "regex" });
		assert.equal(requests.length, 3);
		assert.match(requests[0]!.title, /npm install foo/);
		assert.equal(requests[1]!.title, "Save bash allow rule scope\n\nCommand: npm install foo");
		assert.equal(requests[2]!.title, "Save bash allow rule mode\n\nCommand: npm install foo");
	});

	test(`${mode} PowerShell permissions identify the guarded shell`, async () => {
		const requests: Array<{ title: string; options: string[] }> = [];
		const ctx = {
			mode,
			ui: {
				select: async (title: string, options: string[]) => {
					requests.push({ title, options });
					return "Deny";
				},
			},
		};
		const command = "Remove-Item tmp";
		const evaluatedCommand = {
			index: 0,
			command,
			name: "powershell",
			harmless: false,
			reason: "PowerShell scripts require explicit approval",
			allowedOnce: false,
		};

		const decision = await selectBashDecision(
			ctx,
			{ commands: [evaluatedCommand], pendingDangerous: [evaluatedCommand] },
			{ parserAvailable: true, commands: [evaluatedCommand] },
			0,
			{ repoLocation: undefined } as any,
			"PowerShell",
		);

		assert.deepEqual(decision, { type: "block" });
		assert.match(requests[0]!.title, /^Allow powershell command\?/);
	});
}
