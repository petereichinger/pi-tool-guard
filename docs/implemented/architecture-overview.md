# Architecture overview

Tool Guard is a pi extension that authorizes selected agent tool calls before execution. It is a convenience permission gate, not a sandbox. The package entry point is [`extensions/tool-guard.ts`](../../extensions/tool-guard.ts); implementation modules live under [`extensions/tool-guard/`](../../extensions/tool-guard/).

## Request flow

```mermaid
flowchart TD
    Tool["Pi tool_call"] --> Route["main.ts: route request"]
    Delegated["Delegated shell request"] --> Route
    Route --> Yolo{"YOLO enabled?"}
    Yolo -->|Yes| Allow["Return permission to caller"]
    Yolo -->|No| Kind{"Request type"}
    Kind -->|Bash| Queue["Permission queue"]
    Kind -->|Write or edit| Path["Canonicalize target path"]
    Kind -->|Other| Allow
    Path --> Inside{"Inside working directory?"}
    Inside -->|Yes| Allow
    Inside -->|No| Queue
    Queue --> Evaluate["Reload rules; parse Bash and resolve redirect targets"]
    Rules[("Session rules and scoped JSON configs")] --> Evaluate
    Sets["system-policy.ts: load default + git-workflow sets"] --> Evaluate
    Global[("Global bash.system: enabled, disabledSets, disabled")] --> Sets
    Paused[("Session paused System sets")] --> Evaluate
    Target["Exact current trusted resolved Git target: workflow and helper eligibility"] --> Evaluate
    Browser["/guard: All; scopes via tabs only"] --> System["System tab: sets, then individual rules"]
    System --> Details["Enter: set details; Enter: Manage set"]
    Details -->|Pause or Resume for this session| Paused
    Details -->|Enable or Disable globally| Confirm{"Confirm global change?"}
    Confirm -->|Yes| Global
    Evaluate -->|Bash| Shell["Check command and Git denies, then command allows"]
    Evaluate -->|Write or edit| File["Check write-path policy"]
    Shell -->|Denied| Block["Block request"]
    Shell -->|Pending, no UI| Block
    Shell -->|Pending, UI available| ShellPrompt["Ask for command approval"]
    ShellPrompt -->|Deny or cancel| Block
    ShellPrompt -->|Allow once or save rule| Shell
    Shell -->|Commands allowed| File
    File -->|All paths allowed| Allow
    File -->|Pending, no UI| Block
    File -->|Pending, UI available| FilePrompt["Ask once per unapproved file path"]
    FilePrompt -->|Deny or cancel| Block
    FilePrompt -->|Allow once or save rule| File

    Allow -.->|Bash only| History[("Session decision history")]
    Block -.->|Bash only| History
    History --> Export["/guard export: validate options and build unredacted report"]
    Export -->|UI available| Report["Write new JSON file; owner-only where supported"]
    Report --> Notice["Announce path and warn report is unredacted"]
```

Other tool calls pass through unchanged. PowerShell tool calls, reads, lists, and searches are not gated. User `!` and `!!` shell escapes are outside this agent-tool flow.

[`main.ts`](../../extensions/tool-guard/main.ts) registers session loading, the policy text added before agent startup, tool-call handling, and delegated authorization. It returns a block reason or lets pi continue; it does not execute the requested command. [`permission-queue.ts`](../../extensions/tool-guard/permission-queue.ts) serializes permission requests. After waiting, a request reloads persistent rules and checks current session rules so an earlier approval can satisfy a queued request. Bash analysis runs inside the queue, so Git targets and redirect paths are resolved after waiting.

## Bash: facts, policy, and prompts

These are separate responsibilities:

1. **Parse and describe.** [`tree-sitter.ts`](../../extensions/tool-guard/tree-sitter.ts) lazily loads `tree-sitter` and `tree-sitter-bash`. [`bash-analysis.ts`](../../extensions/tool-guard/bash-analysis.ts) produces source-ordered command items, diagnostic reasons, and facts for supported syntax. Facts include a static executable and arguments, redirect classification, supported assignment state, and selected directory and Git context. [`bash-context.ts`](../../extensions/tool-guard/bash-context.ts) tracks supported shell context. A static `set -o pipefail` preserves context unless a known `SHELLOPTS` value could change; it does not grant approval for the command itself. Simple path globs and supported brace lists in arguments can preserve context for later commands without granting approval to the current command; [`git-analysis.ts`](../../extensions/tool-guard/git-analysis.ts) resolves Git targets and normalizes command text. Simple pipeline stages are separate items. Redirects on commands and enclosing pipelines are accounted for. Literal `2>&1` is classified as non-file descriptor duplication; unsupported constructs remain explicit review items. Analysis does not grant permission.
2. **Evaluate rules.** [`bash-evaluation.ts`](../../extensions/tool-guard/bash-evaluation.ts) checks command denies before allows. Denies match both original and normalized Git command text. The first matching allow wins in session, trusted directory, trusted repo, global, then System order. No match means pending approval, not automatic permission. [`rule-utils.ts`](../../extensions/tool-guard/rule-utils.ts) dispatches regex, structured argument, and declarative matching. [`bash-cli-rule.ts`](../../extensions/tool-guard/bash-cli-rule.ts) supplies the shared declarative compiler and matcher for both shipped and user rules. [`system-policy.ts`](../../extensions/tool-guard/system-policy.ts) loads the enabled-by-default [`default`](../../extensions/tool-guard/system/default.system.json) and [`git-workflow`](../../extensions/tool-guard/system/git-workflow.system.json) sets. Global `bash.system.enabled`, `disabledSets`, and `disabled` select available System rules. Evaluation filters out session-paused sets and limits Git workflow rules to an exact match of the current trusted, resolved metadata directory and worktree pair. User-authored allows still apply when a set is paused or disabled. Shipped Git rules that restrict configured helpers accept them when both resolved target paths exactly match the current trusted worktree. This includes pagers, hooks, filters, diff/textconv helpers, and filesystem monitors, which can execute code. Helper restrictions for untrusted projects and other targets remain unchanged. This exception does not change supported command forms, target resolution, Git environment checks, or command and target denies.
3. **Authorize the complete request.** [`bash-confirm.ts`](../../extensions/tool-guard/bash-confirm.ts) evaluates all items and checks explicit Git target denies. Any matching deny blocks the whole call, even if another item is allowed. Resolved repositories and worktrees do not require separate approval. [`ui.ts`](../../extensions/tool-guard/ui.ts) presents pending commands and rule editors. When all command items are allowed, [`bash-write-confirm.ts`](../../extensions/tool-guard/bash-write-confirm.ts) checks the separate output targets under the same queue request. Without a UI, pending command or file permissions block the call.

For pending Git commands, rule evaluation can replace the generic no-match reason with an unresolved-target reason or a helper restriction. The helper reason applies only if an active rule matched every other condition. These reasons do not change authorization. See [Git approval reasons](bash-decision-history.md#git-approval-reasons).

The normal session action saves an exact rule for the highlighted item. The rule editor can save broader supported rules or approve all pending commands for the session. Saved or updated rules are checked again before authorization. **Allow once** approves the pending commands without saving a rule. It does not approve file targets.

The `git-workflow` set permits bounded staging (`git add`, including `-A`) and commits (`git commit`, including messages and `--amend`), not push. It does not extend to other repositories, linked worktrees, bare repositories, or unresolved targets. Git hooks may run; command and Git target denies still take priority. See [System Bash rules](../../README.md#system-bash-rules) for supported options.

System rules cover specific command forms, not all invocations of a command name. A CLI rule can opt in to path glob operands that cannot expand to options. It can require a known operand before relative globs, as for the filter in `jq` and the search pattern in `rg`. The matcher does not use globs as option values or count them as known operands. A rule can opt in to repeated options, such as `git blame -L`, or optional values that must be attached, such as `git blame -M20`. An optional value never consumes the next argument. A rule can also require an attached value, as for `git show --format=...`. System rules do not grant file permission. A rule can explicitly permit a recognized discard to `/dev/null` or Windows `NUL`. Supported literal `>` and `>>` redirects are separated before command allow matching; raw command and Git deny checks still apply. Unsupported redirects stay in the ordinary Bash review.

## Writes

[`path-policy.ts`](../../extensions/tool-guard/path-policy.ts) resolves `write` and `edit` paths relative to pi's working directory, strips an optional `@` prefix, and canonicalizes through existing parents. [`bash-write-redirect.ts`](../../extensions/tool-guard/bash-write-redirect.ts) instead resolves literal redirect targets from the effective shell directory, preserving `@` and following symlinks before `..`. Both accept a new file under an existing directory, and both use pi's canonical working directory as the automatic allow boundary.

An outside target passes through the permission queue and is compared with session and persistent folder/path allows. [`write-path-rules.ts`](../../extensions/tool-guard/write-path-rules.ts) matches exact, glob, or regex rules against the full resolved path. Folder rules retain descendant semantics. If no rule matches, the dialog defaults to **Allow for session**, saving the exact resolved file path. Other actions are **Create allow rule**, **Allow once**, and **Deny**. A required prompt without a UI blocks the write. Bash groups redirects by canonical target and shows each pending path once per call.

## Delegated authorization

Other extensions can emit `tool-guard:authorize-shell:v1` with `{ ctx, shell, command, respond }`, where `shell` is `bash`. The handler validates the request shape and calls the same shell authorization function as direct tool calls. `respond` receives a promise resolving to `null` for permission or a string block reason. The caller remains responsible for waiting for and enforcing that result before execution.

Delegated calls share the guard's session rules, persistent rules, queue, prompts, and YOLO state. Each delegated Bash request receives a local request ID for decision history. This event is an integration contract, not an execution service or a security boundary against other extensions.

## Persistence, browser, and export

- [`session-rules.ts`](../../extensions/tool-guard/session-rules.ts) restores the latest saved session-rule snapshot. Changes append a `tool-guard-session-rules` custom entry to the pi session file. It also restores session set pauses from `tool-guard:paused-system-sets` custom entries. Pauses survive reload and quitting/resuming the same session; they do not change global config.
- [`config-store.ts`](../../extensions/tool-guard/config-store.ts) loads and saves directory, repo, and global JSON through the scoped config store. Project trust controls directory/repo rules; writing those scopes is rejected for untrusted projects. Invalid entries produce diagnostics rather than usable rules. See the [main README](../../README.md) for config locations and formats.
- System policy is shipped and read-only. Global `bash.system.enabled` controls all System rules, `disabledSets` lists disabled set IDs, and `disabled` lists disabled rule IDs. Both sets are enabled by default. Session pauses suppress a set without changing global settings; resuming cannot override a global disable. Removing user rules does not restore disabled System rules.
- [`commands.ts`](../../extensions/tool-guard/commands.ts) provides `/guard`, always opening All with scope selection through tabs only. The System tab lists set controls before individual rules. Enter opens details; Enter again on a set opens Manage set. Pause/Resume for this session needs no confirmation; Enable/Disable globally requires confirmation. Individual user-rule removal and System-rule disable/restore still require confirmation. `/yolo`, wired by [`yolo-mode.ts`](../../extensions/tool-guard/yolo-mode.ts), is a runtime bypass of all checks, including denies and outside-CWD writes.
- [`bash-decision-history.ts`](../../extensions/tool-guard/bash-decision-history.ts) persists version 2 Bash authorization records: the exact requested command for all call types (including nested and delegated calls), source IDs, final outcome, item decisions, rule scope/kind, System IDs, and manual actions. Each analyzed item retains its original command text, before Git normalization when available, so manual action indexes map to commands. Items that needed Bash approval keep their `approvalReason` through reevaluation and export, including Git-specific reasons from rule evaluation. New records have no item or action size caps. User rule patterns are not copied. Direct calls need a tool-call ID; delegated calls use their local request ID. Manual redirect actions include the resolved `path`. Standalone `write` and `edit` decisions are not included.
- [`bash-history-export.ts`](../../extensions/tool-guard/bash-history-export.ts) implements `/guard export [--all] [--id ID] [--limit N] [--offset N]`. It defaults to all current-branch records with manual actions, newest first. `--all` adds automatic decisions; `--id` is an exact call/request ID match. Pagination applies only when `--limit` or `--offset` is explicit; there is no artifact size cap. Legacy version 1 records retain their recorded metadata, including any truncated flag. Only an unambiguous matching top-level Bash transcript entry can supply their exact full command; otherwise they remain metadata-only. Reports are not redacted. After validating options and building the report, export immediately writes a new JSON file in CWD, with owner-only permissions on supported platforms; it does not preview the report or ask for confirmation. The success notice announces the file path and warns that the report is unredacted. Users must review before sharing. Export requires a UI, changes no policy, exposes no agent tool, and adds nothing to the model transcript or context. See [Bash decision history](bash-decision-history.md).

## Limits

- Authorization is not proof of execution, success, or safety. Commands and extensions still run with normal user permissions.
- Static Bash analysis does not implement a full shell runtime. Unsupported syntax, unresolved expansions, parse errors, or a missing parser require review unless an applicable user rule allows the resulting item. Declarative facts are unavailable when parsing fails.
- Broad user rules can approve behavior outside System policy's narrow forms. YOLO bypasses analysis and denies entirely.
- Path canonicalization is a pre-execution check, not filesystem isolation; it cannot prevent filesystem changes between checking and execution.
- Independent execution paths and other mutating tools are not covered automatically. Delegated integrations must enforce the authorization result themselves.
