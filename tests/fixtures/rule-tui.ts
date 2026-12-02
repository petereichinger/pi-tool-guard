import assert from "node:assert/strict";
import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Custom = ExtensionContext["ui"]["custom"];
type Screen = Awaited<ReturnType<Parameters<Custom>[0]>>;

export function customUI(use: (screen: Screen, isClosed: () => boolean) => void, fg = (_color: string, text: string) => text, message = "Review shell allow rule"): Pick<ExtensionContext["ui"], "custom"> {
	return {
		async custom(factory, options) {
			assert.deepEqual(options?.blocked, { kind: "permission", message });
			const { promise, resolve } = Promise.withResolvers<Parameters<Parameters<typeof factory>[3]>[0]>();
			let closed = false;
			const screen = await factory({ terminal: { rows: 24 }, requestRender() {} } as any, { fg } as any, getKeybindings() as any, (result) => {
				closed = true;
				resolve(result);
			});
			use(screen, () => closed);
			assert.ok(closed, "The test should close the rule editor");
			return promise;
		},
	};
}

export const down = "\x1b[B";
export const up = "\x1b[A";
export const enter = "\r";
export const ctrlEnter = "\x1b[13;5u";
export const tab = "\t";
export const backTab = "\x1b[Z";
export const esc = "\x1b";
export const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
export const right = "\x1b[C";
export const left = "\x1b[D";
export const pageDown = "\x1b[6~";

export function bashApprovalWithEditor(
	ui: Pick<ExtensionContext["ui"], "custom">,
	approve: (screen: Screen) => void,
): Pick<ExtensionContext["ui"], "custom"> {
	const approval = customUI(approve, undefined, "Allow bash command?");
	return { custom: (factory, options) => (options?.blocked?.message === "Allow bash command?" ? approval : ui).custom(factory, options) };
}

export function control(screen: Screen) {
	const content = () => stripTerminalSequences(screen.render(100).join("\n"))
		.replace(/^(> |  )(\[[^\n]*?\]) +/gm, "$1$2 ");
	return {
		press: (...keys: string[]) => keys.forEach((key) => screen.handleInput!(key)),
		view: content,
		rows: () => content().split("\n")
			.filter((line) => /^(?:> |  (?!Scope   ))/.test(line)).map((line) => line.slice(2)),
		select: (label: string) => {
			for (let i = 0; i < 100; i++) {
				const selected = content().split("\n").find((line) => line.startsWith("> "))?.slice(2);
				if (selected === label || (selected?.startsWith(label) && selected.slice(label.length).trim() === "[Ctrl+Enter]")) {
					screen.handleInput!(enter);
					return;
				}
				screen.handleInput!(down);
			}
			assert.fail(`Menu row not found: ${label}`);
		},
	};
}

export function bashTui(
	approvals: string[],
	edit: (screen: Screen, closed: () => boolean) => void,
): Pick<ExtensionContext["ui"], "custom"> {
	return bashApprovalWithEditor(customUI(edit), (screen) => {
		const choice = approvals.shift();
		for (let i = 0; i < 4; i++) {
			const rendered = stripTerminalSequences(screen.render(120).join("\n"));
			if (rendered.split("\n").includes(`→ ${choice}`)) {
				screen.handleInput!(enter);
				return;
			}
			screen.handleInput!(down);
		}
		assert.fail(`Bash approval action not found: ${choice}`);
	});
}
