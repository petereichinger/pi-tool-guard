# pi-tool-guard

A small [pi](https://pi.dev) extension that adds a tool guard. **pi 0.84.4 or newer is required.**

- Files inside the current working directory can be read, written, edited, and created without prompting.
- `write` / `edit` outside the current working directory require confirmation unless they are under a scoped write-directory allow rule.
- Agent bash tool calls are parsed with `tree-sitter-bash` and each individual command is labelled harmless or potentially harmful.
- Bash allow/deny rules apply to each parsed sub-command, not to the full bash line as one string.
- Harmless agent Bash commands are allowed automatically unless a deny rule matches. Git targets outside pi's current repository require approval; explicit Git target denies override all target approvals.
- Potentially harmful Bash sub-commands require confirmation, with the dialog showing which parts are harmless, already allowed, or still need approval.
- Agent `powershell` tool calls are also guarded. Until a PowerShell parser is bundled, each complete non-empty PowerShell script is conservatively treated as potentially harmful and requires approval unless a command rule allows it.
- Direct commands submitted by `pi-delegate-workers` use the same Bash and PowerShell rules. The guard checks them before they are queued, so background processes never open a permission dialog.
- User-entered `!` / `!!` bash commands are not intercepted by this extension.
- `/chill` toggles Chill mode, which reduces Bash prompts without bypassing deny rules, Git target checks, or write/edit path checks.
- `/yolo` temporarily toggles all tool-guard checks off. While enabled, the Working indicator shows a dancing Kirby animation beside `Vibing...`.
- Agent Bash and PowerShell tool calls can be allowed or denied with regex rules at four levels: global config, repo config, directory config, and current session.
- Write confirmations can allow the current operation once or add a scoped write-directory rule for the target file's folder or a custom path.
- Interactive and RPC modes use the same standard dialog flow (`select` / `input` / `editor`), so permission requests behave consistently and RPC clients can proxy or answer them.
- Concurrent permission requests are handled one at a time and recheck current rules when their turn begins, so a rule saved for one agent can automatically satisfy another agent's queued request.
- In terminals that support OSC 7501, such as [Herdr Desktop](https://herdr.dev), pi reports active guard dialogs as waiting for input. All approval screens use pi's built-in dialogs. Status reporting requires pi 1.1.0 or newer. No Herdr extension is required.

> This is a convenience guard, not a security sandbox. Pi extensions run with your full user permissions. For hard isolation, use OS permissions, containers, VMs, or sandboxing.

## Install

After this repo is pushed to GitHub:

```bash
pi install git:github.com/petereichinger/pi-tool-guard
```

Or try it once without installing:

```bash
pi -e git:github.com/petereichinger/pi-tool-guard
```

## Local development

```bash
pi -e /path/to/pi-tool-guard
```

This extension depends on `tree-sitter` and `tree-sitter-bash`. In plain Node.js, normal package resolution is usually enough. In pi's compiled runtime, bare package resolution for extension dependencies can fail even when the packages are installed. The extension therefore falls back to direct `node_modules` entry paths for those parser packages.

## Commands

### Chill mode

```text
/chill
```

Run `/chill` to enable Chill mode. The Working indicator shows a dancing Kirby beside `Chilling...`, without adding a footer line. YOLO takes precedence and shows `Vibing...` if both modes are enabled. Run `/chill` again to return to strict mode, the default. In Chill mode, unfamiliar Bash commands can run without approval if the guard can analyze their syntax and no risk rule matches. It still asks about recognized risks (for example, `rm`, file-writing redirects, and mutating Git commands), unresolved Bash, and non-empty PowerShell scripts unless an allow rule applies. Deny rules, Git target checks, and outside-CWD write/edit checks still apply. An unfamiliar command or project script can still write outside the workspace or perform other destructive work. This mode is **not** a sandbox.

The mode is local to this extension runtime and resets to `strict` when a session starts or the extension reloads. Direct delegated shell calls authorized by this runtime use its mode; separate worker runtimes do not inherit it. `/yolo` still bypasses all checks while active, regardless of the selected mode.

### YOLO mode

```text
/yolo
```

`/yolo` toggles YOLO mode for the current extension runtime. While it is enabled, Tool Guard allows all shell calls and file mutations without checking allow or deny rules and without asking for confirmation. The Working indicator shows a dancing Kirby animation beside `Vibing...` while the mode is active. It alternates between the original mouth animation and a tongue-out animation at the start of each agent turn, including tool follow-up turns, with 180 ms per frame. Enabling YOLO starts with the original animation. Run `/yolo` again to disable it and return to the Chill indicator if Chill is still enabled, or the default Working indicator otherwise.

Tool Guard creates a temporary shared state file at session startup, even when YOLO is disabled. Child pi processes inherit its path through `PI_TOOL_GUARD_YOLO_STATE` and read the current state before each tool call. Already-running `pi-delegate-workers` workers and their nested workers therefore follow parent `/yolo` changes in both directions. Queued permission requests also recheck YOLO before approval. An approval dialog that is already open still needs a response.

The parent session controls the shared mode. Run `/yolo` there, not in a child. Delegate workers do not change the Working indicator; only the parent shows the YOLO message.

`PI_TOOL_GUARD_YOLO=1` can still enable YOLO at startup when no shared state path is inherited. Tool Guard sets this variable while enabled and removes it when disabled. An unreadable or missing shared state disables YOLO, even if a child inherited this variable. The parent removes its temporary state file on shutdown. The mode is not stored in session data and resets on reload or session replacement.

### Allow and deny rules

Rules default to session scope. Rules are matched against each parsed Bash sub-command, not the whole compound line. For PowerShell, rules match the complete script passed to the tool. Operators such as `&&`, `||`, and `|` are only display context in the Bash dialog; exact and regex rules match the underlying Bash sub-command text itself. Session rules are stored in the current pi session log, so they survive `/reload` and quitting/resuming that session, but they do not become project-wide or global defaults. Pass `directory`, `repo`, or `global` as the first argument to persist a rule outside the session.

```text
/guard-allow [session|directory|repo|global] <regex>
/guard-allow-exact [session|directory|repo|global] <command>
/guard-deny [session|directory|repo|global] <regex>
/guard-deny-exact [session|directory|repo|global] <command>
```

If the scope is omitted, it defaults to `session`.

Examples:

```text
/guard-allow ^ssh\b
/guard-allow ^git\s+(status|diff|log)\b
/guard-allow-exact ssh myhost uptime
/guard-deny ^sudo\b
/guard-allow directory ^npm\s+test$
/guard-allow repo ^git\s+push\b
/guard-deny global ^sudo\b
```

### Git target approval

Git commands use two independent checks:

1. Approve the canonical Git metadata directory and working-tree pair.
2. Check the remaining Git command against the normal command rules, then prompt if needed.

The target prompt shows the original command, Git directory, and working tree. `Allow once` approves that exact target for all sub-commands in this tool call, without saving approval for later calls. Different targets still require separate approval. Unknown targets require approval for each sub-command. `Save Git target allow…` saves an exact target pair in session, directory, repo, or global scope. Approving a target does not approve `push`, `commit`, or any other operation. The repository containing pi's working directory is allowed by default without saving a rule. This applies only to its exact metadata directory and working-tree pair, not to other repositories or linked worktrees. Git operations still have their separate command checks. Other targets need approval even for harmless operations. All targets in a compound call are checked before operation approval.

For example, after approving the target of `git -C /projects/app push origin main`, this rule matches the remaining operation:

```text
/guard-allow ^git\s+push\b
```

Target resolution handles repeated `-C`, `--git-dir`, `--work-tree`, and inherited or inline `GIT_DIR` / `GIT_WORK_TREE` assignments. Git and `cd` share path normalization and physical symlink resolution, including native Windows paths and Git Bash/MSYS drive paths such as `/d/source/repo`.

Static `cd <directory> && git …` chains resolve Git commands from the destination, including repeated directory changes and `-L` / `-P` symlink behavior. The `cd` command still has its own permission check. External commands such as `gh stack view` or `npm test` do not clear the shell context for later Git commands; they still require their own operation approval. Shell-state changes such as assignments, `export`, `source`, `eval`, and directory-stack commands remain unresolved. Failed, dynamic, or ambiguous directory changes remain unresolved; for example, `cd other; git status` can run Git from either directory.

Git target paths in shell commands accept simple inherited environment variables such as `$HOME` and `${HOME}`. Saved Git target paths in config files expand environment variables in `$NAME` or `${NAME}` form (for example, `"$HOME/.local/share/chezmoi/.git"`). Every referenced variable must exist in pi's environment. Use `"${HOME}/.local/share/chezmoi"` in shell commands to support paths containing spaces. The variable must exist in pi's environment; the guard does not guess `HOME` from `USERPROFILE` on Windows. Single-quoted and escaped variables remain literal. Unquoted expansions that could split arguments or match wildcards, unknown variables, parameter modifiers, command substitutions, and prior shell context changes remain unresolved. Inline Git assignments are evaluated in order; Git command arguments use the inherited environment. Linked worktrees are approved separately by their own metadata directory and working-tree pair. Bare repositories can use explicit `--git-dir` or `--bare`.

Static `[include]` config paths are resolved recursively, including relative paths and `~/` paths. Included settings receive the same target-safety checks as the containing config. Missing include files are ignored; conditional includes, invalid paths, and nesting beyond ten includes remain unresolved.

Git environment checks use an explicit list of known overrides, not a blanket `GIT_*` match. `GIT_DIR` and `GIT_WORK_TREE` are resolved as target paths. Known unsupported overrides for repository discovery, storage, config, attributes, executables, tracing, and standard streams make the target unresolved; this includes numbered `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` entries and variables set to empty strings. Unrelated names such as `GIT_INSTALL_ROOT` and `GIT_AUTHOR_NAME` do not prevent target resolution. The explicit list must be maintained as Git adds relevant variables.

Unknown targets require one-time confirmation and cannot be saved or normalized. Examples include unresolved shell expansions, remote SSH Git commands, unsupported Git environment variables or global options, `-c`, unresolved config includes, `core.worktree`, aliases, `init` / `clone`, and shell context changes that cannot be resolved safely. The ordinary command check then uses the original command. Git target approval applies to parsed Bash Git commands, not PowerShell scripts or commands hidden inside wrappers such as `env`.

Explicit Git target deny rules override the current-repository default and saved target approvals. They block the command without offering an override prompt. Use `/guard-deny-git` to deny the current repository for this session, or specify scope and repository path:

```text
/guard-deny-git
/guard-deny-git global /projects/app
/guard-clear session git-deny all
```

`/guard-list` shows the default target and saved allow/deny targets. Clearing a saved allow does not disable the current-repository default; add a deny instead. Target denies use the same exact path-pair format under `git.denyTargets`.

Command deny rules check both the original and normalized command and override target and operation approvals. Existing allow rules for the original `git -C …` text must be changed to match the normalized operation when its target can be resolved.

`/guard-list` includes saved Git targets. Remove them with:

```text
/guard-clear session git all
/guard-clear directory git 1
```

Persistent targets are stored separately from write permissions:

```json
{
  "git": {
    "allowTargets": [
      { "gitDir": "/projects/app/.git", "workTree": "/projects/app" }
    ]
  }
}
```

Paths must be absolute. Omit `workTree` for a bare repository. Repo-scoped rules still belong to pi's current repository, not the repository passed to `-C`.

### Persistent session, directory, repo, and global rules

Session shell command rules (stored under the compatible `bash` key) and session write-directory allows are saved as custom entries in the current pi session file. Directory-scoped rules are saved in `.pi/tool-guard.json` under the current pi working directory. Repo-scoped rules are saved in the Git common dir as `pi-tool-guard.json`, which means they are shared by all worktrees of the same repository. In the main worktree that is usually `.git/pi-tool-guard.json`. Global rules are saved in `~/.pi/agent/extensions/tool-guard.json`, or under the directory pointed to by `PI_CODING_AGENT_DIR` when that environment variable is set. Repository and directory configs are loaded only when pi considers the project trusted. For compatibility, older `simple-permissions` config/session entries are still read.

Use the optional scope argument to persist rules:

```text
/guard-allow directory <regex>
/guard-allow-exact directory <command>
/guard-allow repo <regex>
/guard-allow-exact repo <command>
/guard-deny global <regex>
/guard-deny-exact global <command>
```

If you are not inside a Git repository, repo scope is unavailable.

The shell confirmation dialog can also save allow rules for each dangerous Bash sub-command or complete PowerShell script at any available scope: session, directory, repo, or global.

### Listing and clearing rules

```text
/guard-list [all|session|directory|repo|global]
/guard-clear [session|directory|repo|global] [all|allow|deny|write|git|git-deny|number] [all|number]
```

For backwards compatibility, `/guard-clear 2` removes session allow rule #2. Write-directory allows are cleared with `/guard-clear session write all`, `/guard-clear session write 1`, `/guard-clear directory write all`, or `/guard-clear global write 1`. Persistent shell command rules are cleared with commands such as `/guard-clear directory allow 2`, `/guard-clear repo allow all`, or `/guard-clear global deny all`.

## Persistent config format

Persistent config files use the same JSON shape. Shell command rules remain under the `bash` key. Full-command rules can be plain regex strings or objects with a `source` regex and optional `description`; exact-command rules store anchored escaped regexes. The Bash argument editor saves structured `argumentPattern` objects in the allow list. Existing regex rules, including argument rules saved by older versions as regex, continue to work. Write-directory rules can be plain path strings or objects with a `path` and optional `description`.

```json
{
  "version": 1,
  "bash": {
    "allow": [
      { "source": "^npm\\s+test$", "description": "Project test command" }
    ],
    "deny": [
      { "source": "^sudo\\b", "description": "Never allow sudo here" }
    ]
  },
  "write": {
    "allowDirectories": [
      { "path": "/tmp/my-agent-output", "description": "Scratch output" }
    ]
  }
}
```

Shell command deny rules win over allow rules. For allows, more-specific scopes are checked before broader scopes: session, directory, repo, then global. Matching happens per parsed Bash sub-command or complete PowerShell script. Write-directory allows apply to writes at or under the configured path.

## Write confirmation dialog

When a write/edit outside the current working directory is requested, the dialog uses a two-stage flow:

- Stage 1: `Allow once`, `Deny`, or `Add rule`
- `Add rule` switches into rule-saving mode
- In that mode you choose scope (`session`, `directory`, `repo`, or `global`) and folder-vs-custom path, then save
- `Folder of this file` allows the target file's containing folder
- `Custom path` prompts for a path and only saves it if it contains the requested target

## Shell risk analysis and confirmation dialog

Agent bash tool calls are parsed with Tree-sitter, so compound lines such as `ls && rm -rf tmp` or `git status | grep foo` are analyzed command-by-command instead of as one opaque string. Because an SSH remote command is only an argument from the local shell parser's perspective, the extension separates a static SSH transport through the destination (for example, `ssh host`) from the remote command and parses the latter separately. For example, `ssh host 'ls && rm -rf tmp'` exposes `ssh host`, `ls`, and `rm -rf tmp` to independent risk and rule checks. This lets an exact allow rule trust one SSH host without trusting other hosts or every remote command. Commands containing local expansions that cannot be reconstructed safely remain conservative and are represented by the potentially harmful outer `ssh` invocation only.

Known read-only Bash commands such as `ls`, `cat`, `grep`, `rg`, safe `fd`, safe `find`, safe `sed`, and read-only `git` subcommands are treated as harmless unless they write through shell redirection. A `cd` to the current working directory or one of its subdirectories is also harmless; native Linux paths, Windows drive paths, and Windows Git Bash/MSYS drive paths such as `/d/source/repo` are supported. Destinations outside that tree or containing unresolved shell expansion still require confirmation. Redirecting output to `/dev/null` (for example, `>/dev/null`, `2>/dev/null`, or `&>/dev/null`) remains harmless. `fd`/`fdfind` calls that use exec actions (`-x`/`--exec` or `-X`/`--exec-batch`) are treated as potentially harmful. Unknown commands and known mutating patterns are treated as potentially harmful.

When a potentially harmful agent Bash or PowerShell tool call is requested, interactive and RPC modes use the same sequential `select` dialogs and a prefilled `editor` for regex rules. PowerShell scripts are currently evaluated as one conservative, potentially harmful command; no PowerShell syntax is assumed harmless. The prompt shows each analyzed command part, including any parser error. Each rule-saving request repeats the current sub-command so it remains visible as one dialog replaces the next. Rule saving happens per dangerous parsed sub-command: if some dangerous parts are already allowed by rules, only the remaining dangerous parts are prompted for. For each prompted sub-command, the dialog offers:

- `Allow for this session` is first. It saves an exact rule for the highlighted command without extra dialogs.
- `Save allow rule…` opens the rule editor for the highlighted command.
- `Allow once` approves the whole tool call without saving a rule.
- `Deny` blocks the call.

The rule editor shows every argument of a supported simple Bash command, including fixed flags and literal quoted arguments. Each starts as `Exact`. `Custom regex…` matches the entire value of one parsed argument. For example, set the rule for `--run-id=123` to `--run-id=[0-9]+`. The executable, argument count and order, and exact arguments stay fixed. The regex cannot match across arguments or absorb shell syntax. A standalone number also offers `Any number`, and a plain path-shaped argument offers `Path pattern…`, prefilled with `<anypath>`.

`<anypath>` matches a plain relative path, including subdirectories, but not absolute paths, `.` or `..` components, shell syntax, or an argument starting with `-`, `+`, or `@`. Edit it to `docs/<anypath>.md` to require the `docs/` prefix and `.md` suffix. Use a variable rule only when any matching value is acceptable for that command. A path rule matches text, not filesystem permissions or symlink destinations.

For PowerShell and Bash commands that cannot be safely parsed into literal arguments, the editor still offers exact and full-command regex rules. Use `Advanced: Full-command regex…` if the command shape must vary. The editor starts with an exact-match regex. Choose a scope (`session`, `directory`, `repo`, or `global`) and select `Save & allow` to save the draft. A compound call with multiple pending commands also offers `Allow all pending for this session (exact commands)` in the editor. Shell rules do not save Git target approval.

## Important caveats

- The policy's CWD is the directory where pi is running. If you start pi in `~/Projects`, then every project under `~/Projects` is considered inside CWD. Start pi inside a specific repo if you want narrower access.
- Pi does not currently have a separate built-in delete-file tool. Agent deletes usually happen through the `bash` or `powershell` tool, so they are covered by the shell confirmation path rather than path-specific delete analysis. Manually entered `!` / `!!` shell escapes are treated as direct user intent and are not gated by this extension.
- `read`, `ls`, `grep`, `rg`, safe `fd`, and safe `find` are allowed anywhere by this extension. If you want read/list restrictions too, extend the policy to gate those tools.
- Other custom extensions/tools may mutate files internally and bypass this policy. Only run trusted extensions.
- Shell risk analysis is conservative, not a sandbox or proof of safety. Unknown Bash commands and all non-empty PowerShell scripts are considered potentially harmful, while allow rules can bypass analysis.
- Regex allow rules are powerful. For example, `/guard-allow-exact ssh oakl.ing` allows that SSH transport for the current pi session, while another host is still prompted. Statically reconstructable remote sub-commands are evaluated against their own rules, so the host rule alone does not allow a remote `rm` or other potentially mutating command. A broader `/guard-allow ^ssh\b` rule trusts every parsed SSH transport.
- Directory/repo/global persistent rules are normal JSON files. Review them before sharing a project, especially directory rules under `.pi/` and repo rules under the shared Git metadata directory. Session rules live in the pi session file.
- Deny rules are hard blocks and override matching allow rules at any scope unless YOLO mode is active.
- YOLO mode bypasses every Tool Guard check, including deny rules and outside-CWD write checks. It is intentionally unsafe and indicated by the YOLO message in the Working indicator while the agent is active.
