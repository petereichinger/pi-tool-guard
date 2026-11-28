# pi-tool-guard

A small [pi](https://pi.dev) extension that adds a tool guard. **pi 0.84.4 or newer is required.**

- Files inside the current working directory can be read, written, edited, and created without prompting.
- `write` / `edit` outside the current working directory require confirmation unless they are under a scoped write-directory allow rule.
- Agent bash tool calls are parsed with `tree-sitter-bash` and each individual command is labelled harmless or potentially harmful.
- Bash allow/deny rules apply to each parsed sub-command, not to the full bash line as one string.
- Harmless agent Bash commands are allowed automatically unless a deny rule matches. Git repositories and worktrees do not need separate approval. Explicit Git target denies still apply.
- Potentially harmful Bash sub-commands require confirmation, with the dialog showing which parts are harmless, already allowed, or still need approval.
- Agent `powershell` tool calls are also guarded. Until a PowerShell parser is bundled, each complete non-empty PowerShell script is conservatively treated as potentially harmful and requires approval unless a command rule allows it.
- Direct commands submitted by `pi-delegate-workers` use the same Bash and PowerShell rules. The guard checks them before they are queued, so background processes never open a permission dialog.
- User-entered `!` / `!!` bash commands are not intercepted by this extension.
- `/chill` toggles Chill mode, which reduces Bash prompts without bypassing command or Git target deny rules, or write/edit path checks.
- `/yolo` temporarily toggles all tool-guard checks off. While enabled, the Working indicator shows a dancing Kirby animation beside `Vibing...`.
- Agent Bash and PowerShell tool calls can be allowed or denied with regex rules at four levels: global config, repo config, directory config, and current session.
- Write confirmations can allow the current operation once or add a scoped write-directory rule for the target file's folder or a custom path.
- Interactive mode has a keyboard-driven shell rule editor. RPC mode keeps pi's standard dialogs so RPC clients can answer permission requests.
- Concurrent permission requests are handled one at a time and recheck current rules when their turn begins, so a rule saved for one agent can automatically satisfy another agent's queued request.
- In terminals that support OSC 7501, such as [Herdr Desktop](https://herdr.dev), pi reports active guard dialogs and the custom shell rule editor as waiting for permission. Requires pi 1.6.1 or newer. No Herdr extension is required.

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

This extension uses `tree-sitter` and `tree-sitter-bash` to parse Bash, and GraphQL.js to parse supported GitHub GraphQL queries. In plain Node.js, normal package resolution is usually enough. In pi's compiled runtime, bare package resolution for extension dependencies can fail even when the packages are installed. The extension therefore falls back to direct `node_modules` entry paths for those parser packages.

## Commands

### Chill mode

```text
/chill
```

Run `/chill` to enable Chill mode. The Working indicator shows a dancing Kirby beside `Chilling...`, without adding a footer line. YOLO takes precedence and shows `Vibing...` if both modes are enabled. Run `/chill` again to return to strict mode, the default. In Chill mode, unfamiliar Bash commands can run without approval if the guard can analyze their syntax and no risk rule matches. It still asks about recognized risks (for example, `rm`, file-writing redirects, and mutating Git commands), unresolved Bash, and non-empty PowerShell scripts unless an allow rule applies. Command denies, Git target denies, and outside-CWD write/edit checks still apply. An unfamiliar command or project script can still write outside the workspace or perform other destructive work. This mode is **not** a sandbox.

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

### Git command rules and target denies

Git commands follow the normal shell rules, with no separate repository or worktree approval. Read-only operations do not prompt when the target resolves and no deny rule matches. Mutating operations still need command approval unless a command rule allows them.

For example, this rule matches the normalized operation in `git -C /projects/app push origin main`:

```text
/guard-allow ^git\s+push\b
```

Target resolution handles repeated `-C`, `--git-dir`, `--work-tree`, and inherited or inline `GIT_DIR` / `GIT_WORK_TREE` assignments. Git and `cd` share path normalization and physical symlink resolution, including native Windows paths and Git Bash/MSYS drive paths such as `/d/source/repo`.

Static `cd <directory> && git …` chains resolve Git commands from the destination, including repeated directory changes and `-L` / `-P` symlink behavior. The `cd` command still has its own permission check. External commands such as `gh stack view` or `npm test` do not clear the shell context for later Git commands; they still require their own operation approval. Shell-state changes such as assignments, `export`, `source`, `eval`, and directory-stack commands remain unresolved. Failed, dynamic, or ambiguous directory changes remain unresolved; for example, `cd other; git status` can run Git from either directory.

Git target paths in shell commands accept `~/` and simple inherited environment variables such as `$HOME` and `${HOME}`. Saved Git target paths in config files expand environment variables in `$NAME` or `${NAME}` form (for example, `"$HOME/.local/share/chezmoi/.git"`). Every referenced variable must exist in pi's environment. Use `"${HOME}/.local/share/chezmoi"` in shell commands to support paths containing spaces. The variable must exist in pi's environment; the guard does not guess `HOME` from `USERPROFILE` on Windows. Single-quoted and escaped variables remain literal. Unquoted expansions that could split arguments or match wildcards, unknown variables, parameter modifiers, command substitutions, and prior shell context changes remain unresolved. Inline Git assignments are evaluated in order; Git command arguments use the inherited environment. Git target denies match each linked worktree by its own metadata directory and working-tree pair. Bare repositories can use explicit `--git-dir` or `--bare`.

Static `[include]` config paths are resolved recursively, including relative paths and `~/` paths. Included settings receive the same target-safety checks as the containing config. Missing include files are ignored; conditional includes, invalid paths, and nesting beyond ten includes remain unresolved.

Git environment checks use an explicit list of known overrides, not a blanket `GIT_*` match. `GIT_DIR` and `GIT_WORK_TREE` are resolved as target paths. Known unsupported overrides for repository discovery, storage, config, attributes, executables, tracing, and standard streams make the target unresolved; this includes numbered `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` entries and variables set to empty strings. Unrelated names such as `GIT_INSTALL_ROOT` and `GIT_AUTHOR_NAME` do not prevent target resolution. The explicit list must be maintained as Git adds relevant variables.

If a target cannot be resolved, the guard treats the command as potentially harmful and checks the original text. Examples include unresolved shell expansions, remote SSH Git commands, unsupported Git environment overrides or options, `-c`, unresolved config includes, `core.worktree`, aliases, `init` / `clone`, and ambiguous shell context. Target matching applies to parsed Bash Git commands, not PowerShell scripts or commands hidden inside wrappers such as `env`.

Explicit Git target deny rules block matching resolved targets without an override prompt. Command denies check both the original and normalized text. Use `/guard-deny-git` to deny the current repository for this session, or specify scope and repository path:

```text
/guard-deny-git
/guard-deny-git global /projects/app
/guard-clear session git-deny all
```

Target denies use the exact path-pair format under `git.denyTargets`:

```json
{
  "git": {
    "denyTargets": [
      { "gitDir": "/projects/app/.git", "workTree": "/projects/app" }
    ]
  }
}
```

Paths must be absolute. Omit `workTree` for a bare repository. Repo-scoped rules still belong to pi's current repository, not the repository passed to `-C`.

Previously saved Git target allow rules are inactive and remain in config and session files. They are marked inactive in `/guard-list`. Remove them with `/guard-clear session git all` or `/guard-clear directory git 1`.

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
/guard-list [all|session|directory|repo|global|system]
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

In strict mode, Bash commands require a matching allow rule or approval. The shipped System rules replace the hardcoded read-only list. A rule can approve a bounded set of options, require a resolved target, and permit read redirects or an explicit discard to `/dev/null`. Write redirects still require approval unless another rule explicitly allows the command. Chill mode still distinguishes unfamiliar commands from recognized risks.

### System Bash rules

`fd` and `fdfind` use the System rule `fd.search` instead of a built-in approval. It accepts known operands, optional standalone `-H`/`--hidden` and `-d`/`--max-depth` with a separate unsigned integer, and an optional `--` terminator. Both `fd -H -d 3 . ~/docs` and `fd -d 3 . ~/docs` match. Unknown options, short flag clusters, attached values, write or unresolved redirects, and unsupported shell contexts do not match. These forms require normal approval, even in Chill mode, unless another rule allows them. Explicit denies still win.

`pwd` (with no option or one of `-L` and `-P`), `true`, and `false` use individual System rules that accept no operands. `ls`, `wc`, `cat`, `head`, and `tail` use System rules for common read-only forms, including declared short flag clusters such as `ls -lah` and unsigned counts such as `head -n 20`, `head -n20`, or `tail --lines=20`. `tail` follow mode, signed or suffixed counts, and legacy forms such as `head -20` still prompt. A short cluster cannot include a flag that takes a value.

The policy file also defines bounded forms of shell builtins, file comparisons, search and text tools, and system queries. Examples: `cut -d : -f1-3 input`, `sort -nu input | uniq -c`, `find . -maxdepth 2 -type f -print`, `sed -n '1,20p' input`, and `awk '{ print $1 }' input`. A second `uniq` operand is an output file and does not match. Interactive `less` and `more`, arbitrary `awk`/`sed` programs, `find` exec actions, and shell- or file-writing options still require approval. If `RIPGREP_CONFIG_PATH` is set, the shipped `rg` rule requires an explicit leading `--no-config`.

`cd` matches only when its destination resolves inside the current working directory. `command -v` and `command -V` match lookups, not execution. Read-only Git rules require a resolved repository, a supported subcommand and option layout, and no detected external helper configuration. Git target denies still apply even when no System rule matches.

System rules match each stage of a simple pipeline independently, for example `head -n20 README.md | wc -l`. A write redirect on any stage or on the pipeline still needs approval. Explicit denies still block the whole call. Pipelines containing compound stages, or commands whose shell context is unknown, remain conservative.

- `/guard-list system` lists the read-only rules shipped in `extensions/tool-guard/system-policy.json` and shows their status. `/guard-list global` lists only user-authored global rules; `/guard-list all` includes both.
- `/guard-system show fd.search` displays the rule JSON. Copy it into `bash.allow` or pass it on one line to `/guard-allow-cli [session|directory|repo|global] <rule JSON>`.
- `/guard-system disable fd.search` or `/guard-system disable all` writes a user override under global `bash.system`. Use `restore fd.search` to remove an individual disable, or `restore all` to re-enable the scope and clear individual disables. `/guard-clear` only clears user-authored rules.

When a potentially harmful agent Bash or PowerShell tool call is requested, interactive and RPC modes begin with the same approval prompt. PowerShell scripts are currently evaluated as one conservative, potentially harmful command; no PowerShell syntax is assumed harmless. The prompt shows each analyzed command part, including any parser error. Each rule-saving request repeats the current sub-command so it remains visible as one dialog replaces the next. Rule saving happens per dangerous parsed sub-command: if some dangerous parts are already allowed by rules, only the remaining dangerous parts are prompted for. For each prompted sub-command, the dialog offers:

- `Allow for this session` is first. It saves an exact rule for the highlighted command without extra dialogs.
- `Save allow rule…` opens the rule editor for the highlighted command.
- `Allow once` approves the whole tool call without saving a rule.
- `Deny` blocks the call.

The TUI rule editor opens on the command's arguments by default, with each argument initially set to `Exact`. Use `Tab` and `Shift+Tab` to change the rule scope (`session`, `directory`, `repo`, or `global`). `Custom regex…` matches the entire value of one parsed argument. For example, set the rule for `--run-id=123` to `--run-id=[0-9]+`. The executable, argument count and order, and exact arguments stay fixed. The regex cannot match across arguments or absorb shell syntax. A standalone number also offers `Any number`, and a plain path-shaped argument offers `Path pattern…`, prefilled with `<anypath>`. The editor validates the rule against the current command before saving.

The editor groups adjacent paths (including quoted or escaped paths), numbers, URLs, repeated `--name=value` options, and known option–value pairs such as `gcc -I src -I vendor`. It also groups operands after `--`. Automatic path, number, and URL groups start in their type-specific match mode. Known compiler options such as `gcc -I` keep the flag fixed and match directory values. Other groups and individual arguments start exact. Use **Advanced… → Change argument groups…** to select a range manually or ungroup an existing range.

Each row starts with its matching mode, for example `[Exact] --output` or `[Any path] docs/a.md docs/b.md`. The values align in a second column, and exact modes are dimmed. On the main argument screen, press `Ctrl+Enter` to save and allow at the displayed scope. To allow variation, open the group and choose its type-specific action (selected by default) or `Wildcard (.*)`. `Match paths`, `Match numbers`, and `Match URLs` apply built-in patterns without opening an editor. `Match paths` includes relative and absolute path-shaped values. For a narrower rule, choose `Path pattern…` on a path group. For example, `docs/<anypath>` matches one or more relative paths under `docs/`, including paths with quoted spaces, but not `src/` or `..` traversal. It checks argument text, not where symlinks lead. `Match option values…` lets you edit a regex. These rules match one or more items anywhere in the command, with no count to set. All rules before and after the group must still match in order. The wildcard accepts empty and quoted literal values, but it cannot introduce options or shell expansions. Option names stay fixed, and an option–value pair repeats as a unit. Git pathspecs are not necessarily literal filenames.

Groups are required by default. In a group’s menu, choose **Make group optional** to allow it to be omitted. A repeatable group can then appear zero or more times; an exact list can appear zero or one time as a whole. On a standalone flag row, **Make flag optional** lets that exact flag appear zero or one time in that position. **Make group required** reverses the change. Other arguments still have to match.

Recognized unordered argument sets start as **Approved set**. For example, `gh pr view 13310 --json isDraft,headRefOid,state --jq '{isDraft,headRefOid,state}'` saves separate sets for `--json` and `--jq`. Each option accepts a non-empty subset in any order. Complex jq filters, aliases, duplicate fields, and unrecognized syntax do not use set matching. Recognition is specific to the command and option, not inferred from punctuation. The initial contracts cover `gh pr view` and `gh pr list` with separate option values.

If a command only needs new set members and exactly one existing rule can be updated, **Save allow rule…** lists the additions per option and selects **Update rule** at the existing scope. Change the scope to **Move and update rule** instead. This moves the entire rule, including previously approved values. Both actions preserve rule metadata and start with the original match conditions. You can edit another condition when it maps to one argument or group in the current command. For example, change an exact pull request number to **Any number**. Edited conditions apply to all approved values. Deny rules still take precedence.

For `gh pr view`, **Save allow rule…** can offer **Review existing rule…** if exactly one structured rule matches apart from a changed numeric PR number and, optionally, new set members. The operation and option layout must stay fixed. The editor highlights the saved and requested numbers. It does not replace or widen the number unless you choose to do so, and it blocks updating until the draft matches the request.

For supported `gh api graphql` calls, **Save allow rule…** shows the pinned host, repository, query, and typed PR number separately. The PR number defaults to **Exact**; select **Any number** to allow a different positive GraphQL `Int` for the same query and repository. For example:

```bash
gh api graphql --hostname github.com -f 'query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){title}}}' -f owner=octocat -f repo=Hello-World -F number=13310
```

The rule accepts formatting changes to the single-line query, but not changes to fields, aliases, order, or nesting. Only this read-query shape with explicit `github.com`, literal inputs, and these three variables is supported. File and stdin payloads, extra options, mutations, directives, and fragments use normal approval. Deny rules still take precedence.

Standalone quoted variable references such as `"$tmp"` and `"${tmp}"`, and `~` or `~/` followed by a literal path, get an argument row. These rows match the shell spelling, not the expanded value. Literal value regexes do not match these expansions. Bash analysis resolves `~` and `~/` against a known absolute `HOME`, so read-only commands such as `fd -H -d 3 . ~/docs` do not need approval. Named users and directory-stack forms such as `~user`, `~+`, and `~-` are not resolved.

`<anypath>` matches a plain relative path, including subdirectories, but not absolute paths, `.` or `..` components, shell syntax, or an argument starting with `-`, `+`, or `@`. Edit it to `docs/<anypath>.md` to require the `docs/` prefix and `.md` suffix. Use a variable rule only when any matching value is acceptable for that command. A path rule matches text, not filesystem permissions or symlink destinations.

For PowerShell and unsupported Bash syntax, such as redirections or command substitutions, the editor offers exact and full-command regex rules. Use `Advanced…` → `Full-command regex…` to edit a regex for the entire command. `Advanced…` also offers `Allow all pending for this session (exact commands)` for compound calls with multiple pending commands. RPC uses the built-in selectors and regex editor without grouping or scope shortcuts.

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
