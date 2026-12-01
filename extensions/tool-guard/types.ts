import type { BashArgumentCommand, BashArgumentPattern, CompiledBashArgumentPattern } from "./bash-argument-rules.ts";
import type { BashAssignmentFacts, BashDeclarativeRuleSpec, CliCommandFacts } from "./bash-cli-rule.ts";
import type { GhGraphqlPattern } from "./gh-graphql-rule.ts";
import type { SystemPolicySet } from "./system-policy.ts";

export type StructuredBashPattern = BashArgumentPattern | GhGraphqlPattern;

export type BashRuleScope = "session" | "directory" | "repo" | "global";
export type PersistentBashRuleScope = Exclude<BashRuleScope, "session">;
export type BashRuleList = "allow" | "deny";

type BashRuleCommon = {
	scope: BashRuleScope;
	description?: string;
};

export type BashInvocation = { executable: string; argv: string[] };

export type BashInvocationRule = BashRuleCommon & {
	list: BashRuleList;
	invocation: BashInvocation;
	argumentPattern?: never;
	cliRule?: never;
};

export type BashArgumentRule = BashRuleCommon & {
	list: "allow";
	cliRule?: never;
	argumentPattern: CompiledBashArgumentPattern | { graphqlPattern: GhGraphqlPattern };
	invocation?: never;
};

export type BashCliRule = Omit<BashRuleCommon, "scope"> & {
	scope: BashRuleScope | "system";
	list: BashRuleList;
	cliRule: BashDeclarativeRuleSpec;
	argumentPattern?: never;
	invocation?: never;
};

export type BashRule = BashInvocationRule | BashArgumentRule | BashCliRule;

export type StoredBashRule = string | { source?: unknown; argumentPattern?: unknown; description?: unknown; id?: unknown; bashCommand?: unknown; bashAssignment?: unknown; bashInvocation?: unknown };
export type LegacyBashRule = { list: BashRuleList; index: number; entry: StoredBashRule; source: string };
export type StoredWriteDirectoryRule = string | { path?: unknown; description?: unknown };
export type StoredWritePathRule = { kind: "exact" | "glob" | "regex"; pattern: string };
export type WritePathRule = StoredWritePathRule & { scope: BashRuleScope; regex: RegExp };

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
	directory?: { deny?: string[] };
	git?: { denyTargets?: GitTarget[] };
	version?: number;
	bash?: {
		system?: { enabled?: boolean; disabled?: string[]; disabledSets?: string[] };
		allow?: StoredBashRule[];
		deny?: StoredBashRule[];
	};
	write?: {
		allowDirectories?: StoredWriteDirectoryRule[];
		allowPaths?: StoredWritePathRule[];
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
	legacyBashRules?: LegacyBashRule[];
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: WriteDirectoryRule[];
	writeAllowPaths?: WritePathRule[];
	gitDenyTargets?: GitTarget[];
	directoryDenies?: WriteDirectoryRule[];
	errors: string[];
};

export type LoadedConfigState = {
	cwd: string;
	systemPolicyEntries?: BashDeclarativeRuleSpec[];
	systemPolicySets?: SystemPolicySet[];
	systemPolicyAvailable?: boolean;
	trustedGitTarget?: GitTarget;
	global: LoadedConfigFile;
	directory: LoadedConfigFile;
	repo?: LoadedConfigFile;
	repoLocation?: RepoConfigLocation;
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: WriteDirectoryRule[];
	writeAllowPaths?: WritePathRule[];
	gitDenyTargets?: GitTarget[];
	directoryDenies?: WriteDirectoryRule[];
	errors: string[];
};

export type LoadedSessionRuleState = {
	legacyBashRules?: LegacyBashRule[];
	allowRules: BashRule[];
	denyRules: BashRule[];
	writeAllowDirectories: string[];
	writeAllowPaths?: WritePathRule[];
	gitDenyTargets: GitTarget[];
	errors: string[];
};

export type BashCommandRisk = {
	command: string;
	getArgumentCommand?: () => BashArgumentCommand | undefined;
	writeRedirects?: import("./bash-write-redirect.ts").BashWriteRedirect[];
	cliFacts?: CliCommandFacts;
	originalCliFacts?: CliCommandFacts;
	assignmentFacts?: BashAssignmentFacts;
	originalCommand?: string;
	git?: { target?: GitTarget; error?: string };
	cdDestination?: string;
	blockedBuiltin?: string;
	name: string;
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
	directoryAllowScope?: BashRuleScope;
	ruleDecision?: BashRuleDecision;
};

export type BashAnalysisEvaluation = {
	commands: EvaluatedBashCommand[];
	denied?: EvaluatedBashCommand;
	pendingDangerous: EvaluatedBashCommand[];
};

export type BashSetUpdate = {
	scope: BashRuleScope;
	pattern: BashArgumentPattern;
	additions: readonly { index: number; argument: string; values: readonly string[] }[];
	mismatch?: { index: number; patternIndex: number; previous: string; current: string };
};

export type BashDialogDecision =
	| { type: "allow-once" }
	| { type: "allow-session" }
	| { type: "expand-set-rule"; scope: BashRuleScope; pattern?: BashArgumentPattern }
	| { type: "block" }
	| { type: "save"; scope: BashRuleScope; mode: "exact" }
	| { type: "save"; scope: BashRuleScope; mode: "arguments"; pattern: BashArgumentPattern }
	| { type: "save"; scope: BashRuleScope; mode: "graphql"; pattern: GhGraphqlPattern };
