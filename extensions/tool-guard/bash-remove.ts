import { dirname } from "node:path";
import type { CliCommandFacts } from "./bash-cli-rule.ts";
import type { BashCommandContext } from "./bash-context.ts";
import { resolveBashPathEntry } from "./bash-path-entry.ts";

type RemoveTarget = { path: string; parent: string; recursive: boolean };
export type BashRemove = { targets: RemoveTarget[]; complete: boolean };

const shortOptions = /^-[dfiIrRv]+$/;
const longOptions = new Set(["--dir", "--force", "--interactive", "--interactive=always", "--interactive=once",
	"--interactive=never", "--recursive", "--verbose", "--one-file-system", "--preserve-root"]);

function parseRemoveArgs(args: readonly string[]) {
	const operands: string[] = [];
	let terminated = false;
	let recursive = false;
	for (const arg of args) {
		if (terminated || !arg.startsWith("-") || arg === "-") {
			operands.push(arg);
			continue;
		}
		if (operands.length) return undefined;
		if (arg === "--") terminated = true;
		else if (shortOptions.test(arg)) recursive ||= /[rR]/.test(arg);
		else if (longOptions.has(arg)) recursive ||= arg === "--recursive";
		else return undefined;
	}
	return operands.length ? { operands, recursive } : undefined;
}

export async function analyzeBashRemove(facts: CliCommandFacts, context: BashCommandContext): Promise<BashRemove | undefined> {
	if (process.platform === "win32" || facts.executable !== "rm" || facts.withoutBraceExpansion ||
		facts.absolutePathGlobIndexes?.size || facts.relativePathGlobIndexes?.size ||
		context.env.BASH_ENV || context.env.ENV || context.env["BASH_FUNC_rm%%"] || context.env.rm?.startsWith("() {")) return undefined;
	const parsed = parseRemoveArgs(facts.argv);
	if (!parsed) return undefined;
	const targets: RemoveTarget[] = [];
	for (const operand of parsed.operands) {
		const entry = await resolveBashPathEntry(context.cwd, operand, "unlink");
		if (entry) targets.push({ path: entry.path, parent: dirname(entry.path),
			recursive: parsed.recursive && (entry.directory || entry.missing === true) });
	}
	return { targets, complete: targets.length === parsed.operands.length };
}
