import { createHash } from "node:crypto";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { literalControls } from "./rule-editor-tui.ts";
import type { BashAnalysis } from "./types.ts";

export const APPROVAL_CONTEXT_MISMATCH = "Parent and worker Bash approval contexts differ";

export function approvalFingerprint(cwd: string, trusted: boolean, analysis: BashAnalysis): string {
	const snapshot = JSON.stringify([cwd, trusted, analysis], (_, value) => value instanceof Set ? [...value].sort() : value);
	return createHash("sha256").update(snapshot).digest("hex");
}

const forwardedContexts = new WeakSet<ExtensionContext>();

export function sessionRuleScopeNote(ctx: ExtensionContext): string | undefined {
	return forwardedContexts.has(ctx) ? "Session rules are saved in the parent." : undefined;
}

export function workerApprovalContext(ctx: ExtensionContext, pid: string, signal: AbortSignal): ExtensionContext {
	const label = literalControls(`Worker · PID ${pid}`);
	const original = ctx.ui;
	const ui: ExtensionUIContext = Object.create(original, {
		select: { value: (title: string, choices: string[], options?: Parameters<ExtensionUIContext["select"]>[2]) => original.select(
			`${label}\n${title}`, choices, { ...options, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal },
		) },
		custom: { value: async <T>(factory: Parameters<typeof original.custom<T>>[0], options: Parameters<typeof original.custom<T>>[1]) => {
			if (signal.aborted) return undefined;
			let cancel: (() => void) | undefined;
			try {
				return await original.custom<T>((tui, theme, keys, done) => {
					cancel = () => done(undefined as T);
					signal.addEventListener("abort", cancel, { once: true });
					if (signal.aborted) cancel();
					const decorate = (component: Awaited<ReturnType<typeof factory>>) => {
						if (options?.overlay) return component;
						return Object.create(component, { render: { value: (width: number) => [
							truncateToWidth(theme.fg("muted", label), width), ...component.render(width),
						] } });
					};
					const component = factory(tui, theme, keys, (result) => done(signal.aborted ? undefined as T : result));
					return component instanceof Promise ? component.then(decorate) : decorate(component);
				}, options);
			} finally {
				if (cancel) signal.removeEventListener("abort", cancel);
			}
		} },
	});
	const forwarded: ExtensionContext = Object.create(ctx, { ui: { value: ui } });
	forwardedContexts.add(forwarded);
	return forwarded;
}
