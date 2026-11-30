# Bash `for` loop analysis

**Status:** Planned. This does not change the current parser or approval policy.

## Goal

Analyze the commands in simple Bash `for` loops instead of requiring approval for the whole loop as unsupported shell syntax. A loop gets automatic approval only when all of its possible operations qualify under the existing policy.

## First release

Support `for name in literal ...; do ...; done` with a finite list of literal words, including quoted words with spaces. For example:

```bash
for file in README.md AGENTS.md; do
  wc -l -- "$file"
done
```

Use the tree-sitter loop node and the existing static word parser. Bind the loop variable for each known value. Resolve only direct, quoted references to that variable in supported argument and redirect positions. Pass derived facts to the existing matcher without rewriting or executing shell text. Reject loop variables with special shell behavior or attributes that cannot be ruled out.

Analyze each body command and pipeline stage for each iteration. Keep explicit Bash and Git target denies ahead of allows. Check literal output redirects against the write-path policy independently. A command that needs approval in any iteration makes the call require approval. Keep source spans for the original loop and body commands, and show the resolved value that caused a deny or approval request. Never save a rule for the unresolved loop template as a consequence of approving one iteration.

Set a total analysis limit for iterations and body commands. If the limit is exceeded, do not approve a partial result. Keep arithmetic loops, implicit `in "$@"`, substitutions, dynamic word lists, nested loops, and unsupported compound redirects on the existing review path. Start with bodies that do not change CWD, shell options, environment, or the loop variable. Do not reuse context after the loop unless its effects are known.

## Acceptance

- Analyze loops over literal paths, including spaces and leading hyphens, using the same argument and redirect policies as standalone commands.
- Preserve per-stage decisions for pipelines and deny precedence when only one iteration matches a deny.
- Check writes inside and outside CWD, including symlinked parents. Unsupported redirects still require review.
- Cover empty lists, malformed syntax, exported or special loop variables, state-changing bodies, dynamic values, and analysis limits. Show the original loop in diagnostics and history.
