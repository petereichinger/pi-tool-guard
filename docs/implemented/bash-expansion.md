# Static Bash brace expansion

Tool Guard recognizes unquoted literal comma lists in Bash arguments, such as `cat {a,b}.txt` and `wc -l {src,test}/{a,b}.ts`. It keeps the order and duplicates Bash would produce, and supports adjacent lists and plain literal prefixes and suffixes. The analyzer does not run Bash or look up the resulting paths.

A declarative rule must match both the expanded arguments and the original literal arguments because Bash can disable brace expansion. Expanded words cannot start with `-`. At most 64 words can be generated per subcommand. Rules still check argument counts and redirects; explicit denies still apply to the original command.

Ranges, nested braces, empty alternatives, quotes or escapes within a brace-containing word, and combinations with glob or variable expansion in the same word are not modeled. Brace expansion does not resolve executable names, redirects, assignments, bracket tests, or arguments to Git, SSH, and `cd`. Unsupported forms do not gain a declarative approval. Regex and argument-editor rules still see the original command.

For a trusted example, `printf '%q\n' {a,b}/file` shows `a/file` and `b/file`: Bash expands the arguments before calling `printf`. Do not use this as a dry run for arbitrary input. Bash can still run substitutions and apply redirects before `printf` starts.
