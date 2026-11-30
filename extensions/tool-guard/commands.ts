import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { exportBashHistory } from "./bash-history-export.ts";
import { reviewBashMigration } from "./bash-migration-ui.ts";
import { applyPersistentBashMigration, invalidateConfigCache, loadConfigs, removePersistentRule, setSystemPolicyEnabled, setSystemPolicySetEnabled, type PersistentRuleKind } from "./config-store.ts";
import { formatBashRule, scopeLabels, storedBashRule } from "./rule-utils.ts";
import type { BashRule, GitTarget, LegacyBashRule, LoadedConfigFile, LoadedConfigState, StoredBashRule, StoredWritePathRule, WritePathRule } from "./types.ts";

const labels = { all: "All", ...scopeLabels, system: "System" };
type Scope = keyof typeof labels;
const scopes = Object.keys(labels) as Scope[];

interface GuardCommandState {
	bashAllowRules: BashRule[];
	bashDenyRules: BashRule[];
	writeAllowDirectories: string[];
	writeAllowPaths: WritePathRule[];
	gitDenyTargets: GitTarget[];
	legacyBashRules?: LegacyBashRule[];
	applySessionBashMigration?: (legacy: LegacyBashRule[], replacements: (StoredBashRule | undefined)[]) => void;
	saveSessionRules: () => void;
	getSessionRuleErrors: () => string[];
	pausedSystemSets: ReadonlySet<string>;
	setSystemSetPaused: (id: string, paused: boolean) => void;
}

type RuleRow = {
	scope: Exclude<Scope, "all">;
	label: string;
	details: string;
	source?: string;
	action?: RuleAction;
	setActions?: RuleAction[];
	migrationCount?: number;
};

type RuleAction = {
	name: string;
	warning?: string;
	confirm?: false;
	apply(): void | Promise<void>;
};

type Cursor = { scope: Scope; index: number };

function display(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function bashLabel(rule: BashRule): string {
	const format = rule.invocation ? "Exact" : rule.cliRule ? ("bashAssignment" in rule.cliRule ? "Assignment" : "CLI") : "Arguments";
	return `${rule.list === "allow" ? "Allow" : "Deny"} · ${format} · ${formatBashRule(rule)}`;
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
	addMigration("session", state.legacyBashRules ?? [], "Current session", state.applySessionBashMigration
		? (legacy, replacements) => state.applySessionBashMigration!(legacy, replacements) : undefined);
	const addSession = <T>(entries: T[], label: (value: T) => string, detail: (value: T) => unknown, isDeny = false) => {
		entries.forEach((entry, index) => rows.push({
			scope: "session", label: label(entry), details: json(detail(entry)), source: "Session rule snapshot",
			action: { name: "Remove", warning: isDeny ? denyWarning : undefined, apply: () => removeSessionEntry(entries, index, entry, state.saveSessionRules) },
		}));
	};
	addSession(state.bashAllowRules, bashLabel, storedBashRule);
	addSession(state.bashDenyRules, bashLabel, storedBashRule, true);
	addSession(state.writeAllowDirectories, (path) => `Allow · Directory · ${path}`, (path) => ({ path }));
	addSession(state.writeAllowPaths, writePathLabel, writePathDetails);
	addSession(state.gitDenyTargets, gitLabel, (target) => target, true);

	if (ctx.isProjectTrusted()) {
		addPersistent(config.directory);
		if (config.repo) addPersistent(config.repo);
	}
	addPersistent(config.global);

	const available = config.systemPolicyAvailable !== false && config.global.errors.length === 0;
	const overrides = config.global.config.bash?.system;
	const disabledRules = new Set(overrides?.disabled);
	const sets = config.systemPolicySets ?? [];
	for (const set of sets) {
		const paused = state.pausedSystemSets.has(set.id);
		const status = !available ? "Unavailable" : !set.enabled ? "Disabled globally" : paused ? "Paused for this session"
			: set.id === "git-workflow" && !config.trustedGitTarget ? "On (requires trusted repo)" : "On";
		const setActions: RuleAction[] = [];
		if (available) {
			if (set.enabled || paused) setActions.push({
				name: paused ? "Resume for this session" : "Pause for this session", confirm: false,
				apply: () => state.setSystemSetPaused(set.id, !paused),
			});
			setActions.push({ name: set.enabled ? "Disable globally" : "Enable globally", warning: "This changes the set for all projects.",
				apply: () => setSystemPolicySetEnabled(ctx, set.enabled ? "disable" : "restore", set.id) });
		}
		rows.push({ scope: "system", label: `Set · ${set.id} · ${status}`, source: set.url.pathname,
			details: `${set.description}\n\nState: ${status}\nRules: ${set.entries.length}`, setActions });
	}
	for (const set of sets) for (const rule of set.entries) {
		const active = !disabledRules.has(rule.id) && set.enabled;
		const status = !available ? "Unavailable" : !active ? "Off" : state.pausedSystemSets.has(set.id) ? "Paused" : "On";
		rows.push({ scope: "system",
			label: `${status} · ${rule.id}${rule.description ? ` · ${rule.description}` : ""}`,
			details: `Set: ${set.id}\nBundled policy: ${set.url.pathname}\nGlobal overrides: ${config.global.path}\n\n${json(rule)}`,
			action: available && (set.enabled || (!set.globalEnabled && !overrides?.disabledSets?.includes(set.id))) ? {
				name: active ? "Disable" : "Restore", warning: "This changes the rule for all projects.",
				apply: () => setSystemPolicyEnabled(ctx, active ? "disable" : "restore", rule.id),
			} : undefined,
		});
	}
	return rows;

	function addMigration(
		scope: Exclude<Scope, "all" | "system">,
		legacy: LegacyBashRule[],
		source: string,
		apply?: (legacy: LegacyBashRule[], replacements: (StoredBashRule | undefined)[]) => void | Promise<void>,
	) {
		if (!legacy.length) return;
		const snapshot = structuredClone(legacy);
		rows.push({ scope, migrationCount: legacy.length, label: `Bash migration · ${legacy.length} legacy rule(s)`, source,
			details: "Legacy Bash regex rules are inactive. Review replacements and removals for this scope before applying. Cancel writes nothing.",
			action: apply ? { name: "Review migration", confirm: false,
				apply: () => reviewBashMigration(ctx, labels[scope], snapshot, (replacements) => apply(snapshot, replacements)) } : undefined,
		});
	}

	function addPersistent(file: LoadedConfigFile) {
		addMigration(file.scope, file.legacyBashRules ?? [], file.path,
			(legacy, replacements) => applyPersistentBashMigration(ctx, file, legacy, replacements));
		const add = <T>(kind: PersistentRuleKind, entries: T[], label: (value: T) => string, detail: (value: T) => unknown) => {
			entries.forEach((entry, index) => rows.push({
				scope: file.scope, label: label(entry), details: json(detail(entry)), source: file.path,
				action: { name: "Remove", warning: kind === "deny" || kind === "git-deny" || kind === "directory-deny" ? denyWarning : undefined,
					apply: () => removePersistentRule(ctx, file, kind, index) },
			}));
		};
		add("allow", file.allowRules, bashLabel, storedBashRule);
		add("deny", file.denyRules, bashLabel, storedBashRule);
		add("write", file.writeAllowDirectories, ({ path }) => `Allow · Directory · ${path}`, ({ path, description }) => ({ path, description }));
		add("directory-deny", file.directoryDenies ?? [], ({ path }) => `Deny · Directory · ${path}`, ({ path }) => ({ path }));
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
			visible = scope === "all" ? rows.filter((row) => row.migrationCount === undefined) : rows.filter((row) => row.scope === scope);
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
					lines.push(theme.fg("dim", `${row.setActions?.length ? "Enter Manage set · " : row.action ? `Enter ${row.action.name} · ` : ""}${maxScroll ? "↑/↓ Scroll · " : ""}Esc Back`));
				} else {
					const tabs = scopes.map((value) => value === scope ? theme.fg("accent", `[${labels[value]}]`) : labels[value]);
					lines.push(width >= 52 ? tabs.join("  ") : `← ${tabs[scopeIndex]} →`);
					if (scope === "all") {
						const status = (value: "session" | "directory" | "repo" | "global") => {
							const count = rows.find((row) => row.scope === value && row.migrationCount !== undefined)?.migrationCount ?? 0;
							const unavailable = ((value === "directory" || value === "repo") && !ctx.isProjectTrusted()) || (value === "repo" && !config.repo);
							return `${labels[value]}: ${unavailable ? "unavailable" : count ? `${count} pending` : "none"}`;
						};
						lines.push(theme.fg("dim", `Bash migration · ${status("session")} · ${status("directory")}`));
						lines.push(theme.fg("dim", `Bash migration · ${status("repo")} · ${status("global")} · Select a scope tab to review`));
					}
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
						if (row.action || row.setActions?.length) return done(row);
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
		getArgumentCompletions: (prefix) => "export".startsWith(prefix) ? [{ value: "export", label: "Export Bash decisions" }] : [],
		handler: async (args, ctx) => {
			const input = args.trim();
			if (/^export(?:\s|$)/.test(input)) return exportBashHistory(ctx, input.slice("export".length).trim());
			if (input) {
				ctx.ui.notify("Usage: /guard or /guard export [--all] [--id ID] [--limit N] [--offset N]", "warning");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify("/guard requires an interactive session", "warning");
				return;
			}
			const cursor: Cursor = { scope: "all", index: 0 };
			while (true) {
				invalidateConfigCache();
				const config = await loadConfigs(ctx);
				const warnings = [...new Set([...state.getSessionRuleErrors(), ...config.errors])];
				const row = await browse(ctx, config, buildRows(ctx, state, config), warnings, cursor);
				if (!row) break;
				const choices = row.setActions;
				const picked = choices && await ctx.ui.select(display(row.label), choices.map(({ name }) => name));
				const action = choices ? choices.find(({ name }) => name === picked) : row.action;
				if (!action) continue;
				const message = [`${labels[row.scope]} · ${display(row.label)}`, row.source && display(row.source), action.warning].filter(Boolean).join("\n");
				if (action.confirm !== false && !await ctx.ui.confirm(`${action.name}${choices ? "" : " rule"}?`, message)) continue;
				try { await action.apply(); }
				catch (error) { ctx.ui.notify(`Could not ${action.name.toLowerCase()}: ${display(error instanceof Error ? error.message : String(error))}`, "error"); }
			}
		},
	});
}
