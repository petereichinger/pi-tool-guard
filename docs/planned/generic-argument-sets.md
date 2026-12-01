# Generic Bash argument sets

Replace tool-specific argument-set recognition with an explicit **Match as unordered list** choice in **Save allow rule…**. Do not infer unordered semantics from punctuation or provide built-in tool defaults.

- Offer the choice for a literal value of a fixed option. Support comma-separated identifiers (`--json a,b`), brace-enclosed identifiers (`--arg '{asdf,jkl}'`), and JSON arrays of strings (`--fields '["name","status"]'`). Each format supports both separate and `=`-attached values. Reject empty lists, duplicate members, expansions, and expressions. Unquoted braces do not qualify if Bash can expand them.
- Store the set with its exact executable, argument layout, option name and position, separate or attached form, value format, and approved members. Keep the rest of the layout fixed in the first version. Options that use the same format remain independent.
- Use the same binding in the terminal and RPC editors, the matcher, and the update flow. Allow reordered non-empty subsets in every format. Compare decoded strings for JSON arrays, without coercion. Do not reorder or rewrite the command. When exactly one existing rule can accept new members without other changes, show the additions and require explicit approval before updating it.
- Remove tool-specific set recognition and set-update heuristics. Do not migrate old set rules: preserve them on disk, flag them as unsupported, and do not let them grant approval. Leave other rule types unchanged.

Test both option forms, quoted braces versus brace expansion, independent options using the same format, rejection of changed layouts or invalid values, and old rules that no longer grant approval.
