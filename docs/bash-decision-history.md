# Bash decision history

`bash_decision_history` reads authorization metadata from the current Pi branch. Filter by tool-call or delegated request `id`, `manualOnly`, `limit`, and `offset`. Older sessions without decision records have no history to query. The tool never infers execution or success.

The guard appends a versioned record with the outcome of the whole request and the decisions of its source-ordered items. A matched pipeline stage does not mean the whole pipeline was authorized. Saving or updating a rule is a separate action from the final match after reevaluation. System matches include their IDs; user rules include their scope and kind, not their patterns. Delegated calls have locally generated request IDs. YOLO bypass does not analyze items.

## Review with another agent

1. Ask for an export, such as `export: true, manualOnly: true`. Use `limit` or `id` to select a smaller set if needed.
2. Inspect and confirm the redacted JSON in Pi. Export adds Bash syntax from the matching top-level transcript entry without copying raw commands, arguments, or paths. Known command and option names are retained; unknown names and values are redacted. Nested and delegated calls are metadata-only. Some syntax is unsupported; the review describes the transcript, not resolved runtime state.
3. Give the export to the reviewer. Ask for narrow proposals based on repeated approvals, with cited call IDs and examples each rule must reject. Exclude denied and bypassed calls as evidence for allows. If redaction hides a necessary condition, ask the reviewer to flag the gap instead of guessing.

Export is unavailable without a UI. Nothing is sent to a separate agent or written to policy automatically.
