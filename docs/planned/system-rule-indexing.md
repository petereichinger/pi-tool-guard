# System rule indexing

**Status:** TODO.

## Goal

Avoid scanning every System rule for each Bash subcommand, without changing which rule matches or what the user sees.

## Outline

- Measure the current cost on short commands and long compound calls. Separate policy loading and validation, parsing, and rule matching so the benchmark identifies the real bottleneck.
- Build an index when the effective System policy loads. Group command rules by executable, including aliases, and keep assignment rules in a separate group. Preserve the relative order of eligible rules. Start with System only; leave user rule evaluation and deny checks unchanged.
- Keep the index bound to the policy snapshot. Rebuild when the bundled policy or global System overrides change. Preserve the current restrictive behavior if loading or validation fails.
- Use the same matcher after lookup. The index only narrows candidates; it does not approve anything or change scope precedence.

## Acceptance

Compare indexed and linear decisions against the same corpus, including overlapping rules, executable aliases, assignments, missing facts, disabled rules, and explicit denies. Verify both the outcome and the reported rule ID, then report the benchmark result.
