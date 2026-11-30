import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";
import { parseBashArgumentCommand } from "./bash-argument-rules.ts";
import { editShellAllowRuleTui } from "./shell-rule-tui.ts";
import { editShellAllowRule } from "./shell-rule-ui.ts";
import { literalControls } from "./rule-editor-tui.ts";
import { compileStoredBashRule, exactInvocationRule, formatDisplayedBashCommand, matchingBashRule, scopeLabels } from "./rule-utils.ts";
import { compileWritePathRule, exactWriteGlob, exactWriteRegex, matchesWritePathRule } from "./write-path-rules.ts";
import { editWriteAllowRuleTui } from "./write-rule-tui.ts";
import type {
	BashAnalysis,
	BashAnalysisEvaluation,
	BashDialogDecision,
	BashRuleScope,
	BashSetUpdate,
	LoadedConfigState,
	StoredWritePathRule,
} from "./types.ts";

type DialogChoice<T> = {
	label: string;
	value: T;
};

function themed(ctx: any, color: string, text: string, bold = false): string {
	const theme = ctx.ui?.theme;
	if (!theme?.fg) return text;
	const content = bold && theme.bold ? theme.bold(text) : text;
	return theme.fg(color, content);
}

async function selectAction<T>(ctx: any, title: string, choices: DialogChoice<T>[]): Promise<T | undefined> {
	const selected = await ctx.ui.select(title, choices.map((choice) => choice.label), { blockedKind: "permission" });
	return choices.find((choice) => choice.label === selected)?.value;
}

async function editWriteAllowRule(ctx: ExtensionContext, targetReal: string, scopes: BashRuleScope[]) {
	if (ctx.mode === "tui") return editWriteAllowRuleTui(ctx.ui, targetReal, scopes);
	const kind = await selectAction<"glob" | "regex">(ctx, "Match the resolved path", [
		{ label: "Glob", value: "glob" }, { label: "Regex", value: "regex" },
	]);
	if (!kind) return undefined;
	const scope = await selectAction(ctx, "Save write allow rule scope", scopes.map((value) => ({ label: scopeLabels[value], value })));
	if (!scope) return undefined;
	const pattern = await ctx.ui.input(`Full-path ${kind}`, kind === "glob" ? exactWriteGlob(targetReal) : exactWriteRegex(targetReal));
	return pattern === undefined ? undefined : { scope, rule: { kind, pattern } };
}

export async function confirmDirectoryAccess(
	ctx: ExtensionContext,
	directory: string | undefined,
	details: string,
	save: (action: "allow" | "deny", directory: string) => Promise<void>,
	isBypassed: () => boolean,
) {
	if (!ctx.hasUI) return { type: "no-ui" } as const;
	const destination = directory === undefined ? "Destination could not be resolved" : literalControls(directory);
	const action = await selectAction(ctx, `Allow Bash directory access?\n\n${destination}\n${literalControls(details)}`, [
		{ label: "Allow once", value: "once" },
		{ label: "Deny", value: "block" },
		...(directory === undefined ? [] : [
			{ label: "Allow directory globally", value: "allow" },
			{ label: "Deny directory globally", value: "deny" },
		]),
	]);
	if (isBypassed() || action === "once") return { type: "once" } as const;
	if (directory === undefined || (action !== "allow" && action !== "deny")) return { type: "blocked" } as const;
	try {
		await save(action, directory);
		return { type: action === "allow" ? "saved-allow" : "saved-deny" } as const;
	} catch (error) {
		return { type: "error", reason: `Could not save global directory rule: ${error instanceof Error ? error.message : String(error)}` } as const;
	}
}

export async function confirmFileMutation(
	ctx: ExtensionContext,
	targetReal: string,
	config: LoadedConfigState,
	addAllowedPath: (scope: BashRuleScope, rule: StoredWritePathRule) => Promise<void>,
	bash?: { redirects: readonly string[]; approved: (scope?: BashRuleScope, path?: string) => void; denied?: (path: string) => void },
	directory?: { save: (action: "allow" | "deny", directory: string) => Promise<void>; isBypassed: () => boolean },
) {
	if (!ctx.hasUI) return { block: true, reason: `Write/edit outside CWD blocked: ${targetReal}` } as const;

	const scopes: BashRuleScope[] = ["session"];
	if (ctx.isProjectTrusted?.()) {
		scopes.push("directory");
		if (config.repoLocation) scopes.push("repo");
	}
	scopes.push("global");
	while (true) {
		const title = bash ? "Allow Bash redirect outside the working directory?" : "Allow write outside the working directory?";
		const details = [targetReal, ...(bash?.redirects ?? [])].map((line) => themed(ctx, "mdCode", literalControls(line)));
		const parent = dirname(targetReal);
		if (directory) details.push(`Global directory rules apply to: ${literalControls(parent)}`);
		const action = await selectAction(ctx, `${title}\n\n${details.join("\n")}`, [
			{ label: "Allow for session", value: "session" },
			{ label: "Create allow rule…", value: "create" },
			{ label: "Allow once", value: "once" },
			{ label: "Deny", value: "deny" },
			...(directory ? [
				{ label: "Allow directory globally", value: "directory-allow" },
				{ label: "Deny directory globally", value: "directory-deny" },
			] : []),
		]);
		if (!action || action === "deny") return { block: true, reason: "Blocked by user" } as const;
		if (directory?.isBypassed()) return undefined;
		if (directory && (action === "directory-allow" || action === "directory-deny")) {
			try {
				const allow = action === "directory-allow";
				await directory.save(allow ? "allow" : "deny", parent);
				if (!allow) {
					bash?.denied?.(parent);
					return { block: true, reason: `Directory denied: ${parent}`, directoryDenied: true } as const;
				}
				bash?.approved("global", parent);
				ctx.ui.notify("Saved global directory allow rule.", "info");
				return undefined;
			} catch (error) {
				const reason = `Could not save global directory rule: ${error instanceof Error ? error.message : String(error)}`;
				ctx.ui.notify(literalControls(reason), "error");
				return { block: true, reason } as const;
			}
		}
		if (action === "once") {
			bash?.approved();
			return undefined;
		}
		let scope: BashRuleScope = "session";
		try {
			if (action === "create") {
				const draft = await editWriteAllowRule(ctx, targetReal, scopes);
				if (!draft) continue;
				scope = draft.scope;
				if (!matchesWritePathRule(compileWritePathRule(draft.rule, scope), targetReal)) throw new Error("The pattern must match the requested path.");
				await addAllowedPath(scope, draft.rule);
			} else await addAllowedPath(scope, { kind: "exact", pattern: targetReal });
			bash?.approved(scope);
			ctx.ui.notify(`Saved ${scope} write allow rule.`, "info");
			return undefined;
		} catch (error) {
			const reason = `Could not save ${scope} write rule: ${error instanceof Error ? error.message : String(error)}`;
			ctx.ui.notify(literalControls(reason), "error");
			return { block: true, reason } as const;
		}
	}
}

export async function selectBashDecision(
	ctx: any,
	evaluation: BashAnalysisEvaluation,
	analysis: BashAnalysis,
	targetIndex: number,
	config: LoadedConfigState,
	setUpdate?: BashSetUpdate,
): Promise<BashDialogDecision | undefined> {
	const targetCommand = evaluation.commands.find((item) => item.index === targetIndex);
	const canSave = (item: BashAnalysisEvaluation["commands"][number] | undefined) => {
		if (!analysis.parserAvailable || !item) return false;
		try {
			const entry = exactInvocationRule(item.cliFacts);
			if (!entry) return false;
			const rule = compileStoredBashRule(entry, "session", "allow");
			return matchingBashRule([rule], undefined, item.cliFacts, item.assignmentFacts) !== undefined;
		} catch {
			return false;
		}
	};
	const canSaveTarget = canSave(targetCommand);
	const canSaveBatch = evaluation.pendingDangerous.length > 1 && evaluation.pendingDangerous.every(canSave);
	const pendingIndexes = new Set(evaluation.pendingDangerous.map((item) => item.index));
	const commandLines = evaluation.commands.length === 0
		? [themed(ctx, "muted", " No executable commands detected")]
		: evaluation.commands.map((item) => {
			const approved = !pendingIndexes.has(item.index) && item.ruleDecision?.type !== "deny";
			const active = item.index === targetIndex;
			const marker = active ? (approved ? "→ " : "→ 󰹆") : approved ? "  " : "  󰹆";
			const stateColor = approved ? "success" : active ? "warning" : "muted";
			const command = `${themed(ctx, stateColor, marker)} ${themed(ctx, "mdCode", formatDisplayedBashCommand(item), active)}`;
			return pendingIndexes.has(item.index)
				? `${command}\n    ${themed(ctx, "muted", `Approval required: ${literalControls(item.reason)}`)}`
				: command;
		});
	const parserLines = analysis.parserAvailable || !analysis.error
		? []
		: [themed(ctx, "error", `Parser error: ${analysis.error}`)];
	const title = [
		"Allow bash command?",
		"",
		...commandLines,
		"",
		canSaveTarget
			? `Session approval saves the highlighted command.${canSaveBatch ? " For all pending commands, open Save allow rule…" : ""}`
			: "The highlighted command cannot be safely saved as an exact rule. Allow once does not save rules.",
		...(evaluation.commands.some(({ writeRedirects }) => writeRedirects?.length) ? ["File redirects are checked separately."] : []),
		...parserLines,
	].join("\n");
	while (true) {
		const action = await selectAction(ctx, title, [
			canSaveTarget ? { label: "Allow for this session", value: "session" } : { label: "Allow once", value: "once" },
			{ label: "Save allow rule…", value: "save" },
			...(canSaveTarget ? [{ label: "Allow once", value: "once" }] : []),
			{ label: "Deny", value: "deny" },
		]);
		if (action === "session") return { type: "save", scope: "session", mode: "exact" };
		if (action === "once") return { type: "allow-once" };
		if (action !== "save" || !targetCommand) return { type: "block" };

		const argumentCommand = analysis.parserAvailable
			? await parseBashArgumentCommand(targetCommand.command) : undefined;
		let update = setUpdate;
		if (setUpdate?.mismatch) {
			const { previous, current } = setUpdate.mismatch;
			const action = await selectAction(ctx, `Similar ${setUpdate.scope} rule\n\n${targetCommand.command}\n\nPR number: ${previous} → ${current}`, [
				{ label: "Review existing rule…", value: "review" },
				{ label: "Create a new rule…", value: "new" },
				{ label: "Back", value: "back" },
			]);
			if (!action || action === "back") continue;
			if (action === "new") update = undefined;
		}
		const scopes: BashRuleScope[] = ["session"];
		if (!update || ctx.isProjectTrusted?.()) {
			scopes.push("directory");
			if (config.repoLocation) scopes.push("repo");
		}
		scopes.push("global");
		const editRule = ctx.mode === "tui" ? editShellAllowRuleTui : editShellAllowRule;
		const decision = await editRule(ctx.ui, targetCommand.command, argumentCommand, scopes, canSaveBatch, update);
		if (decision) return decision;
	}
}
