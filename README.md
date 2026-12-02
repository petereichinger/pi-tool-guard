# pi-tool-guard

A small [pi](https://pi.dev) extension that adds a tool guard. **pi 0.84.4 or newer is required.**

- Pi's dedicated `read`, `ls`, `find`, and `grep` tools are ungated.
- The starting workspace and scoped folder allows cover resolved `cd` destinations, `write` / `edit`, and supported Bash output redirects. Unapproved destinations require confirmation. Global directory denies override these approvals; Bash commands still have their own rules.
- Agent bash tool calls are parsed with `tree-sitter-bash` and each individual command is labelled harmless or potentially harmful.
- Bash allow/deny rules apply to each parsed sub-command, not to the full bash line as one string.
- Harmless agent Bash commands are allowed automatically unless a deny rule matches. Git repositories and worktrees do not need separate approval. Explicit Git target denies still apply.
- Potentially harmful Bash sub-commands require confirmation, with the dialog showing which parts are harmless, already allowed, or still need approval.
- PowerShell tool calls are not gated by this extension.
- RPC sessions that load Tool Guard send all guarded Bash, write, and edit requests to a parent terminal running Tool Guard. The parent queues them with its own requests and shows its normal approval UI. No delegation extension is required.
- User-entered `!` / `!!` bash commands are not intercepted by this extension.
- `/yolo` temporarily toggles all tool-guard checks off. While enabled, the Working indicator shows a dancing Kirby animation beside `Vibing...`.
- Agent Bash tool calls can be allowed or denied with structured rules at four levels: global config, repo config, directory config, and current session.
- Write confirmations default to saving the exact resolved file path for the session. They can also save a scoped path rule or allow or deny the containing folder globally.
- The terminal has a keyboard-driven Bash rule editor. RPC uses the parent's editor rather than opening a local approval dialog.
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

### YOLO mode

```text
/yolo
```

`/yolo` toggles YOLO mode for the current extension runtime. While it is enabled, Tool Guard skips permission checks and confirmation. It does not change how the agent Bash tool starts. The Working indicator shows a dancing Kirby animation beside `Vibing...` while the mode is active. It alternates between the original mouth animation and a tongue-out animation at the start of each agent turn, including tool follow-up turns, with 180 ms per frame. Enabling YOLO starts with the original animation. Run `/yolo` again to disable it and return to the default Working indicator.

The terminal session owns `/yolo` for connected RPC sessions. The parent applies its current setting when authorizing each queued call. An approval dialog that is already open still needs a response. Tool Guard also publishes its legacy shared state file through `PI_TOOL_GUARD_YOLO_STATE`.

The parent session controls the shared mode. Run `/yolo` there, not in a child. Delegate workers do not change the Working indicator; only the parent shows the YOLO message.

`PI_TOOL_GUARD_YOLO=1` can still enable YOLO at startup when no shared state path is inherited. Tool Guard sets this variable while enabled and removes it when disabled. An unreadable or missing shared state disables YOLO, even if a child inherited this variable. The parent removes its temporary state file on shutdown. The mode is not stored in session data and resets on reload or session replacement.

### Rule browser

The extension registers exactly two commands: `/guard` and `/yolo`.

```text
/guard
/guard export [--all] [--id ID] [--limit N] [--offset N]
```

`/guard` opens the rule browser at **All**. Select **All**, **Session**, **Directory**, **Repo**, **Global**, or **System** through the browser tabs only; scope arguments are not accepted. Global shows only user-authored global rules; All includes System rules.

- **Left/Right** changes scope tabs.
- **Up/Down** selects a row.
- **Enter** opens the selected row's details.
- **Esc** returns from details or closes the browser.
- In details, **Enter** asks for confirmation to remove a user rule or disable/restore a System rule globally.

The **System** tab shows set controls first, then individual rules. Select a set, press **Enter** for details, then **Enter** for **Manage set**. Choose **Pause for this session** or **Resume for this session** without confirmation, or **Disable globally** or **Enable globally** with confirmation. Session pauses survive `/reload` and quitting/resuming the same session; they do not change global config. Resuming a set does not override global disables. Pausing a set removes only its System approvals: user allows still apply, and denies still win.

The browser shows file-path rules and directory allows and denies alongside other rules and can remove them individually. It does not create rules, clear scopes, or bulk-remove rules. Save allow rules from normal approval dialogs, or edit persistent config files to add allows and denies manually.

Rules match each parsed Bash sub-command, not the whole compound line. Operators such as `&&`, `||`, and `|` are only display context in the Bash dialog. Exact invocation rules match the executable and ordered arguments. Literal `2>&1` does not change the match, and supported output paths are checked separately. Session rules are stored in the current pi session log, so they survive `/reload` and quitting/resuming that session, but they do not become project-wide or global defaults.

### Migrate legacy Bash rules

Tool Guard preserves full-command regexes but no longer supports them. At startup it reports only how many such rules it found. The `/guard` warnings list the affected entries without showing their contents. Legacy allows grant no approval. A legacy deny in any loaded scope blocks Bash until it is replaced or removed.

Ask an agent to draft structured replacements on demand, then review the diff before applying it. Tool Guard does not migrate rules or send them to a model.

### Git command rules and target denies

Git commands follow the normal shell rules, with no separate repository or worktree approval. Read-only operations do not prompt when the target resolves and no deny rule matches. The enabled-by-default `git-workflow` System set allows bounded staging and commit forms in the current trusted, resolved worktree. Other mutating operations still need command approval unless another command rule allows them. See [System Bash rules](#system-bash-rules) for limits.

For example, this rule matches the normalized operation in `git -C /projects/app push origin main`:

```json
{ "bash": { "allow": [{ "bashInvocation": { "executable": "git", "argv": ["push", "origin", "main"] } }] } }
```

Target resolution handles repeated `-C`, `--git-dir`, `--work-tree`, and inherited or inline `GIT_DIR` / `GIT_WORK_TREE` assignments. Git and `cd` share path normalization and physical symlink resolution, including native Windows paths and Git Bash/MSYS drive paths such as `/d/source/repo`.

Static `cd <directory> && git …` chains resolve Git commands from the destination, including repeated directory changes and `-L` / `-P` symlink behavior. `cd` follows the [directory policy](#directory-policy); Git still has its own command check. Failed, dynamic, or ambiguous directory changes can leave later commands unresolved. For example, `cd other; git status` can run Git from either directory.

Git target paths in shell commands accept `~/` and simple inherited environment variables such as `$HOME` and `${HOME}`. Saved Git target paths in config files expand environment variables in `$NAME` or `${NAME}` form (for example, `"$HOME/.local/share/chezmoi/.git"`). Every referenced variable must exist in pi's environment. Use `"${HOME}/.local/share/chezmoi"` in shell commands to support paths containing spaces. The variable must exist in pi's environment; the guard does not guess `HOME` from `USERPROFILE` on Windows. Single-quoted and escaped variables remain literal. Unquoted expansions that could split arguments or match wildcards, unknown variables, parameter modifiers, command substitutions, and prior shell context changes remain unresolved. Inline Git assignments are evaluated in order; Git command arguments use the inherited environment. Git target denies match each linked worktree by its own metadata directory and working-tree pair. Bare repositories can use explicit `--git-dir` or `--bare`.

Static `[include]` config paths are resolved recursively, including relative paths and `~/` paths. Included settings receive the same target-safety checks as the containing config. Missing include files are ignored; conditional includes, invalid paths, and nesting beyond ten includes remain unresolved.

Git environment checks use an explicit list of known overrides, not a blanket `GIT_*` match. `GIT_DIR` and `GIT_WORK_TREE` are resolved as target paths. Known unsupported overrides for repository discovery, storage, config, attributes, executables, tracing, and standard streams make the target unresolved; this includes numbered `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` entries and variables set to empty strings. Unrelated names such as `GIT_INSTALL_ROOT` and `GIT_AUTHOR_NAME` do not prevent target resolution. The explicit list must be maintained as Git adds relevant variables.

If a target cannot be resolved, the guard treats the command as potentially harmful; exact Git allows do not match an unresolved target. Examples include unresolved shell expansions, remote SSH Git commands, unsupported Git environment overrides or options, `-c`, unresolved config includes, `core.worktree`, aliases, `init` / `clone`, and ambiguous shell context. Target matching applies to parsed Bash Git commands, not commands hidden inside wrappers such as `env`.

Explicit Git target deny rules block matching resolved targets without an override prompt. Command denies check both the original and normalized Git arguments when available. Add target denies manually to a persistent config file.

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

Tool Guard ignores Git target allows saved by older versions. It removes `git.allowTargets` the next time it saves that config and omits the field from new session rule snapshots. Loading a config does not rewrite it, and old session history is not changed.

### Persistent session, directory, repo, and global rules

Session shell command rules (stored under the compatible `bash` key), write-path allows, and write-directory allows are saved as custom entries in the current pi session file. Directory-scoped rules are saved in `.pi/tool-guard.json` under the current pi working directory. Repo-scoped rules are saved in the Git common dir as `pi-tool-guard.json`, which means they are shared by all worktrees of the same repository. In the main worktree that is usually `.git/pi-tool-guard.json`. Global rules are saved in `~/.pi/agent/extensions/tool-guard.json`, or under the directory pointed to by `PI_CODING_AGENT_DIR` when that environment variable is set. Repository and directory configs are loaded only when pi considers the project trusted. For compatibility, older `simple-permissions` config/session entries are still read.

Save allow rules at the required scope in an approval dialog, or edit the config file for that scope. Use `/guard` to review rules and remove individual user rules.

If you are not inside a Git repository, repo scope is unavailable.

The terminal Bash rule editor can save allow rules for each pending sub-command at an available scope: session, directory, repo, or global.

## Persistent config format

Persistent config files use the same JSON shape. Shell command rules remain under the `bash` key. Exact rules use `bashInvocation` with an `executable` and an `argv` array. The Bash argument editor saves `argumentPattern` objects in the allow list. Both lists accept declarative `bashCommand` rules; `bashAssignment` rules are allow-only. Full-command regexes require [migration](#migrate-legacy-bash-rules). Write-path rules use `write.allowPaths`, an array of objects with `kind` (`exact`, `glob`, or `regex`) and `pattern`. Exact and glob rules match the full resolved file path; regex rules also match the full path. `write.allowDirectories` entries keep their existing scope and now also allow resolved Bash `cd` destinations. They can be plain path strings or objects with a `path` and optional `description`. Global `directory.deny` entries are absolute directory paths.

```json
{
  "version": 1,
  "bash": {
    "allow": [
      { "bashInvocation": { "executable": "npm", "argv": ["test"] }, "description": "Project test command" }
    ],
    "deny": [
      { "bashInvocation": { "executable": "sudo", "argv": ["-i"] }, "description": "Do not start a root login shell" }
    ],
    "system": {
      "enabled": true,
      "disabledSets": [],
      "disabled": ["fd.search"]
    }
  },
  "git": {
    "denyTargets": [
      { "gitDir": "/projects/app/.git", "workTree": "/projects/app" }
    ]
  },
  "directory": {
    "deny": ["/projects/archive"]
  },
  "write": {
    "allowPaths": [
      { "kind": "exact", "pattern": "/tmp/report.md" },
      { "kind": "glob", "pattern": "/tmp/reports/**/*.md" },
      { "kind": "regex", "pattern": "^/tmp/report-[0-9]+\\.md$" }
    ],
    "allowDirectories": [
      { "path": "/tmp/my-agent-output", "description": "Scratch output" }
    ]
  }
}
```

`bash.system` is honored only in the global config. Set `enabled` to `false` to disable all System rules, list set IDs in `disabledSets` (for example, `["git-workflow"]`), or list individual rule IDs in `disabled`. Both sets are enabled by default. Remove an ID to restore that set or rule. Set `enabled` to `true` and empty both lists to restore all global System approvals; session pauses still apply. The browser changes these global overrides only after confirmation. `directory.deny` is also global-only. Other fields in the example can be used in directory, repo, or global configs.

Shell command deny rules win over allow rules. Command allows are checked in session, directory, repo, global, then System order. Matching happens per parsed Bash sub-command.

## RPC approval connection

At terminal startup, Tool Guard creates a private Unix socket or Windows named pipe and publishes `PI_TOOL_GUARD_APPROVAL_ENDPOINT` and `PI_TOOL_GUARD_APPROVAL_TOKEN` in its process environment. Child processes inherit both, including nested RPC workers. Pi loads Tool Guard by normal extension discovery, or you can pass `-e` when launching a worker. A parent-only `-e` does not carry over automatically.

For a manually launched RPC session, either leave Tool Guard unloaded or provide both values from a running Tool Guard terminal. Keep the token private. RPC connects and authenticates at startup. Missing credentials, connection failures, or disconnects block guarded calls with an error. There are no fallback dialogs. The parent checks the request in its queue, and the worker executes only after approval. The worker must share the parent's working directory and project trust, and a mismatch in resolved paths or Bash analysis blocks the request. The worker does not check policy again after approval.

## Directory policy

| Destination | Decision |
| --- | --- |
| Matches global `directory.deny` | Block direct writes and edits, or the entire Bash call if it starts there or has a matching resolved `cd`, `rm` target, Git target, or supported output redirect. |
| Inside the starting workspace or matches a scoped `write.allowDirectories` entry | Allow writes there, eligible `cd` forms, and supported POSIX `rm` forms. The workspace `cd` default uses `cd.inside` from the default System set. |
| Neither | Ask for `cd` or writes, unless a file-only write rule approves the path. Unresolved `cd` prompts cannot save a directory rule. |

Directory rules match canonical paths and their descendants, including through symlinks. Folder decisions saved from a prompt are global. A `cd` approval does not grant permission to run later Bash commands, and changing directories does not move the workspace boundary. Dedicated read/list/search tools are exempt from these checks. Bash is not a filesystem sandbox: Tool Guard cannot see arbitrary file operands or the effects of commands and scripts.

## Write confirmation dialog

When a write/edit outside the current working directory needs confirmation, the dialog offers these actions in order:

- `Allow for session` is first and selected by default. It saves an `exact` rule for the resolved file path in the current session, not for the containing folder.
- `Create allow rule` opens the path-rule editor.
- `Allow once` approves the operation without saving a rule.
- `Deny` blocks the operation.
- `Allow directory globally` or `Deny directory globally` saves a rule for the resolved file's containing directory and its descendants.

In the editor, use **Tab/Shift+Tab** to change the scope strip (`session`, `directory`, `repo`, or `global`). Use **Left/Right** on the **Glob/Regex** row to select the rule kind. Both match the full resolved file path, case-sensitively, with `/` separators. Glob supports `*` within a path segment, `**` across directories, and `?` for one character within a segment. Use `\` to escape a glob character. Saved rules use `write.allowPaths`; `/guard` shows them and can remove them like other user rules.

## Shell risk analysis and confirmation dialog

Agent bash tool calls are parsed with Tree-sitter, so compound lines such as `ls && rm -rf tmp` or `git status | grep foo` are analyzed command-by-command instead of as one opaque string. Because an SSH remote command is only an argument from the local shell parser's perspective, the extension separates a static SSH transport through the destination (for example, `ssh host`) from the remote command and parses the latter separately. For example, `ssh host 'ls && rm -rf tmp'` exposes `ssh host`, `ls`, and `rm -rf tmp` to independent risk and rule checks. This lets an exact allow rule trust one SSH host without trusting other hosts or every remote command. Commands containing local expansions that cannot be reconstructed safely remain conservative and are represented by the potentially harmful outer `ssh` invocation only.

For agent Bash, Tool Guard uses pi's local executor with a controlled startup: no shell prefix, no inherited Bash startup scripts, options, or functions, and `lastpipe` explicitly disabled. It uses pi's platform Bash discovery but requires Bash, not a fallback `sh`. User `!` / `!!` are unchanged. Authorize-only integrations using their own launcher do not get the startup guarantee.

Recognized calls to `source`, `.`, `eval`, and `shopt` are denied before approval. `bash script.sh` and direct script execution still follow the normal command rules. In strict mode, Bash commands require a matching allow rule or approval. A System rule can approve a bounded set of options, require a resolved target, and permit read redirects or an explicit discard to `/dev/null` (or `NUL` on Windows). It cannot grant permission to write to a file.

### Bash `rm`

On POSIX, `rm` and common forms such as `rm -f -- file` or `rm -rf build/` need no command approval when every operand resolves to an entry in an approved containing directory. The starting workspace counts. A file-only write rule does not count. Removing a folder requires approval of its **parent**, not just of the folder itself.

Parent symlinks are resolved before checking the path; a final symlink is checked as the link being removed. A directory deny blocks recognized targets and recursive removals that would include a denied directory. Command denies still apply. Globs, brace expansion, unresolved paths, unsupported options, and Windows keep ordinary Bash approval. Output redirects are checked separately. Like other path checks, this uses the filesystem state at approval time.

### Bash output redirects

Tool Guard checks supported literal `>` and `>>` targets separately from the command on POSIX and Windows. For example, `head -n 20 input > report.txt` needs no prompt if the command matches a rule and `report.txt` resolves inside the working directory. For an unapproved outside path, the write dialog shows the resolved file, redirect, and command. One confirmation covers the same resolved path within the call, including when multiple pipeline stages refer to it. Denying a file blocks the whole call. Literal `2>&1` does not open a file or grant approval to the command or other redirects.

Windows supports relative paths, native drive and share paths, and MSYS drive paths such as `/c/Users/...`. Unmapped roots, dynamic targets, and special files other than recognized discards stay in ordinary Bash approval and cannot create write-path rules. The check does not protect against later filesystem changes. See [Bash redirect permissions](docs/implemented/bash-redirect-permissions.md).

### Bash decision history

When a declarative rule helps authorize a Bash call, the UI shows one notice: “Bash call allowed.”

Run `/guard export` to save a JSON report of all Bash decision records with manual actions from the current Pi branch, newest first. Use `--all` to include automatic decisions or `--id ID` for an exact tool-call or delegated request ID match. `--limit N` and `--offset N` apply pagination only when supplied; there is no default page limit or artifact size cap.

Version 2 history records retain the exact requested Bash command for all call types, including nested and delegated calls. Each analyzed item retains its original command text (before Git normalization when available), so manual action indexes map to commands. Items that needed manual Bash approval include an `approvalReason`, even if the user later saved an allow rule. Older records without a reason stay unchanged. New records have no item or action size caps. Legacy version 1 records keep their recorded metadata, including any truncated flag. Their exact full command can be recovered only from an unambiguous matching top-level Bash transcript entry; otherwise they remain metadata-only. The report distinguishes manual actions from rule matches and authorization from execution.

**Exports are not redacted and can contain secrets. Review the report before sharing it.** The command writes a new JSON file directly in the working directory, with owner-only permissions on supported platforms. It reports the path without previewing the contents or asking for confirmation. Export is unavailable without a UI. It exposes no agent tool, adds nothing to the model transcript or context, and does not modify rules.

Ask your reviewer to cite repeated approvals, suggest narrow rules, and give examples each rule must reject. Denied and YOLO calls are not evidence for an allow rule. See the [Bash decision history guide](docs/implemented/bash-decision-history.md).

### Static Bash brace expansion

Declarative Bash rules can match simple literal lists such as `cat {a,b}.txt` without running Bash. The same rule must match with brace expansion enabled or disabled. Unsupported forms still require normal approval unless another rule matches. See [supported forms and limits](docs/implemented/bash-expansion.md).

### System Bash rules

System rules are shipped as two sets, both enabled by default:

- [`default`](extensions/tool-guard/system/default.system.json): bounded read-only commands and supported shell forms.
- [`git-workflow`](extensions/tool-guard/system/git-workflow.system.json): bounded `git add` and `git commit` forms, **not `git push`**.

The Git workflow set applies only when the command's resolved target exactly matches the current trusted worktree's metadata directory **and** worktree path. Another linked worktree, another repository, a bare repository, or an unresolved target does not qualify. `git add` accepts known path operands and `-A`/`--all`, `-u`/`--update`, `-v`/`--verbose`, and `-n`/`--dry-run`. `git commit` accepts up to eight `-m`/`--message` options, plus `--amend`, `--no-edit`, `-a`/`--all`, and `--dry-run`, without path operands. Unknown options and unresolved redirects do not match. Supported output paths are checked separately. These commands can change the index and history, and **Git hooks may run**. Configured helpers are allowed for these forms only in the exact current trusted, resolved worktree. Command and Git target denies still block them; user allows remain effective when the set is paused or disabled.

The configurable System rule `shell.assign-local` allows ordinary standalone variable assignments whose values are literals or the previous exit status, such as `result=ready` or `result=$?`. It does not run code to evaluate values. It does not match assignments to inherited exported environment variables or Bash control variables, redirects, inline assignments attached to a command, or assignments in unknown shell state. Command substitutions and other code-running value forms still require normal approval unless another rule allows them. Explicit denies still win. Disable this rule through `/guard` → **System** or by adding `shell.assign-local` to the global `bash.system.disabled` list; restore it by removing that ID.

`fd` and `fdfind` use the System rule `fd.search` instead of a built-in approval. It accepts known operands, optional standalone `-a`/`--absolute-path`, `-H`/`--hidden`, `-p`/`--full-path`, and `-d`/`--max-depth` with a separate unsigned integer, plus `-t`/`--type` with a separate value from `f`/`file`, `d`/`dir`/`directory`, `l`/`symlink`, `x`/`executable`, `e`/`empty`, `s`/`socket`, `p`/`pipe`, `b`/`block-device`, or `c`/`char-device`. The rule also accepts `-0`/`--print0`, `-i`/`--ignore-case`, `-s`/`--case-sensitive`, `-F`/`--fixed-strings`, `-g`/`--glob`, and `--max-results` with a separate or `=`-attached unsigned integer. For example, `fd -H -d 3 . ~/docs`, `fd -p -t f . /tmp`, and `fd -0 -g --max-results=10 '*.ts' .` match. An optional `--` terminator is supported. The rule also accepts clusters of known no-value short flags such as `-HI` and up to 16 `-E`/`--exclude` patterns, for example `fd -HI -E .git -E node_modules . docs`. Unknown options, clusters with value-taking options, attached values for depth or type, unresolved redirects, and unsupported shell contexts do not match. These forms require normal approval unless another rule allows them. Supported output paths are checked separately. Explicit denies still win.

`pwd` (with no option or one of `-L` and `-P`), `true`, and `false` use individual System rules that accept no operands. `ls`, `wc`, `cat`, `head`, and `tail` use System rules for common read-only forms, including declared short flag clusters such as `ls -lah` and unsigned counts such as `head -n 20`, `head -n20`, or `tail --lines=20`. `head.legacy-lines` and `tail.legacy-lines` accept standalone leading counts such as `head -25 README.md` and `tail -42 README.md`; these forms take no additional options. `tail` follow mode and signed or suffixed values for `-n` and `-c` still prompt. `--` remains supported. A short cluster cannot include a flag that takes a value.

`ls.list` accepts `--time-style=long-iso` and simple relative path globs with a literal, non-dash prefix, as in `ls -lt --time-style=long-iso bash-history-*.json`. Globs that start with `*`, `?`, or `-`, bracket expressions, `**`, and globs used as option values still require approval.

The default set also defines bounded forms of shell builtins, file comparisons, search and text tools, and system queries. Examples: `cut -d : -f1-3 input`, `sort -nu input | uniq -c`, `find . -maxdepth 2 -type f -print`, `sed -n '1,20p' input`, and `awk '{ print $1 }' input`. A second `uniq` operand is an output file and does not match. Interactive `less` and `more`, arbitrary `awk`/`sed` programs, `find` exec actions, and shell- or file-writing options still require approval. The shipped `rg` rules accept searches such as `rg 'any text'` and `rg -- '-text starting with a dash'`. After a known search pattern, they also accept simple absolute path globs and simple relative path globs with a literal, non-dash prefix, as in `rg needle bash-history-*.json`. Only `*` and `?` are supported, not `**` or bracket expressions. Shell substitutions and globs used as option values do not match. If `RIPGREP_CONFIG_PATH` is set, the shipped `rg` rule requires an explicit leading `--no-config`. The `grep` rule accepts literal file-selection patterns attached with `=`, for example `grep -r --include='*.ts' --exclude='*.min.ts' --exclude-dir=.git needle .`. Each filter option can appear up to 16 times. `--exclude-from` still requires approval.

Path queries such as `realpath -e .`, `readlink -f link`, `basename path/file.txt .txt`, and `dirname path/file.txt` match the default set. Text utilities include `tr '[:lower:]' '[:upper:]'`, `paste -d, left right`, and `nl -ba input`.

`sha256sum input` computes SHA-256 digests. `cksum input` computes default CRC checksums from known file operands or stdin, with no options other than `--`. Neither rule accepts `--check` manifests. `od -An -tx1 -N16 input` shows a hex byte dump with an explicit byte limit. `man -w 1 bash` locates named manual pages without rendering them; the rule does not apply when `MANOPT` is set.

Other read-only examples include `wc --total=only a b`, `head -z -n2 input`, `du --apparent-size -s .`, `df --type=ext4 --total`, `date --reference=README.md`, `diff -U0 a b`, and `rg --json needle .`. NUL-delimited forms are also supported for `tail`, `cut`, `comm`, `sort`, and `uniq`. Some options depend on the installed utility version. The rules check command shape; they do not bound runtime or guarantee the command will succeed.

`jq.filter` allows inline jq filters with stdin or known input files, for example `jq -cr '.records[]' report.json` or `jq -ne '1 < 2'`. It supports common input, output, and exit-status options, including short flag clusters, streaming, and `--indent` with a separate value from 0 to 7. Filter files (`-f`), custom module paths (`-L`), and test mode still require approval, as do variable-binding options such as `--arg`. Supported output paths are checked separately. Simple relative path globs with a literal, non-dash prefix are allowed after the filter, as in `jq -c '.records[]' bash-history-*.json`; other globs still require approval. Inline filters can read environment variables and import modules; this rule does not limit which data jq can read.

`bash --version` is allowed; commands that run a Bash script still need approval. Bash builtins include `help -s cd`, `dirs -v`, and `umask -S`. The rules cover display forms only: `dirs -c`, directory stack index arguments, and `umask` with a mode still need approval.

`cd.inside` matches supported forms whose resolved destination is inside the starting workspace. Directory allows can also approve supported `cd` forms. `command -v` and `command -V` match lookups of literal names, with or without `-p`. A lookup does not approve other commands in the same call.

Read-only Git rules require a resolved repository and a supported command form. Examples include `git diff -- path1 path2` and `git ls-files -c -o`. The default rules also support `git show -s --format=%s HEAD`, `git tag --sort=-version:refname` without tag operands, `git show --stat --oneline HEAD`, `git branch --show-current`, and `git log --decorate`. Additional inspection forms include `git status --ignored`, `git status --porcelain=v2 -z`, `git diff --unified=0`, `git diff --patch -w -- path`, `git log --graph --oneline -4`, `git show --name-status HEAD`, and `git ls-tree -l --full-name HEAD`. The `git.log` rule accepts unsigned commit limits such as `git log -4`, `git log -n 4`, and `git log --max-count=4`.

`git worktree list` supports verbose and porcelain output, including `--porcelain -z`. Other worktree subcommands are not covered. `git check-ignore` supports literal paths or `--stdin`, including options such as `-v`, `--no-index`, and `-z` for NUL-delimited input and output.

`git show` supports object reads such as `git show HEAD:path`, numeric commit limits, and common display options. Attached `--format=` and `--pretty=` values support built-in formats and literal templates without signature placeholders. Configured format aliases, explicit signature verification, external diff, text conversion, and output-file options are not covered.

The `git.blame` rule accepts a file, an optional revision, and repeated literal `-L` ranges. For example, `git blame -L 10,20 -L35,+5 HEAD -- path` selects two ranges. Quote regex and function ranges that contain shell metacharacters. The rule also accepts supported display, revision, and move/copy detection options. It does not allow explicit helper-enabling or output-file options.

Shipped Git rules that restrict configured helpers accept them when the resolved metadata directory and worktree path exactly match the current trusted worktree. This includes pagers, hooks, filters, diff/textconv helpers, and filesystem monitors; these helpers can execute code. Git environment checks and command and target denies still apply. Git target denies still apply even when no System rule matches.

System rules match stages independently. With controlled startup and known shell context, simple pipelines preserve context for later commands. For example, `cat README.md | wc -l; cat README.md | head -45` needs no prompt. Compound stages and unknown shell context remain conservative. The default System set also allows `set -o` to display options and `set -o pipefail` to change pipeline exit status. Other `set` forms can make later context unknown.

`node --test` runs project code, so it has no System allow rule. Use a directory- or repo-scoped allow rule for test commands in a project you trust.

Use `/guard` and select the **System** tab to inspect sets, shipped rules, and their status. Open a rule's details to view its JSON; press **Enter** there to request confirmation to disable or restore it globally. To customize a shipped rule, copy its JSON into `bash.allow` in a user config. System rules themselves remain read-only. Removing user rules does not restore disabled System rules.

When a potentially harmful agent Bash tool call is requested, the approval prompt lists analyzed commands and standalone assignments in source order. Each item takes one line, with its status or [approval reason](docs/implemented/bash-decision-history.md#git-approval-reasons) beside it. The prompt also reports parser errors when present. Long commands and reasons end in `(...)`; the full text is available through inspection.

- In the terminal, **←/→** browse command rows and **i** opens the selected row in a scrollable popup. **Esc** returns to the prompt. **↑/↓** still select an approval action, and **Enter** confirms it.
- Requests from RPC sessions appear in the terminal with the requesting process ID.

The `*` marks the approval target. Browsing or inspecting another command does not move it. Each rule-saving request repeats the command it applies to. Rule saving happens per pending sub-command. The dialog offers:

- `Allow for this session` is first when the highlighted command is representable. It saves its exact executable and ordered arguments without extra dialogs.
- `Save allow rule…` opens the terminal-only rule editor for the highlighted command.
- `Allow once` approves the whole tool call without saving a rule.
- `Deny` blocks the call.

The TUI rule editor opens on the command's arguments by default, with each argument initially set to `Exact`. Use `Tab` and `Shift+Tab` to change the rule scope (`session`, `directory`, `repo`, or `global`). `Custom regex…` matches the entire value of one parsed argument. For example, set the rule for `--run-id=123` to `--run-id=[0-9]+`. The executable, argument count and order, and exact arguments stay fixed. The regex cannot match across arguments or absorb shell syntax. A standalone number also offers `Any number`, and a plain path-shaped argument offers `Path pattern…`, prefilled with `<anypath>`. The editor validates the rule against the current command before saving.

The editor groups adjacent paths (including quoted or escaped paths), numbers, URLs, repeated `--name=value` options, and known option–value pairs such as `gcc -I src -I vendor`. It also groups operands after `--`. Automatic path, number, and URL groups start in their type-specific match mode. Known compiler options such as `gcc -I` keep the flag fixed and match directory values. Other groups and individual arguments start exact. Use **Advanced… → Change argument groups…** to select a range manually or ungroup an existing range.

Each row starts with its matching mode, for example `[Exact] --output` or `[Any path] docs/a.md docs/b.md`. The values align in a second column, and exact modes are dimmed. On the main argument screen, press `Ctrl+Enter` to save and allow at the displayed scope. To allow variation, open the group and choose its type-specific action (selected by default) or `Wildcard (.*)`. `Match paths`, `Match numbers`, and `Match URLs` apply built-in patterns without opening an editor. `Match paths` includes relative and absolute path-shaped values. For a narrower rule, choose `Path pattern…` on a path group. For example, `docs/<anypath>` matches one or more relative paths under `docs/`, including paths with quoted spaces, but not `src/` or `..` traversal. It checks argument text, not where symlinks lead. `Match option values…` lets you edit a regex. These rules match one or more items anywhere in the command, with no count to set. All rules before and after the group must still match in order. The wildcard accepts empty and quoted literal values, but it cannot introduce options or shell expansions. Option names stay fixed, and an option–value pair repeats as a unit. Git pathspecs are not necessarily literal filenames.

Groups are required by default. In a group’s menu, choose **Make group optional** to allow it to be omitted. A repeatable group can then appear zero or more times; an exact list can appear zero or one time as a whole. On a standalone flag row, **Make flag optional** lets that exact flag appear zero or one time in that position. **Make group required** reverses the change. Other arguments still have to match.

To allow an option to accept a non-empty subset of its values in any order, open the value row and choose **Match as unordered list**. Values start as **Exact**, with no tool-specific defaults. Supported formats are comma-separated identifiers (`--json name,status`), literal brace-enclosed identifiers (`--arg '{name,status}'`), and JSON arrays of strings (`--fields='["name","status"]'`). Each format works with a separate value or an `=`-attached value. Empty lists, duplicate members, expressions, and shell expansions do not qualify. Quote or escape braces and JSON values so Bash passes them literally.

The rule fixes the executable, option positions, value forms and formats, and all other arguments. Select list matching separately for each option value. You cannot combine it with regexes, optional flags, or repeating groups in the same rule. JSON members match as decoded strings. Tool Guard does not reorder or rewrite the command.

If exactly one saved rule can match by adding members alone, **Save allow rule…** shows the additions. Choose **Update rule** to approve them in the original scope. Other match conditions and previously approved members stay unchanged. Denies still take precedence. Older tool-specific argument-set rules are preserved in storage and flagged as unsupported; they do not grant approval or migrate automatically.

For supported `gh api graphql` calls, **Save allow rule…** shows the pinned host, repository, query, and typed PR number separately. The PR number defaults to **Exact**; select **Any number** to allow a different positive GraphQL `Int` for the same query and repository. For example:

```bash
gh api graphql --hostname github.com -f 'query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){title}}}' -f owner=octocat -f repo=Hello-World -F number=13310
```

The rule accepts formatting changes to the single-line query, but not changes to fields, aliases, order, or nesting. Only this read-query shape with explicit `github.com`, literal inputs, and these three variables is supported. File and stdin payloads, extra options, mutations, directives, and fragments use normal approval. Deny rules still take precedence.

Standalone quoted variable references such as `"$tmp"` and `"${tmp}"`, and `~` or `~/` followed by a literal path, get an argument row. These rows match the shell spelling, not the expanded value. Literal value regexes do not match these expansions. Bash analysis resolves `~` and `~/` against a known absolute `HOME`, so read-only commands such as `fd -H -d 3 . ~/docs` do not need approval. Named users and directory-stack forms such as `~user`, `~+`, and `~-` are not resolved.

`<anypath>` matches a plain relative path, including subdirectories, but not absolute paths, `.` or `..` components, shell syntax, or an argument starting with `-`, `+`, or `@`. Edit it to `docs/<anypath>.md` to require the `docs/` prefix and `.md` suffix. Use a variable rule only when any matching value is acceptable for that command. A path rule matches text, not filesystem permissions or symlink destinations.

If the highlighted command cannot be saved as an exact invocation, **Allow once** is first. Unsupported redirects and command substitutions cannot be saved as exact rules. **Advanced…** offers **Allow all pending for this session (exact commands)** only when all pending items can be saved. Rules saved for RPC requests use the parent session or the selected persistent scope.

## Important caveats

- The policy's CWD is the directory where pi is running. If you start pi in `~/Projects`, then every project under `~/Projects` is considered inside CWD. Start pi inside a specific repo if you want narrower access.
- Pi does not currently have a separate built-in delete-file tool. Agent deletes through the `bash` tool use the shell confirmation path rather than path-specific delete analysis. Deletes through PowerShell are not gated. Manually entered `!` / `!!` shell escapes are treated as direct user intent and are not gated by this extension.
- Pi's dedicated `read`, `ls`, `grep`, and `find` tools are ungated. `ls`, `grep`, `rg`, `fd`, or `find` run through Bash follow Bash rules.
- Other custom extensions/tools may mutate files internally and bypass this policy. Only run trusted extensions.
- Shell risk analysis is conservative, not a sandbox or proof of safety. Unknown Bash commands are considered potentially harmful, while allow rules can bypass analysis.
- An exact allow for `ssh oakl.ing` covers that SSH transport, not another host or the remote shell command. Statically reconstructed remote commands are checked separately and can still require approval.
- Directory/repo/global persistent rules are normal JSON files. Review them before sharing a project, especially directory rules under `.pi/` and repo rules under the shared Git metadata directory. Session rules live in the pi session file.
- Deny rules are hard blocks and override matching allow rules at any scope unless YOLO mode is active.
- YOLO mode bypasses every Tool Guard check, including deny rules and outside-CWD write checks. It is intentionally unsafe and indicated by the YOLO message in the Working indicator while the agent is active.
