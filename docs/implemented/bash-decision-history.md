# Bash decision history

`/guard export` reads Bash authorization decisions from the current Pi branch. Older sessions without decision records have no history to export. The report never infers execution or success.

The guard appends a versioned record with the outcome of the whole request and the decisions of its source-ordered items. A matched pipeline stage does not mean the whole pipeline was authorized. Saving or updating a rule is a separate action from the final match after reevaluation. System matches include their IDs; user rules include their scope and kind, not their patterns. Delegated calls have locally generated request IDs. YOLO bypass does not analyze items.

## Review with another agent

1. Run `/guard export` to select calls with manual actions. Use `--all` for automatic decisions too, `--id ID` for one call or delegated request, and `--limit N` and `--offset N` to page through the results. If the report reaches its size limit, use the reported `nextOffset` to continue. A record too large for a page keeps at least its ID and outcome and marks omitted details.
2. Inspect and confirm the redacted JSON in Pi. Pi then saves the report as a new file in the working directory. Export adds Bash syntax from the matching top-level transcript entry without copying raw commands, arguments, or paths. Known command and option names are retained; unknown names and values are redacted. Nested and delegated calls are metadata-only. Some syntax is unsupported; the review describes the transcript, not resolved runtime state.
3. Give the export to the reviewer. Ask for narrow proposals based on repeated approvals, with cited call IDs and examples each rule must reject. Exclude denied and bypassed calls as evidence for allows. If redaction hides a necessary condition, ask the reviewer to flag the gap instead of guessing.

Export is unavailable without a UI. There is no agent tool for decision history. Export does not put the report into model context or write to policy.
