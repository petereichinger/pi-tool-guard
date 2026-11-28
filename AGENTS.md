# AGENTS.md

Guidance for coding agents working in this repository.

## Project overview

`pi-tool-guard` is a small pi extension that adds a convenience permission gate for agent activity:

- `write` and `edit` tool calls are allowed inside the current pi working directory.
- `write` and `edit` outside the current working directory require confirmation unless a scoped write-directory rule allows the path.
- `bash` tool calls are parsed with `tree-sitter-bash` and evaluated per subcommand. User `!` / `!!` shell escapes are not gated.
- Non-empty `powershell` tool calls use the same rule and confirmation flow, but rules match the complete script.
- In strict mode, the first matching allow rule wins in this order: session, trusted directory, trusted repo, global, System. System rules are shipped, read-only Bash rules for specific command forms. A command without a matching allow needs confirmation. A matching deny blocks the call.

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
- `extensions/tool-guard/system-policy.json` — versioned System Bash rules with stable IDs.
- `extensions/tool-guard/system-policy.ts` — System policy loading, validation, and global disable overrides.
- `extensions/tool-guard/path-policy.ts` — path canonicalization and inside/outside-CWD checks.
- `extensions/tool-guard/ui.ts` — confirmation UI.
- `extensions/tool-guard/rule-utils.ts` — shared regex/rule helpers.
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
2. Only `write` and `edit` tool calls are path-gated.
3. Paths are canonicalized through existing parents so symlinks cannot make outside-CWD writes look inside CWD.
4. Keep Bash command facts separate from approval decisions. Use the shared matcher for shipped and user-authored declarative rules. With System disabled and no other allow rules, no Bash subcommand is approved automatically in strict mode.
5. System rules do not allow file-writing redirects. A rule can explicitly allow a recognized discard to `/dev/null`. Do not treat an unresolved redirect as safe.
6. Persist session rules as custom entries in the current pi session file and directory/repo/global rules in JSON config files. System rules are read-only; only global config can disable them. Clearing user rules does not restore System rules.
7. Deny rules override matching allow rules for Bash subcommands and complete PowerShell scripts. Bash command denies check both original and normalized Git command text, and Git target denies still apply.
8. Non-UI sessions block operations that require confirmation.

## User commands provided by the extension

- `/guard-allow [session|directory|repo|global] <regex>` — allow matching Bash sub-commands or complete PowerShell scripts; scope defaults to session.
- `/guard-allow-exact [session|directory|repo|global] <command>` — allow one exact shell command; scope defaults to session.
- `/guard-deny [session|directory|repo|global] <regex>` — deny matching Bash sub-commands or complete PowerShell scripts; scope defaults to session.
- `/guard-deny-exact [session|directory|repo|global] <command>` — deny one exact shell command; scope defaults to session.
- `/guard-allow-cli [session|directory|repo|global] <rule JSON>` — save a declarative Bash allow rule.
- `/guard-deny-git [session|directory|repo|global] [path]` — deny a resolved Git target; path defaults to the current working directory.
- `/guard-list [all|session|directory|repo|global|system]` — list rules. `global` excludes System rules.
- `/guard-system <show|disable|restore> <id|all>` — inspect System rules or change their global enablement.
- `/guard-clear [session|directory|repo|global] [all|allow|deny|write|git-deny|number] [all|number]` — clear user rules; scope defaults to session.

## Development notes

- The project is ESM (`"type": "module"`).
- Run `npm test` for the test suite. When changing System policy packaging, use `npm pack --dry-run` to check that `extensions/tool-guard/system-policy.json` is included.
- Use `npm version` to create new versions; do not manually edit the version in `package.json` or `package-lock.json`.
- Keep README behavior descriptions in sync with the implementation under `extensions/tool-guard/`.
- Keep the extension entry point in `extensions/tool-guard.ts` pointing at the main implementation under `extensions/tool-guard/main.ts`.
- Prefer responsibility-based modules under `extensions/tool-guard/` instead of growing `extensions/tool-guard.ts` again.
- When changing Bash parsing, preserve per-stage evaluation of simple pipelines and account for redirects on both commands and enclosing pipelines.
