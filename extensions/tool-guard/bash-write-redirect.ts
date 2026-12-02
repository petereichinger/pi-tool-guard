import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolveBashPathEntry } from "./bash-path-entry.ts";
import { staticShellWord } from "./shell-word.ts";

export type BashWriteRedirect = { cwd: string; destination: string; target: string; redirect: string; source: string };

export function isBashStderrToStdoutRedirect(node: any): boolean {
	const [descriptor, operator, destination] = node.children ?? [];
	return node.type === "file_redirect" && !node.hasError && node.children.length === 3 &&
		descriptor?.type === "file_descriptor" && descriptor.text === "2" &&
		operator?.type === ">&" && destination?.text === "1" &&
		node.childrenForFieldName("destination").length === 1;
}

export function isBashDiscardDestination(source: string, platform: NodeJS.Platform = process.platform): boolean {
	return source === "/dev/null" || (platform === "win32" && /^nul$/i.test(staticShellWord(source) ?? ""));
}

export async function resolveBashWriteTarget(cwd: string, destination: string): Promise<string | undefined> {
	const windows = process.platform === "win32";
	if ((windows ? /[\\/]$/ : /\/$/).test(destination)) return undefined;
	const entry = await resolveBashPathEntry(cwd, destination, "follow");
	if (!entry || entry.directory) return undefined;
	if (!windows) return entry.path;
	try {
		// Match the casing and long names used by the direct write-path policy.
		return entry.missing ? join(await realpath(dirname(entry.path)), basename(entry.path)) : await realpath(entry.path);
	} catch {
		return undefined;
	}
}

export async function bashWriteRedirect(node: any, cwd: string, owner: any): Promise<BashWriteRedirect | undefined> {
	const children = node.children;
	const [descriptor, operator, word] = children.length === 2 ? [undefined, ...children] : children;
	if (node.hasError || (children.length !== 2 && children.length !== 3) ||
		(descriptor && (descriptor.type !== "file_descriptor" || !/^[12]$/.test(descriptor.text))) ||
		(operator?.type !== ">" && operator?.type !== ">>") || node.childrenForFieldName("destination").length !== 1) return undefined;
	// The grammar can parse Bash's dynamic `{fd}>` as an argument followed by `>`.
	if (!descriptor && /\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(owner.text.slice(0, node.startIndex - owner.startIndex))) return undefined;
	const destination = staticShellWord(word.text);
	if (destination === undefined) return undefined;
	const target = await resolveBashWriteTarget(cwd, destination);
	return target === undefined ? undefined : { cwd, destination, target, redirect: node.text, source: owner.text.trim() };
}
