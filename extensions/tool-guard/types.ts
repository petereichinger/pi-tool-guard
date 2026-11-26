import type { BashArgumentPattern, CompiledBashArgumentPattern } from "./bash-argument-rules.ts";

export type BashRuleScope = "session" | "directory" | "repo" | "global";
export type PersistentBashRuleScope = Exclude<BashRuleScope, "session">;
export type BashRuleList = "allow" | "deny";

type BashRuleCommon = {
	scope: BashRuleScope;
	description?: string;
};

export type BashRegexRule = BashRuleCommon & {
	list: BashRuleList;
	source: string;
	regex: RegExp;
	argumentPattern?: never;
};

export type BashArgumentRule = BashRuleCommon & {
	list: "allow";
	argumentPattern: CompiledBashArgumentPattern;
	source?: never;
	regex?: never;
};

export type BashRule = BashRegexRule | BashArgumentRule;

export type StoredBashRule = string | { source?: unknown; argumentPattern?: unknown; description?: unknown };
export type StoredWriteDirectoryRule = string | { path?: unknown; description?: unknown };

export type WriteDirectoryRule = {
	path: string;
	scope: BashRuleScope;
	description?: string;
};

export type GitTarget = {
	gitDir: string;
	workTree?: string;
};

export type PermissionConfig = {
	git?: { allowTargets?: GitTarget[]; denyTargets?: GitTarget[] };
	version?: number;
	bash?: {
		allow?: StoredBashRule[];
		deny?: StoredBashRule[];
	};
	write?: {
		allowDirectories?: StoredWriteDirectoryRule[];
	};
	bashAllowRules?: StoredBashRule[];
};

export type RepoConfigLocation = {
	repoRoot: string;
	commonDir: string;
	configPath: string;
};

export type LoadedConfigFile = {
	path: string;
	scope: PersistentBashRuleScope;
	config: PermissionConfig;
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: WriteDirectoryRule[];
	gitAllowTargets?: GitTarget[];
	gitDenyTargets?: GitTarget[];
	errors: string[];
};

export type LoadedConfigState = {
	cwd: string;
	global: LoadedConfigFile;
	directory: LoadedConfigFile;
	repo?: LoadedConfigFile;
	repoLocation?: RepoConfigLocation;
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: WriteDirectoryRule[];
	gitAllowTargets?: GitTarget[];
	gitDenyTargets?: GitTarget[];
	errors: string[];
};

export type LoadedSessionRuleState = {
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: string[];
	gitAllowTargets?: GitTarget[];
	gitDenyTargets?: GitTarget[];
	errors: string[];
};

export type BashCommandRisk = {
	command: string;
	originalCommand?: string;
	git?: { target?: GitTarget; error?: string };
	name: string;
	harmless: boolean;
	unfamiliar?: true;
	reason: string;
	splitter?: string;
};

export type BashAnalysis = {
	parserAvailable: boolean;
	commands: BashCommandRisk[];
	error?: string;
};

export type BashRuleDecision = { type: "allow" | "deny"; rule: BashRule };

export type EvaluatedBashCommand = BashCommandRisk & {
	index: number;
	allowedOnce: boolean;
	ruleDecision?: BashRuleDecision;
};

export type BashAnalysisEvaluation = {
	commands: EvaluatedBashCommand[];
	denied?: EvaluatedBashCommand;
	pendingDangerous: EvaluatedBashCommand[];
};

export type BashDialogDecision =
	| { type: "allow-once" }
	| { type: "allow-session" }
	| { type: "block" }
	| { type: "save"; scope: BashRuleScope; mode: "exact" }
	| { type: "save"; scope: BashRuleScope; mode: "regex"; source: string }
	| { type: "save"; scope: BashRuleScope; mode: "arguments"; pattern: BashArgumentPattern };

export type FileMutationSaveMode = "folder" | "custom";

export type FileMutationDecision =
	| { type: "allow-once" }
	| { type: "block" }
	| { type: "save"; scope: BashRuleScope; mode: FileMutationSaveMode };
