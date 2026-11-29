export const SESSION_RULES_ENTRY_TYPE = "tool-guard-session-rules";
export const SESSION_SYSTEM_SETS_ENTRY_TYPE = "tool-guard:paused-system-sets";
export const LEGACY_SESSION_RULES_ENTRY_TYPE = "simple-permissions-session-rules";

export const WRITING_TOOLS = new Set(["write", "edit"]);

export const DIRECT_MODULE_ENTRY_CANDIDATES: Record<string, string[]> = {
	"tree-sitter": ["node_modules/tree-sitter/index.js"],
	"tree-sitter-bash": ["node_modules/tree-sitter-bash/bindings/node/index.js"],
};
