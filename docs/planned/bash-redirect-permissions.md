# Bash redirect permissions

**Status:** TODO.

## Goal

Use the existing write-path policy for Bash file redirects. For example, `head -n 20 input > report.txt` should run without a prompt when the command matches an allow rule and the resolved output path is already allowed. If only the output path needs approval, show the file-permission dialog for `report.txt`, with the redirect and its command as context.

## Outline

- Analyze ordinary `>` and `>>` redirects as separate write requests. Associate each redirect with its command or enclosing pipeline. Keep recognized discard redirects unchanged.
- Resolve the target from the command's effective working directory. Apply the same canonical path checks, working-directory boundary, folder rules, and exact/glob/regex rules as for `write` and `edit`. Recheck after queueing. An unresolved destination, special file, or unsupported redirect stays on the conservative path and must not become a saved path rule.
- Check explicit command and Git-target denies before prompting. The shell allow and file allow are independent: allowing the command once is not permission to write, and allowing the file is not permission to run an otherwise unapproved command. A file denial blocks the entire call.
- Reuse the same flow for ordinary and delegated Bash calls. Keep PowerShell out of scope.

## Acceptance

Test an allowed command with an allowed path, either side needing approval, multiple targets, pipeline-level redirects, symlinks, a newly created file, and deny precedence. Show each pending file target once. Do not claim protection against filesystem changes after the check; Tool Guard is not a sandbox.
