import { lstat, readlink } from "node:fs/promises";
import { basename, dirname, join, parse, win32 } from "node:path";
import { physicalShellPath } from "./shell-path.ts";

const specialPath = /^\/(?:proc|sys|dev\/(?:fd|tcp|udp|std(?:in|out|err)))(?:\/|$)/;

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

export async function resolveBashPathEntry(
	cwd: string,
	destination: string,
	finalSymlink: "follow" | "unlink",
): Promise<PathEntry | undefined> {
	const windows = process.platform === "win32";
	const separators = windows ? /[\\/]/ : /\//;
	const trailingSeparator = windows ? /[\\/]$/ : /\/$/;
	if (!destination || /[\x00-\x1f\x7f-\x9f]/.test(destination) ||
		["", ".", ".."].includes(basename(destination))) return undefined;
	let links = 0;
	const walk = async (directory: string, path: string, allowNew: boolean, unlinkLeaf = false): Promise<PathEntry | undefined> => {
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
				if (last && allowNew && !trailingSeparator.test(path) && error.code === "ENOENT") return undefined;
				throw error;
			});
			if (!info) return { path: target, directory: false, missing: true };
			if (info.isSymbolicLink()) {
				if (last && unlinkLeaf) return trailingSeparator.test(path) ? undefined : { path: target, directory: false };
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
			else return last && !trailingSeparator.test(path) && (unlinkLeaf || info.isFile()) ? { path: target, directory: false } : undefined;
		}
		return { path: directory, directory: true };
	};
	try {
		// Resolve symlinks before `..`; do not resolve process-dependent paths in the guard's process.
		return await walk(cwd, physicalShellPath(cwd, destination), true, finalSymlink === "unlink");
	} catch {
		return undefined;
	}
}
