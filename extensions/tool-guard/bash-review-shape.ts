import { getBashParser } from "./tree-sitter.ts";

const MAX_INPUT = 65_536;
const MAX_NODES = 256;
const MAX_DEPTH = 16;
const MAX_CHILDREN = 32;
const MAX_OUTPUT = 32_768;

const EXECUTABLES = new Set([
	"git", "gh", "jq", "ls", "pwd", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "grep", "rg", "fd", "find",
	"sed", "awk", "echo", "printf", "test", "true", "false", "cd", "mkdir", "rmdir", "rm", "cp", "mv", "touch",
	"chmod", "curl", "wget", "ssh", "scp", "tar", "unzip", "env", "which", "command", "bash", "sh",
	"node", "npm", "npx", "pnpm", "yarn", "bun", "python", "python3", "pip", "uv", "cargo", "go", "make", "docker",
]);
const SUBCOMMANDS: Record<string, readonly string[]> = {
	gh: ["api", "pr", "issue", "repo", "run", "workflow", "status"],
	git: ["status", "diff", "log", "show", "rev-parse", "ls-files", "branch", "checkout", "switch", "add", "commit", "push", "pull", "fetch", "clone", "reset", "clean", "restore", "worktree"],
	npm: ["test", "run", "install", "ci", "exec", "pack", "version", "publish"],
	pnpm: ["test", "run", "install", "exec", "build"],
	yarn: ["test", "run", "install", "build"],
	bun: ["test", "run", "install", "build"],
	cargo: ["test", "build", "check", "run", "fmt", "clippy"],
	go: ["test", "build", "run", "fmt", "vet"],
	uv: ["run", "sync", "pip", "venv"],
	docker: ["ps", "images", "build", "run", "exec", "inspect", "compose"],
};
const FLAGS = new Set([
	"--", "--help", "--version", "--verbose", "--quiet", "--dry-run", "--force", "--recursive", "--all",
	"--stat", "--short", "--porcelain", "--name-only", "--cached", "--staged", "--no-pager", "--oneline",
	"--output", "--color", "--json", "--files", "--hidden", "--glob", "--count", "--line-number", "--max-count",
	"--no-config", "--type", "--max-depth", "--full-path", "--method", "--hostname", "--jq", "--limit", "--state",
	"-h", "-v", "-q", "-n", "-r", "-R", "-f", "-a", "-l", "-i", "-o", "-e", "-c", "-C", "-u", "-m",
]);
const STRUCTURES = new Set([
	"program", "list", "pipeline", "negated_command", "compound_statement", "subshell", "redirected_statement",
	"if_statement", "elif_clause", "else_clause", "while_statement", "do_group", "for_statement", "c_style_for_statement",
	"case_statement", "case_item", "function_definition", "test_command", "declaration_command", "unset_command",
	"variable_assignment", "variable_assignments", "command_substitution", "process_substitution", "arithmetic_expansion",
	"expansion", "simple_expansion", "binary_expression", "unary_expression", "ternary_expression", "postfix_expression",
	"parenthesized_expression", "subscript", "array",
]);
const WORDS = new Set(["command_name", "word", "number", "string", "raw_string", "ansi_c_string", "translated_string", "concatenation", "regex"]);
const REDIRECTS = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"]);
const REDIRECT_OPERATORS = new Set(["<", ">", ">>", ">|", "&>", "&>>", "<>", ">&", "<&", "<<", "<<-", "<<<"]);
const SEPARATORS = new Set([";", "&&", "||", "|", "|&", "&", "!"]);

type Summary = Record<string, unknown>;

function shape(node: any): "path" | "literal" | "option" | "dynamic" {
	const text: string = node.text;
	if (node.type !== "raw_string" && /[$`*?{}\[\]\\]/.test(text)) return "dynamic";
	const literal = node.type === "raw_string" || node.type === "string" ? text.slice(1, -1) : text;
	if (literal.includes("/") || /^(?:\.{1,2}|~)(?:$|[\\/])/.test(literal)) return "path";
	if (literal.startsWith("-")) return "option";
	return WORDS.has(node.type) ? "literal" : "dynamic";
}

/** Returns syntax only: no shell evaluation, environment expansion, or path lookup. */
export async function describeBashForReview(command: string): Promise<unknown | undefined> {
	if (!command.trim()) return undefined;
	if (command.length > MAX_INPUT) return { version: 1, status: "unsupported", reason: "input-limit" };
	let tree: any;
	try {
		const { parser } = await getBashParser();
		if (!parser) return { version: 1, status: "unsupported", reason: "parser-unavailable" };
		tree = parser.parse(command);
		if (!tree || tree.rootNode.hasError) return { version: 1, status: "unsupported", reason: "parse-error" };
		let remaining = MAX_NODES;
		let truncated = false;
		let unsupported = false;

		function visit(node: any, depth: number): Summary | undefined {
			if (node.type === "comment") return undefined;
			if (remaining <= 0 || depth > MAX_DEPTH) {
				truncated = true;
				return undefined;
			}
			remaining--;
			if (REDIRECTS.has(node.type)) {
				const operators: string[] = [];
				for (let i = 0; i < Math.min(node.childCount, MAX_CHILDREN); i++) {
					const child = node.child(i);
					if (REDIRECT_OPERATORS.has(child.type)) operators.push(child.type);
				}
				// Redirect bodies can execute substitutions. Do not imply that opaque contents were analyzed.
				const opaque = node.type !== "file_redirect" || /[$`]/.test(node.text) || node.childCount > MAX_CHILDREN;
				if (opaque) unsupported = true;
				if (node.childCount > MAX_CHILDREN) truncated = true;
				const children: Summary[] = [];
				for (let i = 0; i < Math.min(node.childCount, MAX_CHILDREN); i++) {
					const child = node.child(i);
					if (node.fieldNameForChild(i) === "right" || child.type === "pipeline" || REDIRECTS.has(child.type)) {
						const item = visit(child, depth + 1);
						if (item) children.push(item);
					}
				}
				return { kind: "redirect", type: node.type, operators, target: "redacted", opaque, ...(children.length ? { children } : {}) };
			}
			if (!node.isNamed) return SEPARATORS.has(node.type) ? { kind: "operator", operator: node.type } : undefined;
			if (["heredoc_body", "heredoc_start", "heredoc_end", "variable_name", "file_descriptor", "string_content"].includes(node.type)) {
				return { kind: "redacted" };
			}
			let result: Summary;
			if (node.type === "command") {
				const name = node.childForFieldName("name");
				const executable = name && EXECUTABLES.has(name.text) ? name.text : undefined;
				result = { kind: "command", executable: executable ?? "redacted", executableShape: name ? shape(name) : "dynamic",
					argumentCount: node.childrenForFieldName("argument").length };
			} else if (WORDS.has(node.type)) {
				result = { kind: "argument", shape: shape(node) };
			} else if (STRUCTURES.has(node.type)) {
				result = { kind: node.type };
			} else {
				unsupported = true;
				result = { kind: "unsupported" };
			}
			const children: Summary[] = [];
			let argumentIndex = 0;
			for (let i = 0; i < node.childCount; i++) {
				if (i >= MAX_CHILDREN || remaining <= 0) { truncated = true; break; }
				const child = node.child(i);
				const field = node.fieldNameForChild(i);
				const item = visit(child, depth + 1);
				if (!item) continue;
				if (node.type === "command" && field === "name") item.kind = "executable";
				if (node.type === "command" && field === "argument") {
					const text: string = child.text;
					const flag = text.split("=", 1)[0];
					if (text !== "--" && item.shape === undefined) item.shape = shape(child);
					if (FLAGS.has(flag) && (item.shape === "option" || text[flag.length] === "=")) item.name = flag;
					if (text[flag.length] === "=" && (item.name || item.shape === "option")) item.value = "redacted";
					if (argumentIndex === 0 && SUBCOMMANDS[String(result.executable)]?.includes(text)) item.subcommand = text;
					argumentIndex++;
				}
				children.push(item);
			}
			if (children.length) result.children = children;
			return result;
		}

		const structure = visit(tree.rootNode, 0);
		const result = { version: 1, status: unsupported || truncated ? "unsupported" : "ok", truncated, structure };
		return JSON.stringify(result).length <= MAX_OUTPUT ? result : { version: 1, status: "unsupported", reason: "output-limit" };
	} catch {
		return { version: 1, status: "unsupported", reason: "parser-failure" };
	} finally {
		try { tree?.delete(); } catch { /* Parser cleanup must not expose an exception containing source text. */ }
	}
}
