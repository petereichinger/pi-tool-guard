import { analyzeGitInvocation } from "./git-analysis.ts";
import { bashCommandContexts, type BashCommandContext } from "./bash-context.ts";
import type { CliCommandFacts } from "./bash-cli-rule.ts";
import { staticShellWord } from "./shell-word.ts";
import {
	FIND_MUTATING_FLAGS,
	GIT_READ_ONLY_SUBCOMMANDS,
	READ_ONLY_COMMANDS,
} from "./constants.ts";
import { isInside } from "./path-policy.ts";
import { physicalShellPath, shellDirectory } from "./shell-path.ts";
import { getBashParser } from "./tree-sitter.ts";
import type { BashAnalysis, BashCommandRisk } from "./types.ts";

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

const SENSITIVE_UTILITIES = new Set(["git", "find", "fd", "fdfind", "sed", "awk", "command"]);

function stripShellQuotes(value: string): string {
	if (value.length >= 2) {
		const first = value[0];
		const last = value[value.length - 1];
		if ((first === "'" && last === "'") || (first === '"' && last === '"')) return value.slice(1, -1);
	}
	return value;
}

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

function cliCommandFacts(node: any, context?: BashCommandContext): CliCommandFacts | undefined {
	if (!context || node.type !== "command" || node.hasError) return undefined;
	const segment = getCommandSegmentNode(node);
	for (let parent = segment.parent; parent; parent = parent.parent) {
		if (parent.type === "program" || parent.type === "list") continue;
		// Redirects attached to a whole pipeline remain separate checks in collectUnrepresentedRisks.
		if (context.pipelineStage && (parent.type === "pipeline" ||
			(parent.type === "redirected_statement" && parent.childForFieldName("body")?.type === "pipeline"))) continue;
		return undefined;
	}
	if ((node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) return undefined;
	const executable = getCommandName(node);
	const argv = commandArgumentNodes(node).map((argument) => staticShellWord(argument.text, context.env));
	if (!executable || argv.some((value) => value === undefined)) return undefined;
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
	return { executable, argv: argv as string[], redirects };
}

async function riskForCommand(node: any, splitter?: string, cwd?: string, env = process.env): Promise<BashCommandRisk> {
	const segmentNode = getCommandSegmentNode(node);
	const command = segmentNode.text.trim();
	const resolvedName = getCommandName(node);
	const name = resolvedName ?? "dynamic";
	const executable = name.replaceAll("\\", "/").split("/").at(-1)!.toLowerCase().replace(/\.exe$/, "");
	const args = commandArgumentNodes(node).map((argument) => staticShellWord(argument.text, env) ?? stripShellQuotes(argument.text));
	const withSplitter = (risk: Omit<BashCommandRisk, "splitter">): BashCommandRisk =>
		splitter ? { ...risk, splitter } : risk;

	if (hasWritingRedirectNode(segmentNode)) {
		return withSplitter({ command, name, harmless: false, reason: "writes via shell redirection" });
	}
	if (node.type !== "command" || !resolvedName) {
		return withSplitter({ command, name, harmless: false, reason: "shell command cannot be resolved statically" });
	}
	if (RISKY_COMMANDS.has(executable) || /^(?:mkfs\.|fsck\.|python\d|perl\d)/.test(executable)) {
		return withSplitter({ command, name, harmless: false, reason: `potentially mutating or opaque command: ${name}` });
	}

	if (segmentNode.descendantsOfType("file_redirect").some((redirect: any) => {
		const destination = redirect.childForFieldName("destination");
		return !destination || staticShellWord(destination.text, env) === undefined;
	})) {
		return withSplitter({ command, name, harmless: false, reason: "shell redirection cannot be resolved statically" });
	}

	if (name === "cd") {
		if (env.CDPATH || (node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) {
			return withSplitter({ command, name, harmless: false, reason: "cd environment cannot be checked" });
		}
		if (!cwd) return withSplitter({ command, name, harmless: false, reason: "cd destination cannot be checked" });
		const values = commandArgumentNodes(node).map((argument) => staticShellWord(argument.text, env));
		if (values.some((value) => value === undefined)) {
			return withSplitter({ command, name, harmless: false, reason: "cd destination uses shell expansion" });
		}
		const args = values as string[];
		let target: string | undefined;
		let optionsEnded = false;
		for (const arg of args) {
			if (!optionsEnded && arg === "--") {
				optionsEnded = true;
				continue;
			}
			if (!optionsEnded && arg.startsWith("-") && arg !== "-") continue;
			if (target !== undefined) {
				return withSplitter({ command, name, harmless: false, reason: "cd has an ambiguous destination" });
			}
			target = arg;
		}
		if (!target || target === "-") {
			return withSplitter({ command, name, harmless: false, reason: "cd destination cannot be checked" });
		}
		let cwdReal: string;
		let targetReal: string;
		try {
			cwdReal = await shellDirectory(cwd);
			targetReal = await shellDirectory(physicalShellPath(cwdReal, target));
		} catch {
			return withSplitter({ command, name, harmless: false, reason: "cd destination cannot be checked" });
		}
		return isInside(cwdReal, targetReal)
			? withSplitter({ command, name, harmless: true, reason: "cd stays inside current working directory" })
			: withSplitter({ command, name, harmless: false, reason: "cd leaves current working directory" });
	}

	if ((node.namedChildren ?? []).some((child: any) => child.type === "variable_assignment")) {
		return withSplitter({ command, name, harmless: false, reason: "inline shell environment assignment" });
	}
	if (commandArgumentNodes(node).some((argument) => staticShellWord(argument.text, env) === undefined)) {
		return withSplitter({ command, name, harmless: false, reason: "command arguments use unresolved shell expansion" });
	}

	if (!READ_ONLY_COMMANDS.has(name)) {
		return withSplitter({ command, name, harmless: false,
			...(SENSITIVE_UTILITIES.has(executable) ? {} : { unfamiliar: true as const }),
			reason: `unknown or mutating command: ${name}` });
	}

	if (name === "git") {
		const subcommand = args.find((arg) => !arg.startsWith("-"));
		if (!subcommand) return withSplitter({ command, name, harmless: true, reason: "git without mutating subcommand" });
		const subcommandIndex = args.indexOf(subcommand);
		const operationArgs = args.slice(subcommandIndex + 1);
		const mutates = operationArgs.some((arg) => arg === "--output" || arg.startsWith("--output=")) ||
			(["branch", "tag", "remote"].includes(subcommand) && operationArgs.length > 0 &&
				!operationArgs.every((arg) => ["--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "--verbose", "-vv"].includes(arg)));
		return GIT_READ_ONLY_SUBCOMMANDS.has(subcommand) && !mutates
			? withSplitter({ command, name, harmless: true, reason: `read-only git ${subcommand}` })
			: withSplitter({ command, name, harmless: false, reason: `potentially mutating git ${subcommand}` });
	}

	if (name === "find") {
		const mutatingFlag = args.find((arg) => FIND_MUTATING_FLAGS.has(arg));
		return mutatingFlag
			? withSplitter({ command, name, harmless: false, reason: `find uses ${mutatingFlag}` })
			: withSplitter({ command, name, harmless: true, reason: "find without mutating actions" });
	}

	if (name === "sed") {
		const mutatingFlag = args.find((arg) => arg === "-i" || arg.startsWith("-i"));
		const writesFile = args.some((arg) => /(^|;)\s*w\s+\S+/.test(arg));
		if (mutatingFlag) return withSplitter({ command, name, harmless: false, reason: "sed in-place edit" });
		if (writesFile) return withSplitter({ command, name, harmless: false, reason: "sed write command" });
	}

	if (name === "awk" && args.some((arg) => /system\s*\(/.test(arg) || />/.test(arg))) {
		return withSplitter({ command, name, harmless: false, reason: "awk may execute commands or write files" });
	}

	if (name === "command" && !(args[0] === "-v" || args[0] === "-V")) {
		return withSplitter({ command, name, harmless: false, reason: "command builtin may dispatch a mutating command" });
	}

	return withSplitter({ command, name, harmless: true, reason: "known read-only command" });
}

function collectCommandNodes(node: any, output: any[]) {
	if (node.type === "command" || node.type === "declaration_command" || node.type === "unset_command") {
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
	if (["command", "declaration_command", "unset_command", "comment"].includes(node.type)) return;
	if (node.type === "variable_assignment") {
		const name = node.childForFieldName("name");
		const value = node.childForFieldName("value");
		if (name?.type === "variable_name" && (!value || staticShellWord(value.text, undefined, "assignment") !== undefined)) return;
	} else if (node.type === "file_redirect") {
		if (node.parent?.type === "redirected_statement" && representedRedirects.has(redirectStatementKey(node.parent))) return;
		const destination = node.childForFieldName("destination");
		if ((node.children.some((child: any) => child.type === "<") || isDevNullDiscardRedirect(node)) &&
			destination && staticShellWord(destination.text) !== undefined) return;
	} else if (SHELL_STRUCTURE_NODES.has(node.type)) {
		for (const child of node.namedChildren ?? []) collectUnrepresentedRisks(child, risks, representedRedirects);
		return;
	}
	// These constructs can execute code or change shell state outside simple commands.
	risks.push({ command: node.text.trim(), name: node.type, harmless: false,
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
		const cliContext = contexts.get(node.startIndex);
		const context = cliContext?.pipelineStage ? undefined : cliContext;
		let risk = await riskForCommand(node, splitter || undefined, context?.cwd, context?.env ?? {});
		if (risk.name === "git") {
			const git = await analyzeGitInvocation(node, context?.cwd, context?.env);
			const normalizedNodes: any[] = [];
			if (git.target) collectCommandNodes(parser.parse(git.command).rootNode, normalizedNodes);
			const normalizedNode = normalizedNodes[0];
			const normalizedRisk = normalizedNode?.type === "command"
				? await riskForCommand(normalizedNode, splitter || undefined, cwd)
				: undefined;
			risk = {
				...(normalizedRisk ?? risk),
				command: git.command,
				originalCommand: risk.command,
				git: { target: git.target, error: git.error },
				harmless: !!git.target && !!normalizedRisk?.harmless && !hasWritingRedirectNode(getCommandSegmentNode(node)),
			};
		}
		const sshParts = depth < 4 ? sshCommandParts(node) : undefined;
		if (sshParts) risk = { ...risk, command: sshParts.transport };
		else {
			if (segmentNode.type === "redirected_statement") representedRedirects.add(redirectStatementKey(segmentNode));
			const cliFacts = cliCommandFacts(node, cliContext);
			if (cliFacts) risk = { ...risk, cliFacts };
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
		risks.push({ command, name: "unknown", harmless: false, reason: "bash syntax contains parser errors" });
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
			commands: [{ command, name: "unknown", harmless: false, reason: `tree-sitter bash parser unavailable${loadError ? `: ${loadError.split("\n")[0]}` : ""}` }],
		};
	}

	try {
		return { parserAvailable: true, commands: await risksForParsedCommand(command, parser, 0, cwd) };
	} catch (error: any) {
		return {
			parserAvailable: false,
			error: error?.message,
			commands: [{ command, name: "unknown", harmless: false, reason: "failed to parse bash command" }],
		};
	}
}

export function formatBashAnalysis(analysis: BashAnalysis): string {
	const normal = "\x1b[0m";
	const warningBold = "\x1b[1;33m";
	if (analysis.commands.length === 0) return `${normal}✅ No executable commands detected`;
	const lines = analysis.commands.map((item) => {
		const prefix = item.harmless ? "✅" : "⚠️";
		const splitter = item.splitter ? `${item.splitter} ` : "";
		const command = `${splitter}${item.command}`;
		return item.harmless ? `${normal}${prefix} ${command}` : `${normal}${prefix} ${warningBold}${command}${normal}`;
	});
	if (!analysis.parserAvailable && analysis.error) lines.push(`${normal}⚠️ ${warningBold}Parser error: ${analysis.error}${normal}`);
	return lines.join("\n");
}
