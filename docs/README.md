# Documentation

- [Implemented](implemented/): guides for shipped features and records of completed work.
  - [Architecture overview](implemented/architecture-overview.md): request flow, System rule sets, policy components, and persistence.
  - [System Bash rules](../README.md#system-bash-rules): set controls, session pauses, and Git workflow limits.
  - [Static Bash brace expansion](implemented/bash-expansion.md): supported argument forms and limits.
  - [Bash redirect permissions](implemented/bash-redirect-permissions.md): separate command and output-path approval.
  - [Bash decision history](implemented/bash-decision-history.md): approval reasons and export.
- [Planned](planned/): proposals and unfinished work. These notes do not describe current behavior.
  - [Git-specific Bash approval reasons](planned/bash-approval-reasons.md): explain unresolved targets and helper restrictions.

When a feature ships, update its proposal to reflect what was built before moving it to `implemented/`. Keep any unfinished work in `planned/`.
