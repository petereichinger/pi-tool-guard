import { dirname, resolve } from "node:path";
import { editBashArgumentRule } from "./argument-rule-ui.ts";
import { findBashArgumentCandidates } from "./bash-argument-rules.ts";
import { canonicalizeForPolicy, isInside, stripAtPrefix } from "./path-policy.ts";
import { formatDisplayedBashCommand } from "./rule-utils.ts";
import type {
	BashAnalysis,
	BashAnalysisEvaluation,
	BashDialogDecision,
	BashRuleScope,
	FileMutationDecision,
	LoadedConfigState,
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

export async function selectGitTargetDecision(
	ctx: any,
	command: string,
	target: { gitDir: string; workTree?: string } | undefined,
	error: string | undefined,
	config: LoadedConfigState,
): Promise<{ type: "allow-once" | "block" } | { type: "save"; scope: BashRuleScope } | undefined> {
	const title = `Allow Git target?\n\nCommand: ${command}\n\n${target
		? `Git directory: ${target.gitDir}\nWorktree: ${target.workTree ?? "(bare repository)"}`
		: `Unknown target: ${error ?? "cannot resolve Git target"}`}\n\nThis approves the target only, not the command.`;
	const action = await selectAction(ctx, title, [
		{ label: "Allow once", value: "once" },
		{ label: "Deny", value: "deny" },
		...(target ? [{ label: "Save Git target allow…", value: "save" }] : []),
	]);
	if (action === "once") return { type: "allow-once" };
	if (action !== "save") return { type: "block" };
	const scopes: BashRuleScope[] = ["session", "directory", ...(config.repoLocation ? ["repo" as const] : []), "global"];
	const scope = await ctx.ui.select(`Save Git target allow scope\n\nCommand: ${command}`, scopes);
	return scopes.includes(scope) ? { type: "save", scope } : undefined;
}

export async function editRegexRule(
	ctx: any,
	title: string,
	subCommand: string,
	initialValue: string,
): Promise<string | undefined> {
	const contextualTitle = `${title}\n\nCommand: ${subCommand}`;
	return ctx.ui.editor(contextualTitle, initialValue);
}

async function selectFileMutationDecisionDialog(
	ctx: any,
	targetReal: string,
	actionChoices: DialogChoice<FileMutationDecision>[],
	scopeChoices: BashRuleScope[],
): Promise<FileMutationDecision | undefined> {
	const actionChoice = await selectAction(
		ctx,
		`Allow write?\n\n${themed(ctx, "mdCode", targetReal)}`,
		actionChoices,
	);
	if (!actionChoice || actionChoice.type !== "save") return actionChoice;

	const scope = await ctx.ui.select("Save write-directory allow rule scope", scopeChoices);
	if (!scope) return undefined;
	const modeChoice = await ctx.ui.select("Save write-directory allow rule mode", ["Folder of this file", "Custom path"]);
	if (!modeChoice) return undefined;
	return { type: "save", scope, mode: modeChoice === "Custom path" ? "custom" : "folder" };
}

export async function confirmFileMutation(
	ctx: any,
	_toolName: string,
	_requestedPath: string,
	targetReal: string,
	_cwdReal: string,
	config: LoadedConfigState,
	addAllowedDirectory: (scope: BashRuleScope, path: string) => Promise<void>,
) {
	if (!ctx.hasUI) return { block: true, reason: `Write/edit outside CWD blocked: ${targetReal}` } as const;

	const actionChoices: DialogChoice<FileMutationDecision>[] = [
		{ label: "Allow once", value: { type: "allow-once" } },
		{ label: "Deny", value: { type: "block" } },
		{ label: "Add rule…", value: { type: "save", scope: "session", mode: "folder" } },
	];
	const scopeChoices: BashRuleScope[] = ["session", "directory", ...(config.repoLocation ? (["repo"] as const) : []), "global"];

	const decision = await selectFileMutationDecisionDialog(ctx, targetReal, actionChoices, scopeChoices);

	if (!decision || decision.type === "block") return { block: true, reason: "Blocked by user" } as const;
	if (decision.type === "allow-once") return undefined;

	let allowedPath = dirname(targetReal);
	if (decision.mode === "custom") {
		const input = await ctx.ui.input("Path to allow writes under", allowedPath);
		if (!input) return { block: true, reason: "Blocked by user" } as const;
		allowedPath = await canonicalizeForPolicy(resolve(ctx.cwd, stripAtPrefix(input)));
	}

	if (!isInside(allowedPath, targetReal)) {
		return {
			block: true,
			reason: `Allowed path does not include requested path. Allowed path: ${allowedPath}. Requested path: ${targetReal}`,
		} as const;
	}

	try {
		await addAllowedDirectory(decision.scope, allowedPath);
		ctx.ui.notify(`Allowed writes under ${allowedPath} in ${decision.scope} scope.`, "info");
		return undefined;
	} catch (error: any) {
		ctx.ui.notify(`Could not save ${decision.scope} write rule: ${error.message}`, "error");
		return { block: true, reason: `Could not save ${decision.scope} write rule: ${error.message}` } as const;
	}
}

export async function selectBashDecision(
	ctx: any,
	evaluation: BashAnalysisEvaluation,
	analysis: BashAnalysis,
	targetIndex: number,
	config: LoadedConfigState,
	shellLabel = "Bash",
): Promise<BashDialogDecision | undefined> {
	const shellName = shellLabel.toLowerCase();
	const pendingIndexes = new Set(evaluation.pendingDangerous.map((item) => item.index));
	const commandLines = evaluation.commands.length === 0
		? [themed(ctx, "muted", " No executable commands detected")]
		: evaluation.commands.map((item) => {
			const approved = !pendingIndexes.has(item.index) && item.ruleDecision?.type !== "deny";
			const active = item.index === targetIndex;
			const marker = active ? (approved ? "→ " : "→ 󰹆") : approved ? "  " : "  󰹆";
			const stateColor = approved ? "success" : active ? "warning" : "muted";
			return `${themed(ctx, stateColor, marker)} ${themed(ctx, "mdCode", formatDisplayedBashCommand(item), active)}`;
		});
	const parserLines = analysis.parserAvailable || !analysis.error
		? []
		: [themed(ctx, "error", `Parser error: ${analysis.error}`)];
	const title = [
		`Allow ${shellName} command?`,
		"",
		...commandLines,
		"",
		evaluation.pendingDangerous.length > 1
			? "Session approval saves the highlighted command. The batch option saves all pending commands."
			: "Session approval saves the highlighted command.",
		...parserLines,
	].join("\n");
	const scopeChoices: BashRuleScope[] = ["session", "directory", ...(config.repoLocation ? ["repo" as const] : []), "global"];
	const targetCommand = evaluation.commands.find((item) => item.index === targetIndex);
	const candidates = shellLabel === "Bash" && analysis.parserAvailable && targetCommand
		? await findBashArgumentCandidates(targetCommand.command) : [];
	const actionChoices = [
		{ label: "Allow for session (exact command)", value: "session" },
		{ label: "Allow once", value: "once" },
		{ label: "Deny", value: "deny" },
		...(evaluation.pendingDangerous.length > 1
			? [{ label: "Allow all pending for session (exact commands)", value: "all" }] : []),
		...(candidates.length ? [{ label: "Allow with variable arguments…", value: "arguments" }] : []),
		{ label: "Save allow rule…", value: "custom" },
	];
	while (true) {
		const action = await selectAction(ctx, title, actionChoices);
		if (action === "session") return { type: "save", scope: "session", mode: "exact" };
		if (action === "once") return { type: "allow-once" };
		if (action === "all") return { type: "allow-session" };
		if (action === "custom") break;
		if (action !== "arguments" || !targetCommand) return { type: "block" };
		const decision = await editBashArgumentRule(ctx.ui, targetCommand.command, candidates, scopeChoices);
		if (decision) return decision;
	}

	const commandContext = targetCommand ? formatDisplayedBashCommand(targetCommand) : "dangerous command";
	const scope = await ctx.ui.select(`Save ${shellName} allow rule scope\n\nCommand: ${commandContext}`, scopeChoices);
	if (!scope) return undefined;

	const modeChoice = await ctx.ui.select(`Save ${shellName} allow rule mode\n\nCommand: ${commandContext}`, ["Exact command", "Regex rule"]);
	if (!modeChoice) return undefined;

	return {
		type: "save",
		scope,
		mode: modeChoice === "Regex rule" ? "regex" : "exact",
	};
}
