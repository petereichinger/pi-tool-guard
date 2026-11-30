# Explain why Bash commands need approval

Show a short reason in the Bash approval dialog for each command that needs a decision. Identify the command or pipeline stage when a request contains more than one.

Examples:

- **No active allow rule matched.** Use this fallback when there is no more specific reason.
- **Git helpers are configured, and the target is not the current trusted worktree.** Show this only when the helper check prevented an otherwise matching rule from allowing the command.
- **Tool Guard could not resolve the Git target.** Distinguish this from a resolved but untrusted target.
- **Tool Guard could not resolve the shell syntax.** Point to the affected part of the command when known.
- **The output path resolves outside the current directory.** Keep redirect approval separate from command approval.

Use facts from the policy evaluation, not guesses based on the command text. If multiple rules fail for different reasons, do not imply that changing one setting will necessarily remove the prompt. Do not show raw environment values or config contents.

This feature explains existing decisions. It does not change rule matching, trust, deny precedence, approval actions, or history export.
