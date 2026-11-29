import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { exportBashHistory } from "./bash-history-export.ts";
import { invalidateConfigCache, loadConfigs, removePersistentRule, setSystemPolicyEnabled, type PersistentRuleKind } from "./config-store.ts";
import { exactRuleSource, formatBashRule, scopeLabels, storedBashRule } from "./rule-utils.ts";
import { systemPolicyUrl } from "./system-policy.ts";
import type { BashRule, GitTarget, LoadedConfigFile, LoadedConfigState, StoredWritePathRule, WritePathRule } from "./types.ts";

const labels = { all: "All", ...scopeLabels, system: "System" };
type Scope = keyof typeof labels;
const scopes = Object.keys(labels) as Scope[];

interface GuardCommandState {
	bashAllowRules: BashRule[];
	bashDenyRules: BashRule[];
	writeAllowDirectories: string[];
	writeAllowPaths: WritePathRule[];
	gitDenyTargets: GitTarget[];
	saveSessionRules: () => void;
	getSessionRuleErrors: () => string[];
}

type RuleRow = {
	scope: Exclude<Scope, "all">;
	label: string;
	details: string;
	source?: string;
	action?: {
		name: "Remove" | "Disable" | "Restore";
		warning?: string;
		apply(): void | Promise<void>;
	};
};

type Cursor = { scope: Scope; index: number };

function display(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function bashLabel(rule: BashRule): string {
	const literal = rule.source?.slice(1, -1).replace(/\\([.*+?^${}()|[\]\\])/g, "$1");
	const exact = literal !== undefined && exactRuleSource(literal) === rule.source;
	const format = exact ? "Exact" : rule.cliRule ? ("bashAssignment" in rule.cliRule ? "Assignment" : "CLI") : rule.argumentPattern ? "Arguments" : "Regex";
	return `${rule.list === "allow" ? "Allow" : "Deny"} · ${format} · ${exact ? literal : formatBashRule(rule)}`;
}

function removeSessionEntry<T>(entries: T[], index: number, expected: T, save: () => void) {
	if (entries[index] !== expected) throw new Error("The session rule changed while the browser was open");
	entries.splice(index, 1);
	try { save(); }
	catch (error) {
		entries.splice(index, 0, expected);
		throw error;
	}
}

const denyWarning = "Removing this deny may let a matching allow take effect.";
const gitLabel = (target: GitTarget) => `Deny · Git target · ${target.gitDir}${target.workTree ? ` · ${target.workTree}` : " · bare repository"}`;
const json = (value: unknown) => JSON.stringify(value, null, 2);
const writePathLabel = ({ kind, pattern }: StoredWritePathRule) => `Allow · Write ${kind} · ${pattern}`;
const writePathDetails = ({ kind, pattern }: StoredWritePathRule) => ({ kind, pattern });

function buildRows(ctx: ExtensionCommandContext, state: GuardCommandState, config: LoadedConfigState): RuleRow[] {
	const rows: RuleRow[] = [];
	const addSession = <T>(entries: T[], label: (value: T) => string, detail: (value: T) => unknown, isDeny = false) => {
		entries.forEach((entry, index) => rows.push({
			scope: "session", label: label(entry), details: json(detail(entry)), source: "Session rule snapshot",
			action: { name: "Remove", warning: isDeny ? denyWarning : undefined, apply: () => removeSessionEntry(entries, index, entry, state.saveSessionRules) },
		}));
	};
	addSession(state.bashAllowRules, bashLabel, storedBashRule);
	addSession(state.bashDenyRules, bashLabel, storedBashRule, true);
	addSession(state.writeAllowDirectories, (path) => `Allow · Write directory · ${path}`, (path) => ({ path }));
	addSession(state.writeAllowPaths, writePathLabel, writePathDetails);
	addSession(state.gitDenyTargets, gitLabel, (target) => target, true);

	if (ctx.isProjectTrusted()) {
		addPersistent(config.directory);
		if (config.repo) addPersistent(config.repo);
	}
	addPersistent(config.global);

	const enabled = new Set(config.allowRules.flatMap((rule) => rule.scope === "system" ? [rule.cliRule.id] : []));
	const available = config.global.errors.length === 0;
	for (const rule of config.systemPolicyEntries ?? []) {
		const active = enabled.has(rule.id);
		rows.push({
			scope: "system",
			label: `${available ? active ? "On" : "Off" : "Unavailable"} · ${rule.id}${rule.description ? ` · ${rule.description}` : ""}`,
			details: `Bundled policy: ${systemPolicyUrl.pathname}\nGlobal overrides: ${config.global.path}\n\n${json(rule)}`,
			action: available ? { name: active ? "Disable" : "Restore", warning: "This changes the rule for all projects.",
				apply: () => setSystemPolicyEnabled(ctx, active ? "disable" : "restore", rule.id) } : undefined,
		});
	}
	return rows;

	function addPersistent(file: LoadedConfigFile) {
		const add = <T>(kind: PersistentRuleKind, entries: T[], label: (value: T) => string, detail: (value: T) => unknown) => {
			entries.forEach((entry, index) => rows.push({
				scope: file.scope, label: label(entry), details: json(detail(entry)), source: file.path,
				action: { name: "Remove", warning: kind === "deny" || kind === "git-deny" ? denyWarning : undefined,
					apply: () => removePersistentRule(ctx, file, kind, index) },
			}));
		};
		add("allow", file.allowRules, bashLabel, storedBashRule);
		add("deny", file.denyRules, bashLabel, storedBashRule);
		add("write", file.writeAllowDirectories, ({ path }) => `Allow · Write directory · ${path}`, ({ path, description }) => ({ path, description }));
		add("write-path", file.writeAllowPaths ?? [], writePathLabel, writePathDetails);
		add("git-deny", file.gitDenyTargets ?? [], gitLabel, (target) => target);
	}
}

function emptyScope(ctx: ExtensionCommandContext, config: LoadedConfigState, scope: Scope): string {
	if ((scope === "directory" || scope === "repo") && !ctx.isProjectTrusted()) return "Project rules are not loaded in an untrusted project.";
	if (scope === "repo" && !config.repo) return "No Git repository detected.";
	if (scope === "system") return "No bundled System rules available.";
	return `No ${scope === "all" ? "" : `${scope} `}rules.`;
}

function browse(ctx: ExtensionCommandContext, config: LoadedConfigState, rows: RuleRow[], warnings: string[], cursor: Cursor) {
	return ctx.ui.custom<RuleRow | undefined>((tui, theme, keys, done) => {
		let scopeIndex = scopes.indexOf(cursor.scope);
		let selected = cursor.index;
		let detail = false;
		let scroll = 0;
		let maxScroll = 0;
		let visible: RuleRow[] = [];
		const updateRows = () => {
			const scope = scopes[scopeIndex]!;
			visible = scope === "all" ? rows : rows.filter((row) => row.scope === scope);
			if (warnings.length) visible = [...visible, { scope: scope === "all" ? "session" : scope,
				label: `Warnings (${warnings.length})`, details: warnings.join("\n") }];
			selected = Math.max(0, Math.min(selected, visible.length - 1));
		};
		updateRows();
		return {
			invalidate() {},
			render(width) {
				if (width < 1) return [];
				const scope = scopes[scopeIndex]!;
				const size = Math.max(1, Math.min(16, tui.terminal.rows - 7));
				const fit = (text: string) => truncateToWidth(text, width);
				const lines = [theme.fg("accent", "Tool Guard · Rules")];
				const row = visible[selected];
				if (detail && row) {
					lines.push(`${labels[row.scope]} · ${display(row.label)}`);
					if (row.source) lines.push(display(row.source));
					const body = row.details.split("\n").flatMap((line) => wrapTextWithAnsi(display(line), width));
					maxScroll = Math.max(0, body.length - size);
					scroll = Math.min(scroll, maxScroll);
					lines.push(...body.slice(scroll, scroll + size));
					lines.push(theme.fg("dim", `${row.action ? `Enter ${row.action.name} · ` : ""}${maxScroll ? "↑/↓ Scroll · " : ""}Esc Back`));
				} else {
					const tabs = scopes.map((value) => value === scope ? theme.fg("accent", `[${labels[value]}]`) : labels[value]);
					lines.push(width >= 52 ? tabs.join("  ") : `← ${tabs[scopeIndex]} →`);
					const file = scope === "global" ? config.global : scope === "directory" && ctx.isProjectTrusted() ? config.directory : scope === "repo" ? config.repo : undefined;
					if (file) lines.push(theme.fg("dim", display(file.path)));
					if (visible.length === (warnings.length ? 1 : 0)) lines.push(emptyScope(ctx, config, scope));
					const start = Math.max(0, Math.min(selected - Math.floor(size / 2), visible.length - size));
					visible.slice(start, start + size).forEach((item, i) => {
						const prefix = scope === "all" && (i + start !== visible.length - 1 || warnings.length === 0) ? `${labels[item.scope]} · ` : "";
						const label = `${i + start === selected ? "> " : "  "}${prefix}${display(item.label)}`;
						lines.push(i + start === selected ? theme.fg("accent", label) : label);
					});
					lines.push(theme.fg("dim", `←/→ Scope · ↑/↓ Select · Enter Details · Esc Close${visible.length ? ` · ${selected + 1}/${visible.length}` : ""}`));
				}
				return lines.map(fit);
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) {
					if (!detail) return done(undefined);
					detail = false;
				} else if (keys.matches(data, "tui.select.confirm")) {
					const row = visible[selected];
					if (!row) return;
					if (detail) {
						if (row.action) return done(row);
						return;
					}
					detail = true;
					scroll = 0;
				} else if (!detail && (matchesKey(data, "left") || matchesKey(data, "right"))) {
					scopeIndex = (scopeIndex + (matchesKey(data, "left") ? -1 : 1) + scopes.length) % scopes.length;
					selected = 0;
					updateRows();
				} else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
					const dir = keys.matches(data, "tui.select.up") ? -1 : 1;
					if (detail) scroll = Math.max(0, Math.min(scroll + dir, maxScroll));
					else selected = Math.max(0, Math.min(selected + dir, visible.length - 1));
				} else return;
				cursor.scope = scopes[scopeIndex]!;
				cursor.index = selected;
				tui.requestRender();
			},
		};
	}, { blocked: { kind: "question", message: "Review Tool Guard rules" } });
}

export function registerGuardCommands(pi: ExtensionAPI, state: GuardCommandState) {
	pi.registerCommand("guard", {
		description: "Review or revoke Tool Guard rules, or export Bash decision history with /guard export",
		getArgumentCompletions: (prefix) => [...scopes.map((value) => ({ value, label: labels[value] })), { value: "export", label: "Export Bash decisions" }]
			.filter(({ value }) => value.startsWith(prefix)),
		handler: async (args, ctx) => {
			const input = args.trim();
			if (/^export(?:\s|$)/.test(input)) return exportBashHistory(ctx, input.slice("export".length).trim());
			const scope = input || "all";
			if (!scopes.some((candidate) => candidate === scope)) {
				ctx.ui.notify("Usage: /guard [all|session|directory|repo|global|system] or /guard export [--all] [--id ID] [--limit N] [--offset N]", "warning");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify("/guard requires an interactive session", "warning");
				return;
			}
			const cursor: Cursor = { scope: scope as Scope, index: 0 };
			while (true) {
				invalidateConfigCache();
				const config = await loadConfigs(ctx);
				const warnings = [...new Set([...state.getSessionRuleErrors(), ...config.errors])];
				const row = await browse(ctx, config, buildRows(ctx, state, config), warnings, cursor);
				const action = row?.action;
				if (!row || !action) break;
				const message = [`${labels[row.scope]} · ${display(row.label)}`, row.source && display(row.source), action.warning].filter(Boolean).join("\n");
				if (!await ctx.ui.confirm(`${action.name} rule?`, message)) continue;
				try { await action.apply(); }
				catch (error) { ctx.ui.notify(`Could not ${action.name.toLowerCase()} rule: ${display(error instanceof Error ? error.message : String(error))}`, "error"); }
			}
		},
	});
}
