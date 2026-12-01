# Shared permission config decoding

[`permission-config.ts`](../../extensions/tool-guard/permission-config.ts) gives JSON configs and session snapshots one decoder for version and section defaults, Bash lists, and the `bashAllowRules` fallback. Both loaders use the same compilers for Bash rules, legacy Bash entries, write-path rules, and Git deny targets. Compilers return separate diagnostic groups so the loaders can keep warnings in their original order.

The storage formats and permission policies are unchanged:

| Behavior | Persistent JSON | Session snapshot |
| --- | --- | --- |
| Legacy Bash allow field | Fold into an empty Bash allow list and omit the old field from the decoded config | Use the same fallback and write the current format on save |
| Malformed directory list | Keep it for diagnostics | Treat it as empty |
| Directory entries | Reject NUL; keep descriptions and resolve relative to the source file | Keep raw paths without descriptions; resolve relative to the workspace during restore |
| Settings | Project trust, global directory denies, and global System overrides stay with the persistent loader | Select the latest matching session entry; System set pauses stay in separate session entries |

Loading does not rewrite files. Legacy Bash denies still block Bash until migrated or removed. See the [architecture overview](architecture-overview.md#persistence-browser-and-export) for the storage and policy flow.
