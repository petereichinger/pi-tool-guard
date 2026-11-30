# Explain Git-specific Bash approval reasons

The Bash prompt already shows a reason for each pending command, and `/guard export` records it. Output paths outside the working directory have a separate approval dialog. See [Bash decision history](../implemented/bash-decision-history.md) and [Bash redirect permissions](../implemented/bash-redirect-permissions.md).

Remaining Git diagnostics:

- **Git helpers are configured, and the target is not the current trusted worktree.** Show this only when the helper check prevented an otherwise matching rule from allowing the command.
- **Tool Guard could not resolve the Git target.** Distinguish this from a resolved but untrusted target.

Use policy facts, not guesses based on command text. If multiple rules fail for different reasons, do not imply that changing one setting will remove the prompt. Do not show raw environment values or config contents. These diagnostics must not change authorization decisions.
