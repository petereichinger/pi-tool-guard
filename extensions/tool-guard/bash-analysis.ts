import { bashArgumentCommandFromNode, bashArgumentCommandFromRoot, bashArgumentCommandReader, type BashArgumentCommand } from "./bash-argument-rules.ts";
import { standaloneAssignments } from "./bash-assignment.ts";
import { expandLiteralBraceArgument, MAX_BRACE_WORDS } from "./bash-brace-expansion.ts";
import { analyzeBashRemove } from "./bash-remove.ts";
import { analyzeGitInvocation, type GitAnalysisDetails } from "./git-analysis.ts";
import { bashCommandContexts, type BashCommandContext, type BashRedirectOwner } from "./bash-context.ts";
import type { CliCommandFacts } from "./bash-cli-rule.ts";
import { isSimplePathGlob, staticShellWord } from "./shell-word.ts";
import { isInside } from "./path-policy.ts";
import { shellDirectory } from "./shell-path.ts";
import { getBashParser } from "./tree-sitter.ts";
import { bashWriteRedirect, isBashDiscardDestination, isBashStderrToStdoutRedirect, type BashWriteRedirect } from "./bash-write-redirect.ts";
import type { BashAnalysisEvaluation, BashCommandRisk, BashAnalysis } from "./types.ts";

function isDiscardRedirect(node: any): boolean {
	const operator = (node.children ?? []).find((child: any) => [">", ">>", "&>", "&>>"].includes(child.type))?.type;
	return (
		[">", ">>", "&>", "&>>"].includes(operator) &&
		node.childrenForFieldName("destination").length === 1 &&
		isBashDiscardDestination(node.childForFieldName("destination")?.text ?? "")
	);
}

function hasWritingRedirectNode(node: any, separateRedirects?: ReadonlySet<number>): boolean {
	if (node.type === "file_redirect") {
		if (separateRedirects?.has(node.startIndex) || isDiscardRedirect(node) || isBashStderrToStdoutRedirect(node)) return false;
		return (node.children ?? []).some((child: any) => [">", ">>", ">|", "&>", "&>>", "<>", ">&"].includes(child.type));
	}
	return (node.children ?? []).some((child: any) => hasWritingRedirectNode(child, separateRedirects));
}

function getCommandName(node: any): string | null {
	const fieldName = node.childForFieldName?.("name");
	return fieldName ? staticShellWord(fieldName.text) ?? null : null;
}

function blockedBuiltin(node: any, env: NodeJS.ProcessEnv): string | undefined {
	const name = node.childForFieldName?.("name");
	if (!name) return undefined;
	const words = [name, ...commandArgumentNodes(node)].map((word) => staticShellWord(word.text, env));
	let index = 0;
	while (words[index] === "command" || words[index] === "builtin") {
		const wrapper = words[index++];
		while (words[index]?.startsWith("-")) {
			const option = words[index++];
			if (option === "--") break;
			if (wrapper !== "command" || !/^-p+$/.test(option!)) return undefined;
		}
	}
	const candidate = words[index++];
	if (!candidate || !["source", ".", "eval", "shopt"].includes(candidate)) return undefined;
	const args = words.slice(index);
	if (args.length === 1 && args[0] === "--help") return undefined;
	if (candidate === "shopt" && args.every((arg) => arg !== undefined)) {
		let mutates = false;
		let operands = false;
		for (const arg of args as string[]) {
			if (/^-[pqsuo]+$/.test(arg) && !operands) mutates ||= /[su]/.test(arg);
			else operands = true;
		}
		if (!mutates || !operands) return undefined;
	}
	return candidate;
}

function getCommandSegmentNode(node: any): any {
	return node.parent?.type === "redirected_statement" ? node.parent : node;
}

function directFileRedirects(node: any, segment = node): any[] {
	const owners = node === segment ? [node] : [node, segment];
	return owners.flatMap((owner) => owner.namedChildren.filter((child: any) => child.type === "file_redirect"));
}

function withoutRedirects(owner: any, redirects: any[]): string {
	let text = owner.text;
	for (const { startIndex, endIndex } of redirects.toSorted((a, b) => b.startIndex - a.startIndex)) {
		text = `${text.slice(0, startIndex - owner.startIndex)} ${text.slice(endIndex - owner.startIndex)}`;
	}
	return text.trim();
}

function bracketArguments(node: any, env: NodeJS.ProcessEnv): (string | undefined)[] | undefined {
	const [opening, expression, closing] = node.children;
	if (opening?.type !== "[") return undefined;
	if (node.children.length === 2 && expression?.type === "]") return ["]"];
	if (node.children.length !== 3 || closing?.type !== "]" || expression?.type !== "unary_expression") return undefined;
	const [operator, operand] = expression.children;
	if (expression.children.length !== 2 || operator?.type !== "test_operator" || !operand) return undefined;
	return [operator.text, staticShellWord(operand.text, env), "]"];
}

type CliArguments = Pick<CliCommandFacts, "argv" | "absolutePathGlobIndexes" | "relativePathGlobIndexes" | "withoutBraceExpansion">;

function cliArguments(node: any, executable: string, env: BashCommandContext["env"]): CliArguments | undefined {
	const argv: string[] = [];
	const literalArgv: string[] = [];
	const absoluteGlobs = new Set<number>();
	const literalAbsoluteGlobs = new Set<number>();
	const relativeGlobs = new Set<number>();
	const literalRelativeGlobs = new Set<number>();
	const supportsExpansion = !["git", "cd", "ssh"].includes(executable);
	let remaining = MAX_BRACE_WORDS;
	for (const { text } of commandArgumentNodes(node)) {
		const known = staticShellWord(text, env);
		if (known !== undefined) {
			argv.push(known);
			literalArgv.push(known);
			continue;
		}
		if (isSimplePathGlob(text)) {
			if (text.startsWith("/")) {
				absoluteGlobs.add(argv.length);
				literalAbsoluteGlobs.add(literalArgv.length);
			} else if (supportsExpansion && !/^[-*?]/.test(text)) {
				// A fixed, non-dash prefix prevents any match from becoming an option.
				relativeGlobs.add(argv.length);
				literalRelativeGlobs.add(literalArgv.length);
			} else return undefined;
			argv.push(text);
			literalArgv.push(text);
			continue;
		}
		if (!supportsExpansion) return undefined;
		const expanded = expandLiteralBraceArgument(text, remaining);
		if (!expanded) return undefined;
		remaining -= expanded.length;
		argv.push(...expanded);
		literalArgv.push(text);
	}
	return {
		argv,
		...(absoluteGlobs.size ? { absolutePathGlobIndexes: absoluteGlobs } : {}),
		...(relativeGlobs.size ? { relativePathGlobIndexes: relativeGlobs } : {}),
		...(remaining < MAX_BRACE_WORDS ? { withoutBraceExpansion: {
			argv: literalArgv,
			...(literalAbsoluteGlobs.size ? { absolutePathGlobIndexes: literalAbsoluteGlobs } : {}),
			...(literalRelativeGlobs.size ? { relativePathGlobIndexes: literalRelativeGlobs } : {}),
		} } : {}),
	};
}

function simpleCommandContext(node: any, context: BashCommandContext | undefined, separatedLists: ReadonlySet<number>): context is BashCommandContext {
	if (!context || (node.type !== "command" && node.type !== "test_command") || node.hasError) return false;
	const segment = getCommandSegmentNode(node);
	for (let parent = segment.parent; parent; parent = parent.parent) {
		if (parent.type === "program" || parent.type === "list" ||
			(parent.type === "redirected_statement" && separatedLists.has(parent.endIndex))) continue;
		// Redirects attached to a whole pipeline remain separate checks in collectUnrepresentedRisks.
		if (context.pipelineStage && (parent.type === "pipeline" ||
			(parent.type === "redirected_statement" && parent.childForFieldName("body")?.type === "pipeline"))) continue;
		return false;
	}
	return true;
}

function cliCommandFacts(node: any, context: BashCommandContext | undefined, separateRedirects: ReadonlySet<number>, separatedLists: ReadonlySet<number>): CliCommandFacts | undefined {
	if (!simpleCommandContext(node, context, separatedLists)) return undefined;
	const segment = getCommandSegmentNode(node);
	if ((node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) return undefined;
	const bracket = node.type === "test_command";
	const executable = bracket ? "[" : getCommandName(node);
	if (!executable) return undefined;
	const bracketArgv = bracket ? bracketArguments(node, context.env) : undefined;
	const args = bracket
		? bracketArgv?.every((value): value is string => value !== undefined) ? { argv: bracketArgv } : undefined
		: cliArguments(node, executable, context.env);
	if (!args) return undefined;
	let redirects: CliCommandFacts["redirects"] = "none";
	for (const redirect of segment.descendantsOfType("file_redirect")) {
		if (separateRedirects.has(redirect.startIndex) || isBashStderrToStdoutRedirect(redirect)) continue;
		const destination = redirect.childForFieldName("destination");
		const operator = (redirect.children ?? []).find((child: any) =>
			["<", ">", ">>", ">|", "&>", "&>>", "<>", ">&", "<&"].includes(child.type))?.type;
		if (!destination || redirect.childrenForFieldName("destination").length !== 1 ||
			staticShellWord(destination.text, context.env) === undefined || !operator || [">&", "<&"].includes(operator)) {
			redirects = "unknown";
			break;
		}
		if (operator === "<") {
			if (redirects === "none") redirects = "read";
		} else if (isDiscardRedirect(redirect)) {
			if (redirects !== "write") redirects = "discard";
		} else redirects = "write";
	}
	if (segment.descendantsOfType(["heredoc_redirect", "herestring_redirect"]).length) redirects = "unknown";
	return { executable, ...args, redirects,
		envKeys: new Set(Object.keys(context.env).filter((key) => context.env[key] !== undefined)) };
}

function riskForCommand(node: any, env: NodeJS.ProcessEnv): BashCommandRisk {
	const segment = getCommandSegmentNode(node);
	const resolvedName = getCommandName(node);
	const name = resolvedName ?? "dynamic";
	const blocked = blockedBuiltin(node, env);
	const risk = { command: segment.text.trim(), name, ...(blocked ? { blockedBuiltin: blocked } : {}) };
	if (hasWritingRedirectNode(segment)) return { ...risk, reason: "writes via shell redirection" };
	if (node.type !== "command" || !resolvedName) return { ...risk, reason: "shell command cannot be resolved statically" };
	if (segment.descendantsOfType("file_redirect").some((redirect: any) => {
		const destination = redirect.childForFieldName("destination");
		return !destination || staticShellWord(destination.text, env) === undefined;
	})) return { ...risk, reason: "shell redirection cannot be resolved statically" };
	if ((node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) {
		return { ...risk, reason: "inline shell environment assignment" };
	}
	if (commandArgumentNodes(node).some((argument) => staticShellWord(argument.text, env) === undefined)) {
		return { ...risk, reason: "command arguments use unresolved shell expansion" };
	}
	return { ...risk, reason: "no matching Bash allow rule" };
}

function collectCommandNodes(node: any, output: any[]) {
	if (node.type === "command" || node.type === "test_command" || node.type === "declaration_command" || node.type === "unset_command") {
		output.push(node);
	}
	for (const child of node.children ?? []) collectCommandNodes(child, output);
}

const SHELL_STRUCTURE_NODES = new Set([
	"program", "list", "pipeline", "negated_command", "compound_statement", "subshell",
	"if_statement", "elif_clause", "else_clause", "while_statement", "do_group", "redirected_statement",
]);

function redirectStatementKey(node: { startIndex: number; endIndex: number }): string {
	return `${node.startIndex}:${node.endIndex}`;
}

type PositionedRisk = { start: number; end: number; rows: BashCommandRisk[] };

function collectUnrepresentedRisks(
	node: any,
	risks: PositionedRisk[],
	representedRedirects: Set<string>,
	contexts: Map<number, BashCommandContext | undefined>,
	separateRedirects: ReadonlySet<number>,
	env: NodeJS.ProcessEnv,
): void {
	if (["command", "test_command", "declaration_command", "unset_command", "comment"].includes(node.type)) return;
	if (node.type === "file_redirect") {
		if (separateRedirects.has(node.startIndex) || isBashStderrToStdoutRedirect(node)) return;
		if (node.parent?.type === "redirected_statement" && representedRedirects.has(redirectStatementKey(node.parent))) return;
		const destination = node.childForFieldName("destination");
		if ((node.children.some((child: any) => child.type === "<") || isDiscardRedirect(node)) &&
			destination && node.childrenForFieldName("destination").length === 1 && staticShellWord(destination.text, env) !== undefined) return;
	} else if (SHELL_STRUCTURE_NODES.has(node.type)) {
		for (const child of node.namedChildren ?? []) collectUnrepresentedRisks(child, risks, representedRedirects, contexts, separateRedirects, env);
		return;
	}
	const risk: BashCommandRisk = { command: node.text.trim(), name: node.type,
		reason: `shell construct cannot be fully analyzed: ${node.type}` };
	const context = contexts.get(node.startIndex);
	const assignments = context && standaloneAssignments(node);
	if (context && assignments && isInSimpleCommandList(node)) {
		risk.assignmentFacts = {
			assignments: assignments.map(({ name, value }) => ({ name, value })),
			exportedNames: context.exportedNames,
		};
		risk.reason = "shell assignment has no matching Bash allow rule";
	}
	risks.push({ start: node.startIndex, end: node.endIndex, rows: [risk] });
}

function isInSimpleCommandList(node: any): boolean {
	for (let parent = node.parent; parent; parent = parent.parent) {
		if (parent.type !== "program" && parent.type !== "list") return false;
	}
	return true;
}

const SEPARATORS = new Set([";", "&&", "||", "|", "|&", "&"]);

function sourceOrderedRisks(root: any, risks: PositionedRisk[]): BashCommandRisk[] {
	const separators: { start: number; end: number; text: string }[] = [];
	const scan = (node: any) => {
		if (node.type === "comment") return;
		if (!node.isNamed && SEPARATORS.has(node.type) && node.text === node.type) {
			separators.push({ start: node.startIndex, end: node.endIndex, text: node.type });
			return;
		}
		for (const child of node.children ?? []) scan(child);
	};
	scan(root);
	let previousEnd = 0;
	let nextSeparator = 0;
	return risks.sort((a, b) => a.start - b.start || b.end - a.end).flatMap(({ start, end, rows }) => {
		let splitter: string | undefined;
		while (nextSeparator < separators.length && separators[nextSeparator]!.end <= start) {
			const separator = separators[nextSeparator++]!;
			if (separator.start >= previousEnd) splitter = separator.text;
		}
		previousEnd = Math.max(previousEnd, end);
		return splitter ? [{ ...rows[0]!, splitter }, ...rows.slice(1)] : rows;
	});
}

const SSH_OPTIONS_WITH_VALUES = new Set([
	"B", "b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "P", "p", "Q", "R", "S", "W", "w",
]);



function sshOptionConsumesNext(value: string): boolean {
	for (let index = 1; index < value.length; index += 1) {
		if (!SSH_OPTIONS_WITH_VALUES.has(value[index])) continue;
		return index === value.length - 1;
	}
	return false;
}

function commandArgumentNodes(node: any): any[] {
	const result: any[] = [];
	let foundName = false;
	for (const child of node.children ?? []) {
		if (child.type === "variable_assignment") continue;
		if (!foundName && (child.type === "command_name" || child.type === "word")) {
			foundName = true;
			continue;
		}
		if (foundName && child.isNamed && child.type !== "file_redirect") result.push(child);
	}
	return result;
}

/**
 * ssh passes all argv entries after the destination to a remote shell as one
 * space-joined string. Tree-sitter correctly sees those entries as arguments,
 * not as local shell commands, so separate the transport (through the host)
 * and reconstruct the remote command explicitly.
 */
function sshCommandParts(node: any, env: NodeJS.ProcessEnv): { transport: string; transportArgc: number; remote: string } | undefined {
	if (getCommandName(node) !== "ssh") return undefined;
	const args = commandArgumentNodes(node);
	let destinationNode: any | undefined;
	let consumeOptionValue = false;
	let index = 0;

	for (; index < args.length; index += 1) {
		const value = staticShellWord(args[index].text, env);
		if (value === undefined) return undefined;
		if (consumeOptionValue) {
			consumeOptionValue = false;
			continue;
		}
		if (value === "--") continue;
		if (value.startsWith("-") && value !== "-") {
			consumeOptionValue = sshOptionConsumesNext(value);
			continue;
		}
		destinationNode = args[index];
		index += 1;
		break;
	}
	if (!destinationNode || consumeOptionValue || index >= args.length) return undefined;

	const transportArgc = index;
	const remoteArgs: string[] = [];
	for (; index < args.length; index += 1) {
		const value = staticShellWord(args[index].text, env);
		if (value === undefined) return undefined;
		remoteArgs.push(value);
	}
	const remote = remoteArgs.join(" ").trim();
	if (!remote) return undefined;
	const transportEnd = destinationNode.endIndex - node.startIndex;
	return { transport: node.text.slice(0, transportEnd).trim(), transportArgc, remote };
}

function isStandaloneSegment(node: any, command: string, root: any): boolean {
	// Recovery and compound syntax can change how a child parses on its own.
	if (root.hasError || node.text !== command) return false;
	for (let parent = node.parent; parent; parent = parent.parent) {
		if (!["program", "list", "pipeline", "redirected_statement"].includes(parent.type)) return false;
	}
	return true;
}

async function risksForParsedCommand(command: string, parser: any, depth = 0, cwd?: string, separateWrites = false, startupEnv?: NodeJS.ProcessEnv): Promise<BashCommandRisk[]> {
	const tree = parser.parse(command);
	const root = tree.rootNode;
	const nodes: any[] = [];
	collectCommandNodes(root, nodes);
	const risks: PositionedRisk[] = [];
	const representedRedirects = new Set<string>();
	const redirectOwners = new Map<number, BashRedirectOwner>();
	const cdDestinations = new Map<number, string>();
	const contexts = await bashCommandContexts(root, cwd, separateWrites ? redirectOwners : undefined, startupEnv, cdDestinations);
	const workspace = cwd ? await shellDirectory(cwd).catch(() => undefined) : undefined;
	const separateRedirects = new Set<number>();
	const separatedLists = new Set<number>();
	const trailingWrites = new Map<number, { endIndex: number; writes: BashWriteRedirect[] }>();
	const readWriteRedirects = async (owner: any, redirects: any[], context: BashCommandContext) => {
		const writes: BashWriteRedirect[] = [];
		const removed: any[] = [];
		for (const redirect of redirects) {
			if (isDiscardRedirect(redirect)) continue;
			const write = await bashWriteRedirect(redirect, context.cwd, owner);
			if (!write) continue;
			writes.push(write);
			removed.push(redirect);
		}
		return { writes, removed };
	};
	for (const owner of root.descendantsOfType("redirected_statement")) {
		const ending = redirectOwners.get(owner.endIndex);
		if (!ending) continue;
		const redirects = directFileRedirects(owner);
		const { writes, removed } = await readWriteRedirects(owner, redirects, ending.context);
		if (!writes.length) continue;
		if (owner.childForFieldName("body")?.type === "list") {
			if (removed.length !== redirects.filter((redirect) => !isDiscardRedirect(redirect) && !isBashStderrToStdoutRedirect(redirect)).length) continue;
			separatedLists.add(owner.endIndex);
		}
		for (const redirect of removed) separateRedirects.add(redirect.startIndex);
		const previous = trailingWrites.get(ending.lastStage);
		trailingWrites.set(ending.lastStage, {
			endIndex: Math.max(previous?.endIndex ?? 0, owner.endIndex),
			writes: [...writes, ...(previous?.writes ?? [])],
		});
	}
	for (const node of nodes) {
		const segmentNode = getCommandSegmentNode(node);
		const context = contexts.get(node.startIndex);
		const sshParts = depth < 4 ? sshCommandParts(node, context?.env ?? {}) : undefined;
		const { writes, removed } = separateWrites && !sshParts && simpleCommandContext(node, context, separatedLists)
			? await readWriteRedirects(segmentNode, directFileRedirects(node, segmentNode), context)
			: { writes: [], removed: [] };
		let risk = riskForCommand(node, context?.env ?? {});
		const rawCommand = risk.command;
		const detached = !sshParts && simpleCommandContext(node, context, separatedLists)
			? [...removed, ...directFileRedirects(node, segmentNode).filter(isBashStderrToStdoutRedirect)] : removed;
		if (detached.length) {
			for (const redirect of detached) separateRedirects.add(redirect.startIndex);
			risk = { ...risk, command: withoutRedirects(segmentNode, detached), originalCommand: rawCommand };
		}
		let facts = cliCommandFacts(node, context, separateRedirects, separatedLists);
		if (facts?.executable === "rm" && context) {
			const removal = await analyzeBashRemove(facts, context);
			if (removal) risk.removal = removal;
		}
		if (facts?.withoutBraceExpansion && risk.reason === "command arguments use unresolved shell expansion") {
			risk.reason = "no matching Bash allow rule";
		}
		let argumentCommand: BashArgumentCommand | null | undefined;
		if (risk.name === "git") {
			if (facts) risk.originalCliFacts = facts;
			const details: GitAnalysisDetails = {};
			const git = await analyzeGitInvocation(node, context?.cwd, context?.env ?? {}, details, detached.length ? separateRedirects : undefined);
			if (facts && git.target) {
				const normalized = parser.parse(git.command);
				try {
					const normalizedRoot = normalized.rootNode;
					const normalizedNodes: any[] = [];
					collectCommandNodes(normalizedRoot, normalizedNodes);
					argumentCommand = bashArgumentCommandFromRoot(git.command, normalizedRoot) ?? null;
					const argv = normalizedNodes.length === 1 && !normalizedRoot.hasError
						? commandArgumentNodes(normalizedNodes[0]).map((argument) => staticShellWord(argument.text, context?.env))
						: undefined;
					facts = argv && argv.every((value) => value !== undefined)
						? { ...facts, argv: argv as string[], gitTargetResolved: true,
							...(!details.externalHelpersPossible ? { gitExternalHelpersAbsent: true }
								: !details.otherExternalHelpersPossible ? { gitOnlyStandardHelpers: true } : {}) }
						: undefined;
				} finally {
					normalized.delete?.();
				}
			}
			risk = { ...risk, command: git.target || !detached.length ? git.command : risk.command, originalCommand: rawCommand,
				git: { target: git.target, error: git.error } };
		}
		const destination = cdDestinations.get(node.startIndex);
		if (destination) {
			risk.cdDestination = destination;
			if (facts?.executable === "cd" && workspace) {
				facts = { ...facts, cwdDestination: isInside(workspace, destination) ? "inside" : "outside" };
			}
		}
		if (!context && risk.reason === "no matching Bash allow rule") risk.reason = "shell working directory or environment is unknown";
		const trailing = trailingWrites.get(node.startIndex);
		if (trailing) {
			risk.originalCommand = command.slice(segmentNode.startIndex, trailing.endIndex).trim();
		}
		if (writes.length || trailing) {
			risk.writeRedirects = [...writes, ...(trailing?.writes ?? [])];
			if (risk.reason === "writes via shell redirection" && !hasWritingRedirectNode(segmentNode, separateRedirects)) {
				risk.reason = "no matching Bash allow rule";
			}
		}
		if (sshParts) risk = { ...risk, command: sshParts.transport,
			...(facts ? { cliFacts: { ...facts, argv: facts.argv.slice(0, sshParts.transportArgc) } } : {}) };
		else {
			if (segmentNode.type === "redirected_statement") representedRedirects.add(redirectStatementKey(segmentNode));
			if (facts) risk = { ...risk, cliFacts: facts };
		}
		if (argumentCommand === undefined && isStandaloneSegment(segmentNode, risk.command, root)) {
			argumentCommand = bashArgumentCommandFromNode(segmentNode) ?? null;
		}
		risk.getArgumentCommand = bashArgumentCommandReader(parser, risk.command, argumentCommand);
		const rows = [risk];
		if (sshParts) {
			const remoteRisks = await risksForParsedCommand(sshParts.remote, parser, depth + 1);
			if (remoteRisks.length > 0) {
				remoteRisks[0] = { ...remoteRisks[0], splitter: "ssh remote →" };
				rows.push(...remoteRisks);
			}
		}
		risks.push({ start: node.startIndex, end: segmentNode.endIndex, rows });
	}
	if (!root.hasError) collectUnrepresentedRisks(root, risks, representedRedirects, contexts, separateRedirects, startupEnv ?? {});
	const ordered = sourceOrderedRisks(root, risks);
	for (const item of ordered) {
		item.getArgumentCommand ??= bashArgumentCommandReader(parser, item.command,
			item.command === command ? bashArgumentCommandFromRoot(command, root) ?? null : undefined);
	}
	if (root.hasError) ordered.push({ command, name: "unknown", reason: "bash syntax contains parser errors" });
	return ordered;
}

export async function analyzeBash(command: string, cwd: string = process.cwd(), separateWrites = false, startupEnv?: NodeJS.ProcessEnv): Promise<BashAnalysis> {
	const { parser, error: loadError } = await getBashParser();
	if (!parser) {
		return {
			parserAvailable: false,
			error: loadError,
			commands: [{ command, name: "unknown", reason: `tree-sitter bash parser unavailable${loadError ? `: ${loadError.split("\n")[0]}` : ""}` }],
		};
	}

	try {
		return { parserAvailable: true, commands: await risksForParsedCommand(command, parser, 0, cwd, separateWrites, startupEnv) };
	} catch (error: any) {
		return {
			parserAvailable: false,
			error: error?.message,
			commands: [{ command, name: "unknown", reason: "failed to parse bash command" }],
		};
	}
}

export function formatPendingBashCommands(evaluation: BashAnalysisEvaluation, analysis: BashAnalysis): string {
	const pending = new Set(evaluation.pendingDangerous.map(({ index }) => index));
	const lines = evaluation.commands.map(({ index, command, splitter, reason }) => {
		const text = splitter ? `${splitter} ${command}` : command;
		return pending.has(index) ? `⚠️ ${text}\n    Approval required: ${reason}` : `✅ ${text}`;
	});
	if (!analysis.parserAvailable && analysis.error) lines.push(`⚠️ Parser error: ${analysis.error}`);
	return lines.join("\n");
}
