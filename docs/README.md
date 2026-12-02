# Documentation

- [Implemented](implemented/): guides for shipped features and records of completed work.
  - [Architecture overview](implemented/architecture-overview.md): request flow, System rule sets, policy components, and persistence.
  - [System Bash rules](../README.md#system-bash-rules): set controls, session pauses, and Git workflow limits.
  - [Static Bash brace expansion](implemented/bash-expansion.md): supported argument forms and limits.
  - [Bash redirect permissions](implemented/bash-redirect-permissions.md): separate command and output-path approval.
  - [Bash decision history](implemented/bash-decision-history.md): approval reasons, Git-specific diagnostics, and export.
  - [Generic Bash argument sets](implemented/generic-argument-sets.md): opt-in unordered matching for literal option values.
  - [Shared Bash argument facts](implemented/shared-bash-command-facts.md): one argument snapshot per item for matching and approval.
  - [Shared permission config decoding](implemented/shared-permission-config-decoding.md): common rule decoding and scope-specific behavior.
- [Planned](planned/): proposals and unfinished work. These notes do not describe current behavior.
  - [Manual review of System Bash rules](planned/manalyzer.md)
  - [Bash `for` loop analysis](planned/bash-for-loops.md)
  - [System rule indexing](planned/system-rule-indexing.md)
  - [On-demand tool advisor](planned/tool-advisor.md)
  - [Docked approval prompts](planned/docked-approval-prompts.md)

When a feature ships, update its proposal to reflect what was built before moving it to `implemented/`. Keep any unfinished work in `planned/`.
