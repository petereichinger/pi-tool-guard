import { escapeRegExp } from "./regex.ts";
import type { BashRuleScope, StoredWritePathRule, WritePathRule } from "./types.ts";


function pathForMatching(path: string): string {
	return process.platform === "win32" ? path.replace(/\\/g, "/") : path;
}

function isAbsolutePath(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

function fullPathRegex(source: string): RegExp {
	// Validate the raw pattern before wrapping so it cannot close the wrapper.
	new RegExp(source, "u");
	return new RegExp(`^(?:${source})(?![\\s\\S])`, "u");
}

/**
 * Patterns match the complete canonical path, case-sensitively on every platform.
 * Glob and regex patterns use / separators (Windows targets are converted to /).
 * A double-star directory component may also match zero directories.
 * Backslash escapes the next character; shell expansions are never performed.
 */
export function compileWritePathRule(entry: unknown, scope: BashRuleScope): WritePathRule {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("expected a write path rule object");
	const { kind, pattern } = entry as StoredWritePathRule;
	if (kind !== "exact" && kind !== "glob" && kind !== "regex") throw new Error("write path kind must be exact, glob or regex");
	if (typeof pattern !== "string" || pattern.length === 0 || pattern.includes("\0")) {
		throw new Error("write path pattern must be a non-empty string without NUL characters");
	}
	let source: string;
	if (kind === "regex") source = pattern;
	else if (kind === "exact") {
		const path = pathForMatching(pattern);
		if (!isAbsolutePath(path)) throw new Error("exact write path must be absolute");
		source = escapeRegExp(path);
	} else {
		if (!isAbsolutePath(pattern)) throw new Error("write path glob must be absolute and use / separators");
		source = "";
		for (let i = 0; i < pattern.length; i++) {
			const character = pattern[i];
			if (character === "\\") {
				if (++i === pattern.length) throw new Error("write path glob has a trailing escape");
				source += escapeRegExp(pattern[i]);
			} else if (character === "*") {
				if (pattern[i + 1] === "*") {
					const componentStart = pattern[i - 1] === "/";
					i++;
					if (componentStart && pattern[i + 1] === "/") {
						i++;
						source += "(?:[\\s\\S]*/)?";
					} else source += "[\\s\\S]*";
				} else source += "[^/]*";
			} else if (character === "?") source += "[^/]";
			else source += escapeRegExp(character);
		}
	}
	return { kind, pattern, scope, regex: fullPathRegex(source) };
}

export function matchesWritePathRule(rule: WritePathRule, targetReal: string): boolean {
	rule.regex.lastIndex = 0;
	return rule.regex.test(pathForMatching(targetReal));
}

export function exactWriteGlob(targetReal: string): string {
	return pathForMatching(targetReal).replace(/[\\*?\[\]{}]/g, "\\$&");
}

export function exactWriteRegex(targetReal: string): string {
	return `^${escapeRegExp(pathForMatching(targetReal))}$`;
}

export function compileStoredWritePathRules(
	entries: unknown,
	scope: BashRuleScope,
	label: string,
): { rules: WritePathRule[]; errors: string[] } {
	const rules: WritePathRule[] = [];
	const errors: string[] = [];
	if (entries === undefined) return { rules, errors };
	if (!Array.isArray(entries)) return { rules, errors: [`${label}: write allowPaths must be an array`] };
	for (const [index, entry] of entries.entries()) {
		try { rules.push(compileWritePathRule(entry, scope)); }
		catch (error) {
			errors.push(`${label}: ignored ${scope} write allow path #${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { rules, errors };
}
