# AGENTS.md

Guidance for coding agents working in this repository.

## Project overview

`pi-tool-guard` is a small pi extension that adds a convenience permission gate for agent activity:

- `write`, `edit`, supported Bash output redirects, and resolved Bash `cd` use the starting workspace and scoped folder allows. Global directory denies override file and folder approvals. Dedicated read/list/search tools are ungated.
- `bash` tool calls are parsed with `tree-sitter-bash` and evaluated per subcommand. Controlled agent Bash starts with `lastpipe` off; simple pipelines can preserve context. Authorize-only delegates do not get that guarantee. User `!` / `!!` shell escapes are not gated.
- PowerShell tool calls are not gated by this extension.
- In strict mode, the first matching allow rule wins in this order: session, trusted directory, trusted repo, global, System. System rules are shipped, read-only Bash rules grouped into `default` and `git-workflow` sets, both enabled by default. A command without a matching allow needs confirmation. A matching deny blocks the call.

This is **not** a sandbox. It is a pi extension that runs with normal user permissions.

## Important files

- `extensions/tool-guard.ts` — the extension entry point; keep this as the package-advertised extension file.
- `extensions/tool-guard/main.ts` — main extension wiring and event registration.
- `extensions/tool-guard/commands.ts` — slash command registration.
- `extensions/tool-guard/config-store.ts` — directory/repo/global rule loading and persistence.
- `extensions/tool-guard/session-rules.ts` — session rule loading and persistence.
- `extensions/tool-guard/tree-sitter.ts` — lazy `tree-sitter` / `tree-sitter-bash` loading.
- `extensions/tool-guard/bash-analysis.ts` — Bash parsing, command facts, and diagnostics for unresolved shell syntax.
- `extensions/tool-guard/bash-cli-rule.ts` — shared compiler and matcher for declarative Bash command rules.
- `extensions/tool-guard/bash-evaluation.ts` — allow/deny evaluation for parsed Bash subcommands.
- `extensions/tool-guard/bash-confirm.ts` — shell confirmation flow.
- `extensions/tool-guard/system/default.system.json` — versioned default System rules with stable IDs.
- `extensions/tool-guard/system/git-workflow.system.json` — bounded Git staging and commit rules.
- `extensions/tool-guard/system-policy.ts` — System set loading, validation, and global disable overrides.
- `extensions/tool-guard/path-policy.ts` — path canonicalization and inside/outside-CWD checks.
- `extensions/tool-guard/ui.ts` — confirmation UI.
- `extensions/tool-guard/rule-utils.ts` — structured Bash rule compilation and matching.
- `extensions/tool-guard/types.ts` — shared types.
- `README.md` — user-facing documentation and command examples.
- `package.json` — package metadata and pi extension entry point.

## Local usage

Run pi with this extension from a checkout:

```bash
pi -e /path/to/pi-tool-guard
```

The package advertises the extension via:

```json
{
  "pi": {
    "extensions": ["./extensions/tool-guard.ts"]
  }
}
```

## Extension behavior to preserve

When modifying the extension, preserve these policy expectations unless explicitly asked otherwise:

1. Reads/list/searches are not gated by this extension.
2. Path-gate `write`, `edit`, supported literal Bash output redirects, and resolved `cd`. Check global directory denies for the Bash starting directory and recognized targets before prompting. Treat command and output-path approvals independently.
3. Paths are canonicalized through existing parents so symlinks cannot make outside-CWD writes look inside CWD.
4. Keep Bash command facts separate from approval decisions. Use the shared matcher for shipped and user-authored declarative rules. With System disabled and no other allow rules, no Bash subcommand is approved automatically in strict mode.
5. System rules do not grant file permission. Evaluate supported Bash output redirects separately, after command and Git target denies. Recognize discards to `/dev/null` and Windows `NUL`. Do not turn unsupported redirects into write-path rules.
6. Persist session rules as custom entries in the current pi session file and directory/repo/global rules in JSON config files. System rules are read-only. Global config can disable sets or individual rules; session set pauses are saved in the current pi session and survive reload and reopening that session. Removing user rules does not restore System rules.
7. Deny rules override matching allow rules for Bash subcommands. Structured Bash command denies check both original and normalized Git arguments when available, and Git target denies still apply.
8. Non-UI sessions block operations that require confirmation.
9. Write confirmations default to `Allow for session`, which saves the exact resolved file path as a session rule. The remaining actions are `Create allow rule`, `Allow once`, `Deny`, and global allow/deny for the file's containing directory, in that order. The path-rule editor uses Tab/Shift+Tab for scope strips and Left/Right on the Glob/Regex row. Glob supports `*`, `**`, and `?`; glob and regex match the full resolved path. Folder rules retain their existing semantics. Use the same dialog for supported Bash redirects and include the redirect and its command.


## User commands provided by the extension

Register exactly two commands:

- `/guard` — open the rule browser at All. Select All, Session, Directory, Repo, Global, or System through the browser tabs only; scope arguments are not accepted. Global excludes System rules; All includes them. `/guard export [--all] [--id ID] [--limit N] [--offset N]` defaults to all current-branch Bash decision records with manual actions, newest first. `--all` adds automatic decisions; `--id` matches an exact call/request ID. Pagination applies only through explicit `--limit`/`--offset`; there is no artifact size cap. After validation, export immediately writes a new JSON file in CWD, owner-only on supported platforms, without a preview or confirmation. The success notice announces the path and warns that the report is unredacted; users should review it before sharing. Export requires a UI. Do not expose history as an agent tool or add export content to the model transcript or context.
- `/yolo` — toggle the runtime bypass for all guard checks, including denies and outside-CWD writes.

Browser controls: Left/Right changes scope tabs, Up/Down selects a row, Enter opens details, and Esc returns or closes. The System tab lists set controls before individual rules. In set details, Enter opens Manage set: choose Pause/Resume for this session without confirmation, or Enable/Disable globally with confirmation. Individual rule details retain confirmed user-rule removal or global System-rule disable/restore. Write-path rules appear and can be removed like other user rules. Do not provide general rule creation, clear, or bulk rule-removal commands or browser actions. Do not provide a built-in legacy Bash migration UI, advisor, transformation, or apply action. Detect and preserve legacy entries. On request, an agent can help draft an external or manual config transformation for user review; the extension must not apply it automatically.

Normal shell and write approval dialogs retain rule saving. Default Bash session approval saves the highlighted executable and exact argument vector when available. Do not execute legacy full-command regexes. Unresolved legacy denies block Bash until replaced or removed. Add manual allows and denies in persistent JSON configs using `bash.allow`, `bash.deny`, `write.allowPaths`, `write.allowDirectories`, and `git.denyTargets` (absolute `gitDir` and optional `workTree` paths). Global-only `bash.system` supports `enabled`, a `disabled` list of System rule IDs, and `disabledSets` containing set IDs. `write.allowPaths` is an array of `{ "kind": "exact" | "glob" | "regex", "pattern": "..." }` entries. Session quick approval automatically saves an `exact` entry. Existing `write.allowDirectories` entries keep their scope and also allow resolved `cd`; global `directory.deny` denies canonical directory trees. See `README.md` for config examples.

The `git-workflow` set applies only to the current trusted, resolved worktree, with an exact match of both metadata directory and worktree paths. It permits bounded `git add` forms (including `-A`) and `git commit` forms (including messages and `--amend`), not `git push`. Shipped Git rules that restrict configured helpers accept them only when both resolved target paths exactly match the current trusted worktree. Configured pagers, hooks, filters, diff/textconv helpers, and filesystem monitors can execute code. Helper restrictions for untrusted projects and other targets remain unchanged, as do supported command forms, target resolution, Git environment checks, and command and target denies. Denies remain first; pausing a set does not suppress user-authored allows.

## Bash history compatibility

Version 2 history records persist the exact requested Bash command for all call types, including nested and delegated calls. Each analyzed item retains its original command text (before Git normalization when available), so manual action indexes map to commands. Do not add item or action size caps to new records. Preserve legacy version 1 metadata, including any truncated flag; recover the exact full command only from an unambiguous matching top-level Bash transcript entry. Otherwise keep the legacy record metadata-only. Export does not change policy.

## Development notes

- The project is ESM (`"type": "module"`).
- Run `npm test` for the test suite. When changing System policy packaging, use `npm pack --dry-run` to check that both `extensions/tool-guard/system/default.system.json` and `extensions/tool-guard/system/git-workflow.system.json` are included.
- Use `npm version` to create new versions; do not manually edit the version in `package.json` or `package-lock.json`.
- Keep README behavior descriptions in sync with the implementation under `extensions/tool-guard/`.
- When changing request routing, policy evaluation, approval flow, or persistence, review the Mermaid diagram and module descriptions in `docs/implemented/architecture-overview.md`. Update affected parts in the same change.
- Keep the extension entry point in `extensions/tool-guard.ts` pointing at the main implementation under `extensions/tool-guard/main.ts`.
- Prefer responsibility-based modules under `extensions/tool-guard/` instead of growing `extensions/tool-guard.ts` again.
- When changing Bash parsing, preserve per-stage evaluation of simple pipelines and account for redirects on both commands and enclosing pipelines.
