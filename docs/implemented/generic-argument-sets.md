# Generic Bash argument sets

In the terminal, open **Save allow rule…**, select a literal option value, and choose **Match as unordered list**. No tool or option starts with unordered matching enabled. RPC can use existing list rules but cannot create or update them in an approval dialog.

| Format | Separate value | Attached value |
| --- | --- | --- |
| Comma-separated identifiers | `--json name,status` | `--json=name,status` |
| Brace-enclosed identifiers | `--arg '{name,status}'` | `--arg='{name,status}'` |
| JSON array of strings | `--fields '["name","status"]'` | `--fields='["name","status"]'` |

A rule records the exact executable, the position and name of each selected option, its value form and format, and the approved members. All other arguments remain fixed literals. Each selected value accepts a non-empty subset in any order. Members do not carry over between options or between occurrences of the same option. JSON members compare as decoded strings; for example, `"name"` and `"\u006eame"` are the same member, but the number `1` does not match the string `"1"`.

Tool Guard recognizes option-shaped words before `--`; it does not infer a tool's option grammar or whether reordering is appropriate. Empty lists, duplicate members, expressions, and shell expansions do not qualify. Quote or escape braces and JSON values to keep them literal. List rules cannot include optional flags, groups, or other variable argument matches. Tool Guard does not reorder or rewrite the command.

If exactly one saved list rule matches the requested layout and only needs more members, **Save allow rule…** shows those additions. **Update rule** saves the additions in the existing scope without changing the other match conditions or removing members. The command still goes through normal deny and path checks.

Old tool-specific set rules stay in storage and appear in the `/guard` warnings. They do not grant approval and are not migrated automatically.
