import { resolve } from "node:path";
import { analyzeGitInvocation } from "./git-analysis.ts";
import { bashCommandContexts, type BashCommandContext } from "./bash-context.ts";
import type { CliCommandFacts } from "./bash-cli-rule.ts";
import { staticShellWord } from "./shell-word.ts";
import { isInside } from "./path-policy.ts";
import { physicalShellPath, shellDirectory } from "./shell-path.ts";
import { getBashParser } from "./tree-sitter.ts";
import type { BashAnalysisEvaluation, BashCommandRisk, BashAnalysis } from "./types.ts";

const RISKY_COMMANDS = new Set([
	"rm", "rmdir", "unlink", "shred", "truncate", "dd", "mv", "cp", "install", "mkdir", "touch", "ln",
	"chmod", "chown", "chgrp", "setfacl", "chattr", "mount", "umount", "mkfs", "fsck", "fdisk", "parted", "wipefs", "fallocate",
	"tee", "sponge", "split", "csplit", "patch", "dos2unix", "unix2dos", "rename",
	"del", "erase", "rd", "format", "diskpart", "robocopy", "xcopy", "reg", "icacls", "takeown", "taskkill", "schtasks",
	"tar", "zip", "unzip", "7z", "7za", "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd",
	"curl", "wget", "ssh", "scp", "sftp", "rsync", "ftp", "nc", "netcat", "socat",
	"kill", "pkill", "killall", "shutdown", "reboot", "systemctl", "service", "crontab", "at",
	"sh", "bash", "dash", "zsh", "ksh", "fish", "csh", "tcsh", "busybox", "powershell", "pwsh", "cmd",
	"eval", "exec", "source", ".", "builtin", "env", "sudo", "su", "doas", "runuser", "sshpass", "xargs", "parallel",
	"nohup", "timeout", "time", "watch", "nice", "ionice", "setsid", "chroot", "unshare", "nsenter",
	"python", "python2", "python3", "pypy", "pypy3", "node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "tclsh",
	"java", "jshell", "dotnet", "mono", "rscript", "osascript", "wscript", "cscript",
	"npm", "npx", "pnpm", "yarn", "pip", "pip3", "uv", "cargo", "rustup", "go", "make", "gmake", "cmake", "ninja",
	"docker", "podman", "kubectl", "helm", "terraform", "ansible", "ansible-playbook",
	"apt", "apt-get", "dpkg", "yum", "dnf", "pacman", "brew", "winget", "choco", "scoop",
	"alias", "unalias", "enable", "hash", "trap", "set", "shopt", "unset", "export", "declare", "typeset", "local", "readonly",
	"read", "readarray", "mapfile", "let", "getopts", "shift", "pushd", "popd", "fc", "bind", "umask", "ulimit",
]);

const SENSITIVE_UTILITIES = new Set(["git", "cd", "find", "fd", "fdfind", "sed", "awk", "command"]);

function isDevNullDiscardRedirect(node: any): boolean {
	const operator = (node.children ?? []).find((child: any) => [">", ">>", "&>", "&>>"].includes(child.type))?.type;
	return (
		[">", ">>", "&>", "&>>"].includes(operator) &&
		node.childForFieldName?.("destination")?.text === "/dev/null"
	);
}

function hasWritingRedirectNode(node: any): boolean {
	if (node.type === "file_redirect") {
		if (isDevNullDiscardRedirect(node)) return false;
		return (node.children ?? []).some((child: any) => [">", ">>", ">|", "&>", "&>>", "<>", ">&"].includes(child.type));
	}
	return (node.children ?? []).some((child: any) => hasWritingRedirectNode(child));
}

function getCommandName(node: any): string | null {
	const fieldName = node.childForFieldName?.("name");
	return fieldName ? staticShellWord(fieldName.text) ?? null : null;
}

function getCommandSegmentNode(node: any): any {
	return node.parent?.type === "redirected_statement" ? node.parent : node;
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

function cliCommandFacts(node: any, context?: BashCommandContext): CliCommandFacts | undefined {
	if (!context || (node.type !== "command" && node.type !== "test_command") || node.hasError) return undefined;
	const segment = getCommandSegmentNode(node);
	for (let parent = segment.parent; parent; parent = parent.parent) {
		if (parent.type === "program" || parent.type === "list") continue;
		// Redirects attached to a whole pipeline remain separate checks in collectUnrepresentedRisks.
		if (context.pipelineStage && (parent.type === "pipeline" ||
			(parent.type === "redirected_statement" && parent.childForFieldName("body")?.type === "pipeline"))) continue;
		return undefined;
	}
	if ((node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) return undefined;
	const bracket = node.type === "test_command";
	const executable = bracket ? "[" : getCommandName(node);
	const argv = bracket ? bracketArguments(node, context.env) : commandArgumentNodes(node).map((argument) => staticShellWord(argument.text, context.env));
	if (!executable || !argv || argv.some((value) => value === undefined)) return undefined;
	let redirects: CliCommandFacts["redirects"] = "none";
	for (const redirect of segment.descendantsOfType("file_redirect")) {
		const destination = redirect.childForFieldName("destination");
		const operator = (redirect.children ?? []).find((child: any) =>
			["<", ">", ">>", ">|", "&>", "&>>", "<>", ">&", "<&"].includes(child.type))?.type;
		if (!destination || staticShellWord(destination.text, context.env) === undefined || !operator || [">&", "<&"].includes(operator)) {
			redirects = "unknown";
			break;
		}
		if (operator === "<") {
			if (redirects === "none") redirects = "read";
		} else if (isDevNullDiscardRedirect(redirect)) {
			if (redirects !== "write") redirects = "discard";
		} else redirects = "write";
	}
	if (segment.descendantsOfType(["heredoc_redirect", "herestring_redirect"]).length) redirects = "unknown";
	return { executable, argv: argv as string[], redirects, envKeys: new Set(Object.keys(context.env).filter((key) => context.env[key] !== undefined)) };
}

async function cwdDestination(facts: CliCommandFacts, context: BashCommandContext): Promise<CliCommandFacts["cwdDestination"]> {
	if (context.env.CDPATH) return undefined;
	let target: string | undefined;
	let optionsEnded = false;
	for (const arg of facts.argv) {
		if (!optionsEnded && arg === "--") { optionsEnded = true; continue; }
		if (!optionsEnded && /^-[LP]+$/.test(arg)) continue;
		if (target !== undefined || (!optionsEnded && arg.startsWith("-"))) return undefined;
		target = arg;
	}
	if (!target || target === "-") return undefined;
	try {
		const cwd = await shellDirectory(context.cwd);
		const physical = await shellDirectory(physicalShellPath(cwd, target));
		const logical = await shellDirectory(resolve(physicalShellPath(context.cwd, target)));
		return isInside(cwd, physical) && isInside(cwd, logical) ? "inside" : "outside";
	} catch {
		return undefined;
	}
}

function riskForCommand(node: any, splitter: string | undefined, env: NodeJS.ProcessEnv): BashCommandRisk {
	const segment = getCommandSegmentNode(node);
	const resolvedName = getCommandName(node);
	const name = resolvedName ?? "dynamic";
	const risk = { command: segment.text.trim(), name, ...(splitter ? { splitter } : {}) };
	const executable = name.replaceAll("\\", "/").split("/").at(-1)!.toLowerCase().replace(/\.exe$/, "");
	if (hasWritingRedirectNode(segment)) return { ...risk, reason: "writes via shell redirection" };
	if (node.type !== "command" || !resolvedName) return { ...risk, reason: "shell command cannot be resolved statically" };
	if (RISKY_COMMANDS.has(executable) || /^(?:mkfs\.|fsck\.|python\d|perl\d)/.test(executable)) {
		return { ...risk, reason: `potentially mutating or opaque command: ${name}` };
	}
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
	return { ...risk, ...(SENSITIVE_UTILITIES.has(executable) ? {} : { unfamiliar: true as const }), reason: "requires a Bash allow rule" };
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
	"variable_assignments",
]);

function redirectStatementKey(node: { startIndex: number; endIndex: number }): string {
	return `${node.startIndex}:${node.endIndex}`;
}

function collectUnrepresentedRisks(node: any, risks: BashCommandRisk[], representedRedirects: Set<string>): void {
	if (["command", "test_command", "declaration_command", "unset_command", "comment"].includes(node.type)) return;
	if (node.type === "file_redirect") {
		if (node.parent?.type === "redirected_statement" && representedRedirects.has(redirectStatementKey(node.parent))) return;
		const destination = node.childForFieldName("destination");
		if ((node.children.some((child: any) => child.type === "<") || isDevNullDiscardRedirect(node)) &&
			destination && staticShellWord(destination.text) !== undefined) return;
	} else if (SHELL_STRUCTURE_NODES.has(node.type)) {
		for (const child of node.namedChildren ?? []) collectUnrepresentedRisks(child, risks, representedRedirects);
		return;
	}
	// These constructs can execute code or change shell state outside simple commands.
	risks.push({ command: node.text.trim(), name: node.type,
		reason: `shell construct cannot be fully analyzed: ${node.type}` });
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
function sshCommandParts(node: any): { transport: string; remote: string } | undefined {
	if (getCommandName(node) !== "ssh") return undefined;
	const args = commandArgumentNodes(node);
	let destinationNode: any | undefined;
	let consumeOptionValue = false;
	let index = 0;

	for (; index < args.length; index += 1) {
		const value = staticShellWord(args[index].text);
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

	const remoteArgs: string[] = [];
	for (; index < args.length; index += 1) {
		const value = staticShellWord(args[index].text);
		if (value === undefined) return undefined;
		remoteArgs.push(value);
	}
	const remote = remoteArgs.join(" ").trim();
	if (!remote) return undefined;
	const transportEnd = destinationNode.endIndex - node.startIndex;
	return { transport: node.text.slice(0, transportEnd).trim(), remote };
}

async function risksForParsedCommand(command: string, parser: any, depth = 0, cwd?: string): Promise<BashCommandRisk[]> {
	const tree = parser.parse(command);
	const nodes: any[] = [];
	collectCommandNodes(tree.rootNode, nodes);
	const sortedNodes = nodes.sort((a, b) => a.startIndex - b.startIndex);
	let previousEnd = 0;
	const risks: BashCommandRisk[] = [];
	const representedRedirects = new Set<string>();
	const contexts = await bashCommandContexts(tree.rootNode, cwd);
	for (const node of sortedNodes) {
		const splitter = command.slice(previousEnd, node.startIndex).trim();
		const segmentNode = getCommandSegmentNode(node);
		previousEnd = segmentNode.endIndex;
		const context = contexts.get(node.startIndex);
		let risk = riskForCommand(node, splitter || undefined, context?.env ?? {});
		let facts = cliCommandFacts(node, context);
		if (risk.name === "git") {
			const details: { externalHelpersPossible?: true } = {};
			const git = await analyzeGitInvocation(node, context?.cwd, context?.env, details);
			if (facts && git.target) {
				const normalized = parser.parse(git.command);
				try {
					const normalizedNodes: any[] = [];
					collectCommandNodes(normalized.rootNode, normalizedNodes);
					const argv = normalizedNodes.length === 1 && !normalized.rootNode.hasError
						? commandArgumentNodes(normalizedNodes[0]).map((argument) => staticShellWord(argument.text, context?.env))
						: undefined;
					facts = argv && argv.every((value) => value !== undefined)
						? { ...facts, argv: argv as string[], gitTargetResolved: true, ...(!details.externalHelpersPossible ? { gitExternalHelpersAbsent: true } : {}) }
						: undefined;
				} finally {
					normalized.delete?.();
				}
			}
			risk = { ...risk, command: git.command, originalCommand: risk.command, git: { target: git.target, error: git.error } };
		} else if (facts?.executable === "cd" && context) {
			const destination = await cwdDestination(facts, context);
			if (destination) facts = { ...facts, cwdDestination: destination };
		}
		const sshParts = depth < 4 ? sshCommandParts(node) : undefined;
		if (sshParts) risk = { ...risk, command: sshParts.transport };
		else {
			if (segmentNode.type === "redirected_statement") representedRedirects.add(redirectStatementKey(segmentNode));
			if (facts) risk = { ...risk, cliFacts: facts };
		}
		risks.push(risk);

		if (!sshParts) continue;
		const remoteRisks = await risksForParsedCommand(sshParts.remote, parser, depth + 1);
		if (remoteRisks.length > 0) {
			remoteRisks[0] = { ...remoteRisks[0], splitter: "ssh remote →" };
			risks.push(...remoteRisks);
		}
	}
	if (tree.rootNode.hasError) {
		risks.push({ command, name: "unknown", reason: "bash syntax contains parser errors" });
	} else {
		collectUnrepresentedRisks(tree.rootNode, risks, representedRedirects);
	}
	return risks;
}

export async function analyzeBash(command: string, cwd: string = process.cwd()): Promise<BashAnalysis> {
	const { parser, error: loadError } = await getBashParser();
	if (!parser) {
		return {
			parserAvailable: false,
			error: loadError,
			commands: [{ command, name: "unknown", reason: `tree-sitter bash parser unavailable${loadError ? `: ${loadError.split("\n")[0]}` : ""}` }],
		};
	}

	try {
		return { parserAvailable: true, commands: await risksForParsedCommand(command, parser, 0, cwd) };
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
	const lines = evaluation.commands.map(({ index, command, splitter }) => {
		const text = splitter ? `${splitter} ${command}` : command;
		return `${pending.has(index) ? "⚠️" : "✅"} ${text}`;
	});
	if (!analysis.parserAvailable && analysis.error) lines.push(`⚠️ Parser error: ${analysis.error}`);
	return lines.join("\n");
}
