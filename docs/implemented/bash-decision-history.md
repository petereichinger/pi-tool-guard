# Bash decision history

`/guard export` reads Bash authorization decisions from the current Pi branch. Older sessions without decision records have no history to export. The report never infers execution or success.

The guard appends a versioned record with the outcome of the whole request and the decisions of its source-ordered items. A matched pipeline stage does not mean the whole pipeline was authorized. Saving or updating a rule is a separate action from the final match after reevaluation. System matches include their IDs; user rules include their scope and kind, not their patterns. Delegated calls have locally generated request IDs. Manual Bash redirect and `cd` actions include a resolved `path` when available and the indexes of the associated commands. A file approval does not change the command decision. Builtin and directory denies include a reason; directory denies also include the denied path. YOLO bypass does not analyze items.

## Command retention and compatibility

Version 2 records persist the exact requested Bash command for all call types, including top-level, nested, and delegated calls. Each analyzed item retains its original command text, before Git normalization when available. Manual action indexes therefore map to the commands they concern. An item that needed Bash approval includes the `approvalReason` shown in the prompt, even if a later evaluation matches a saved rule. The export does not infer reasons for older records. New records have no item or action size caps.

Legacy version 1 records retain their recorded metadata, including any truncated flag. Export can recover their exact full command only from an unambiguous matching top-level Bash transcript entry. Otherwise the record remains metadata-only. Recovery does not restore item or action details omitted from the legacy record.

## Git approval reasons

When a Git command needs approval and has no more specific shell syntax reason, Tool Guard can report:

- **Git target could not be resolved.** This is different from a resolved target that is not trusted.
- **Configured Git helpers require the current trusted worktree for an otherwise matching rule.** An active allow rule matched all other conditions but rejected potential helpers on this target.

These reasons do not change authorization or expose raw environment values or Git config contents.

## Review with another agent

1. Run `/guard export` to select all current-branch records with manual actions, newest first. Use `--all` to add automatic decisions or `--id ID` for an exact tool-call or delegated request ID match. Use `--limit N` and `--offset N` only when you want explicit pagination. There is no default page limit or artifact size cap.
2. After validating the options, export immediately writes a new JSON file in the working directory, with owner-only permissions on supported platforms. It does not preview the report or ask for confirmation. The success notice announces the file path and warns that the report is unredacted. **Commands can contain secrets, private arguments, and paths.**
3. Review the file before sharing it. Ask the reviewer for narrow proposals based on repeated approvals, with cited call IDs and examples each rule must reject. Exclude denied and bypassed calls as evidence for allows. For metadata-only legacy records, ask the reviewer to flag missing evidence instead of guessing.

Export requires a UI. There is no agent tool for decision history. Export adds nothing to the model transcript or context and does not write to policy. Sharing the file with a reviewer is a separate user action.
