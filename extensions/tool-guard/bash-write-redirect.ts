import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, parse, win32 } from "node:path";
import { physicalShellPath } from "./shell-path.ts";
import { staticShellWord } from "./shell-word.ts";

export type BashWriteRedirect = { cwd: string; destination: string; target: string; redirect: string; source: string };

export function isBashStderrToStdoutRedirect(node: any): boolean {
	const [descriptor, operator, destination] = node.children ?? [];
	return node.type === "file_redirect" && !node.hasError && node.children.length === 3 &&
		descriptor?.type === "file_descriptor" && descriptor.text === "2" &&
		operator?.type === ">&" && destination?.text === "1" &&
		node.childrenForFieldName("destination").length === 1;
}

const specialPath = /^\/(?:proc|sys|dev\/(?:fd|tcp|udp|std(?:in|out|err)))(?:\/|$)/;

export function isBashDiscardDestination(source: string, platform: NodeJS.Platform = process.platform): boolean {
	return source === "/dev/null" || (platform === "win32" && /^nul$/i.test(staticShellWord(source) ?? ""));
}

const windowsDevice = /^(?:aux|con|conin\$|conout\$|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i;

export function isWindowsBashFilePath(path: string): boolean {
	const root = win32.parse(path).root;
	const share = root.match(/^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)[\\/]?$/);
	if (root && !/^[a-z]:[\\/]$/i.test(root) && (!share || share.slice(1).some((part) => part === "." || part === "..") ||
		/^(?:pipe|mailslot|ipc\$)$/i.test(share[2]!))) return false;
	const components = [...(share?.slice(1) ?? []), ...path.slice(root.length).split(/[\\/]/).filter(Boolean)];
	return components.every((part) => part === "." || part === ".." ||
		(!/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) && !windowsDevice.test(part)));
}

type PathEntry = { path: string; directory: boolean; missing?: true };

export async function resolveBashWriteTarget(cwd: string, destination: string): Promise<string | undefined> {
	const windows = process.platform === "win32";
	const separators = windows ? /[\\/]/ : /\//;
	const trailingSeparator = windows ? /[\\/]$/ : /\/$/;
	if (!destination || /[\x00-\x1f\x7f-\x9f]/.test(destination) ||
		trailingSeparator.test(destination) || [".", ".."].includes(basename(destination))) return undefined;
	let links = 0;
	const walk = async (directory: string, path: string, allowNew: boolean): Promise<PathEntry | undefined> => {
		if (windows && !isWindowsBashFilePath(path)) return undefined;
		const { root } = parse(path);
		if (root) {
			directory = root;
			if (windows && !(await lstat(root)).isDirectory()) return undefined;
		}
		const components = path.slice(root.length).split(separators).filter(Boolean);
		for (const [index, part] of components.entries()) {
			const last = index === components.length - 1;
			if (part === ".") continue;
			if (part === "..") { directory = dirname(directory); continue; }
			const target = join(directory, part);
			if (specialPath.test(target)) return undefined;
			const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
				if (last && allowNew && error.code === "ENOENT") return undefined;
				throw error;
			});
			if (!info) return { path: target, directory: false, missing: true };
			if (info.isSymbolicLink()) {
				if (++links > 40) return undefined;
				const rawLink = await readlink(target, { encoding: "buffer" });
				const link = rawLink.toString();
				if (!rawLink.equals(Buffer.from(link))) return undefined;
				// Junctions can return an extended-length Windows path even for normal folders.
				const linkPath = windows
					? link.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[a-z]:\\)/i, "") : link;
				const linked = await walk(directory, linkPath, false);
				if (!linked) return undefined;
				if (linked.directory) directory = linked.path;
				else return last && !trailingSeparator.test(path) ? linked : undefined;
			} else if (info.isDirectory()) directory = target;
			else return last && !trailingSeparator.test(path) && info.isFile() ? { path: target, directory: false } : undefined;
		}
		return { path: directory, directory: true };
	};
	try {
		// Walk physical components before interpreting `..`, and never follow a dangling
		// symlink or a process-dependent path when deciding where Bash would write.
		const entry = await walk(cwd, physicalShellPath(cwd, destination), true);
		if (!entry || entry.directory) return undefined;
		if (!windows) return entry.path;
		// Use the same on-disk casing and long names as the direct write-path policy.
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
