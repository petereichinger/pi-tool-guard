# Manual review of System Bash rules

**Status:** Several review batches complete; more commands remain to review.

Start with executables already covered by the default System set. Use the installed `man` page to check exact option spellings, values, and operand counts. Add only forms the matcher can represent without granting file writes or external execution. Test allowed forms and nearby forms that must still prompt. Do not change redirect handling or deny precedence.

The first pass added manual-verified forms for `ls`, `wc`, `head`, `tail`, `fd` (and `fdfind`), `date`, `stat`, `file`, `du`, `df`, `cut`, `cmp`, `comm`, `sort`, `uniq`, `diff`, `grep` (and its aliases), and `rg`. See [System Bash rules](../../README.md#system-bash-rules) for examples.

The Bash builtin batch added display rules for `help` with static topics, `dirs` without index arguments, and `umask` without a mode. `dirs -c` and mode-setting `umask` remain outside the rules. Existing `type` lookup flags match the Bash manual; no change was needed. `history` and `history N` are display-only, but remain off by default: pi runs Bash non-interactively, and if history is populated it may contain sensitive command arguments. No broader `printf`, `type`, or `pwd` forms were added.

## Open work

- Review the remaining System executables, including shell builtins. Use the Bash manual for builtins rather than the similarly named external utilities. The `command` review is complete: keep `-v` and `-V` for lookup, and do not approve `-p` on its own because it executes the named command.
- Review `ps` selection syntax across implementations before adding formats or selectors. In procps, Unix `-u` requires a user list; BSD-style `u` selects an output format.
- Continue the Git review per subcommand without changing target or helper checks. `status`, `diff`, `log`, `show`, and `ls-tree` now have additional documented forms. `show` now accepts the exact literal `--format=%s`, and `tag` accepts `--sort=-version:refname` without tag operands. `status` now accepts exact `--porcelain=v2`, and `diff` accepts exact `--unified=0`. Other attached forms still need separate review.
- For `find`, `sed`, `awk`, and `jq`, keep the expression or script grammar bounded; do not model structured arguments as unrestricted operands.
- Review additional executable candidates separately. Path and text rules now cover `realpath`, `readlink`, `basename`, `dirname`, `tr`, `paste`, and `nl`. Rules now also cover `sha256sum` and option-free `cksum` computation, `od` byte dumps, and `man -w` named page lookup without `MANOPT`. GNU `grep` file selection now accepts attached `--include`, `--exclude`, and `--exclude-dir` patterns without allowing `--exclude-from`. `tree` and `xxd` remain candidates; the local environment had neither command nor its command manual.
- Check platform differences before adding short aliases with different meanings. Keep options that write files, run helpers, or follow indefinitely outside this review.
