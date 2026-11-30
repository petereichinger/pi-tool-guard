import { join, parse, resolve } from "node:path";
import { standaloneAssignments } from "./bash-assignment.ts";
import { expandLiteralBraceArgument } from "./bash-brace-expansion.ts";
import { physicalShellPath, shellDirectory } from "./shell-path.ts";
import { isSimplePathGlob, staticShellWord } from "./shell-word.ts";
import { sameShellNode } from "./shell-node.ts";
import { isBashStderrToStdoutRedirect } from "./bash-write-redirect.ts";

export type BashCommandContext = { cwd: string; env: Record<string, string | undefined>; exportedNames: ReadonlySet<string>; pipelineStage?: true };
type Outcomes = { success?: BashCommandContext; failure?: BashCommandContext };

const SHELL_CONTEXT_COMMANDS = new Set([
	".", "source", "eval", "exec", "command", "builtin", "export", "unset", "set", "shopt",
	"declare", "typeset", "local", "readonly", "read", "readarray", "mapfile", "printf", "let",
	"getopts", "wait", "shift", "pushd", "popd", "alias", "unalias", "enable", "hash", "trap", "fc", "bind",
]);

function commandName(node: any): string | undefined {
	const name = node.childForFieldName?.("name");
	return name ? staticShellWord(name.text) : undefined;
}

function preservesSetContext(node: any, context: BashCommandContext | undefined): boolean {
	const name = node.childForFieldName("name");
	const args = node.namedChildren.filter((child: any) => !sameShellNode(child, name) && child.type !== "comment");
	return staticShellWord(args[0]?.text ?? "", context?.env) === "-o" && (args.length === 1 ||
		(args.length === 2 && staticShellWord(args[1].text, context?.env) === "pipefail"));
}

function merge(a: BashCommandContext | undefined, b: BashCommandContext | undefined): BashCommandContext | undefined {
	if (a === b) return a;
	if (!a || !b || a.cwd !== b.cwd) return undefined;
	return Object.keys({ ...a.env, ...b.env }).every((key) => a.env[key] === b.env[key]) ? a : undefined;
}

async function physicalDirectory(path: string): Promise<string> {
	const { root } = parse(path);
	let directory = await shellDirectory(root);
	for (const part of path.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : /\//).filter(Boolean)) {
		directory = await shellDirectory(join(directory, part));
	}
	return directory;
}

async function cdDestination(node: any, context: BashCommandContext | undefined, destinations?: Map<number, string>): Promise<BashCommandContext | undefined> {
	if (!context || context.env.CDPATH || context.exportedNames.has("BASH_FUNC_cd%%") || node.hasError) return undefined;
	const { cwd, env } = context;
	const name = node.childForFieldName("name");
	const children = node.namedChildren ?? [];
	if (children.some((child: any) => child.type === "variable_assignment")) return undefined;
	let physical = false;
	let optionsEnded = false;
	let destination: string | undefined;
	for (const child of children) {
		if (sameShellNode(child, name) || child.type === "file_redirect" || child.type === "comment") continue;
		const value = staticShellWord(child.text, env);
		if (value === undefined) return undefined;
		if (!optionsEnded && value === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && /^-[LPe]+$/.test(value)) {
			for (const flag of value.slice(1)) {
				if (flag === "P") physical = true;
				else if (flag === "L") physical = false;
			}
			continue;
		}
		if ((!optionsEnded && value.startsWith("-")) || destination !== undefined) return undefined;
		destination = value;
	}
	if (!destination) return undefined;
	try {
		const base = physical ? await shellDirectory(cwd) : cwd;
		const path = physicalShellPath(base, destination);
		const logical = resolve(path);
		const canonical = physical ? await physicalDirectory(path) : await shellDirectory(logical);
		const nextCwd = physical ? canonical : logical;
		destinations?.set(node.startIndex, canonical);
		return { ...context, cwd: nextCwd, env: { ...env, PWD: nextCwd.replaceAll("\\", "/"), OLDPWD: cwd.replaceAll("\\", "/") } };
	} catch {
		return undefined;
	}
}

function collectSimplePipelineStages(node: any, stages: any[]): boolean {
	if (node.hasError) return false;
	if (node.type === "command" || node.type === "test_command") {
		stages.push(node);
		return true;
	}
	if (node.type === "pipeline") {
		return node.namedChildren.filter((child: any) => child.type !== "comment")
			.every((child: any) => collectSimplePipelineStages(child, stages));
	}
	if (node.type === "redirected_statement") {
		const body = node.childForFieldName("body");
		return body && node.namedChildren.every((child: any) => sameShellNode(child, body) || child.type === "file_redirect") &&
			collectSimplePipelineStages(body, stages);
	}
	return false;
}

export type BashRedirectOwner = { context: BashCommandContext; lastStage: number };

function listTail(node: any): any {
	while (node?.type === "list") node = node.namedChildren.filter((child: any) => child.type !== "comment").at(-1);
	return node;
}

export async function bashCommandContexts(
	root: any,
	cwd?: string,
	redirectOwners?: Map<number, BashRedirectOwner>,
	startupEnv?: NodeJS.ProcessEnv,
	cdDestinations?: Map<number, string>,
): Promise<Map<number, BashCommandContext | undefined>> {
	const contexts = new Map<number, BashCommandContext | undefined>();
	const markUnknown = (node: any) => {
		if (node.type === "command" || node.type === "declaration_command") contexts.set(node.startIndex, undefined);
		for (const child of node.namedChildren ?? []) markUnknown(child);
	};
	const visit = async (node: any, current: BashCommandContext | undefined): Promise<Outcomes> => {
		if (node.hasError) {
			markUnknown(node);
			return {};
		}
		if (node.type === "program") {
			let state = current;
			for (const child of node.namedChildren ?? []) {
				if (child.type === "comment") continue;
				const outcomes = await visit(child, state);
				state = merge(outcomes.success, outcomes.failure);
			}
			return { success: state, failure: state };
		}
		if (node.type === "list") {
			const [left, right] = (node.namedChildren ?? []).filter((child: any) => child.type !== "comment");
			const operator = (node.children ?? []).find((child: any) => child.type === "&&" || child.type === "||")?.type;
			if (!left || !right || !operator) {
				markUnknown(node);
				return {};
			}
			const before = await visit(left, current);
			const after = await visit(right, operator === "&&" ? before.success : before.failure);
			return operator === "&&"
				? { success: after.success, failure: merge(before.failure, after.failure) }
				: { success: merge(before.success, after.success), failure: after.failure };
		}
		if (node.type === "pipeline" || (node.type === "redirected_statement" && node.childForFieldName("body")?.type === "pipeline")) {
			const stages: any[] = [];
			if (current && collectSimplePipelineStages(node, stages)) {
				for (const stage of stages) {
					contexts.set(stage.startIndex, { ...current, pipelineStage: true });
					if (commandName(stage) === "cd") await cdDestination(stage, current, cdDestinations);
				}
				if (node.type === "redirected_statement" && stages.length) {
					redirectOwners?.set(node.endIndex, { context: current, lastStage: stages.at(-1).startIndex });
				}
				// A supplied sanitized startup environment guarantees lastpipe is off.
				if (startupEnv !== undefined) return { success: current, failure: current };
			} else markUnknown(node);
			return {};
		}
		if (node.type === "redirected_statement") {
			const body = node.childForFieldName("body");
			const redirects = node.namedChildren.filter((child: any) => child.type === "file_redirect");
			const staticRedirects = redirects.every((redirect: any) => {
				const destination = redirect.childForFieldName("destination");
				return destination && redirect.childrenForFieldName("destination").length === 1 &&
					staticShellWord(destination.text, current?.env) !== undefined;
			});
			if (body && staticRedirects && node.namedChildren.every((child: any) => sameShellNode(child, body) || child.type === "file_redirect")) {
				if (body.type === "command" || body.type === "test_command") {
					const outcomes = await visit(body, current);
					return { success: outcomes.success, failure: merge(current, outcomes.failure) };
				}
				if (redirectOwners && body.type === "list") {
					// Tree-sitter attaches a trailing redirect to the list, but Bash opens it
					// for the final command or pipeline, if that part of the list executes.
					const tail = listTail(body);
					const stages: any[] = [];
					if (tail && ["command", "test_command", "pipeline"].includes(tail.type) && collectSimplePipelineStages(tail, stages)) {
						const outcomes = await visit(body, current);
						const lastStage = stages.at(-1)?.startIndex;
						const context = contexts.get(lastStage);
						if (context) redirectOwners.set(node.endIndex, { context, lastStage });
						return { success: outcomes.success, failure: merge(context, outcomes.failure) };
					}
				}
			}
		}
		if (node.type === "variable_assignment" || node.type === "variable_assignments") {
			contexts.set(node.startIndex, current);
			const assignments = standaloneAssignments(node);
			// Carry forward only modeled local values. Other names may affect shell behavior;
			// the System rule separately decides whether the current assignment needs approval.
			if (!current || !assignments || ["BASH_ENV", "ENV", "SHELLOPTS"].some((name) => current.exportedNames.has(name)) ||
				assignments.some(({ name, value }) =>
				value === "unknown" || !/^[a-z_][a-zA-Z0-9_]*$/.test(name) || name === "_" ||
				name === "auto_resume" || name === "histchars" || current.exportedNames.has(name))) return {};
			const env = { ...current.env };
			for (const assignment of assignments) env[assignment.name] = assignment.value === "literal" ? assignment.literal : undefined;
			const next = { ...current, env };
			return { success: next, failure: next };
		}
		if (node.type === "test_command" && !node.descendantsOfType("command_substitution").length) {
			contexts.set(node.startIndex, current);
			return {};
		}
		if (node.type === "command" && !node.descendantsOfType("command_substitution").length) {
			contexts.set(node.startIndex, current);
			const name = commandName(node);
			if (name === "cd") return { success: await cdDestination(node, current, cdDestinations), failure: current };
			if (name === "set" && current && !current.exportedNames.has("BASH_FUNC_set%%") && preservesSetContext(node, current)) {
				const args = node.namedChildren.filter((child: any) => !sameShellNode(child, node.childForFieldName("name")) && child.type !== "comment");
				const next = args.length === 2 && current.env.SHELLOPTS !== undefined
					? { ...current, env: { ...current.env, SHELLOPTS: [...new Set([...current.env.SHELLOPTS.split(":"), "pipefail"])].sort().join(":") } }
					: current;
				return { success: next, failure: next };
			}
			const changesContext = !name || SHELL_CONTEXT_COMMANDS.has(name) ||
				current?.exportedNames.has(`BASH_FUNC_${name}%%`) ||
				(node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment" ||
					(!isBashStderrToStdoutRedirect(child) && staticShellWord(child.text, current?.env) === undefined && !isSimplePathGlob(child.text) &&
						expandLiteralBraceArgument(child.text) === undefined));
			const state = changesContext ? undefined : current;
			return { success: state, failure: state };
		}
		markUnknown(node);
		return {};
	};
	const environment = startupEnv ?? process.env;
	await visit(root, cwd ? { cwd, env: { ...environment, PWD: cwd.replaceAll("\\", "/") },
		exportedNames: new Set(Object.keys(environment).filter((name) => environment[name] !== undefined)) } : undefined);
	return contexts;
}
