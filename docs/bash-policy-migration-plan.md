# Plan: replace built-in Bash approvals with configured rules

**Status:** `fd`, `pwd`, `true`, `false`, `ls`, `wc`, `cat`, `head`, and `tail` use the read-only System scope. Remaining command families are proposed. Pre-pilot baseline: `814b6a5`. The live fixture confirmed that both `fd` forms match `fd.search` and that disabling it brings back the prompt. Tests cover replacing the rule in all four scopes and deny precedence.

## Outcome

A maintainer should be able to answer “Why did this `fd` command run?” by reading the matching rule. A user should be able to disable that rule, copy it to another scope, narrow it, or write an equivalent rule for another executable. None of those operations should require a TypeScript change.

Ship the read-only System scope as data. Use the same rule format, compiler, evaluator, and diagnostics for shipped rules and user rules. Do **not** move a list of command names into JSON and leave the approval decisions in `if (name === …)` branches. Do **not** replace the list with full-command regexes.

This migration covers Bash command approvals. It does not change the Pi tools intercepted, PowerShell script handling, file write permissions, project trust, or the explicit YOLO bypass. Tool Guard remains a convenience gate, not a sandbox.

## 1. Record the current behavior before replacing it

| Today | Migration responsibility |
|---|---|
| `constants.ts` lists read-only command names, Git subcommands, and some `fd`/`find` options. `bash-analysis.ts` combines those lists with parsing and per-command exceptions. | Inventory every entry. For each, record the supported read-only forms, forms that must prompt, and any intentionally dropped approvals. |
| `bash-context.ts`, `shell-word.ts`, `shell-path.ts`, and `git-analysis.ts` resolve shell values, working directories, and Git targets. The analyzer also separates SSH transport from remote commands. | Keep these as fact providers. Resolving a target is not permission to use it. Do not apply local `HOME`, CWD, or repository facts to an unknown remote context. |
| `bash-evaluation.ts` checks deny/allow rules. `bash-confirm.ts` also has an early return for harmless commands and a separate Git-target deny check. | Make one decision path authoritative. No fast path may return an approval that the effective policy would reject. |
| `config-store.ts`, `session-rules.ts`, and `rule-utils.ts` load and persist four scopes. The UI creates exact, regex, argument, and GraphQL rules. | Extend the existing storage and decision model. Do not rewrite existing files or change what a saved rule means. |
| Chill mode distinguishes unfamiliar commands from recognized risks. A failed read-only check is not necessarily an unfamiliar command. | Record strict and Chill outcomes separately. Removing an allow branch must not turn a recognized risk into a Chill approval. |

Build the baseline from tests of actual decisions, not from the name `READ_ONLY_COMMANDS`. For example, membership alone does not establish that every invocation of `sort` or `rg` is read-only. The migration report must distinguish an intended compatibility change from a regression.

## 2. Separate facts from decisions

Produce immutable facts for each parsed subcommand during one analysis pass. Include original text; normalized text where available; executable spelling and resolved name; ordered arguments with raw spelling and known value; inline assignments; redirects with kind and destination; parser completeness; and relevant context such as resolved Git target or `cd` destination. Preserve the association between redirects and the command or compound construct they affect. Keep unrepresented shell constructs visible as pending items.

Facts can be **known**, **absent**, or **unknown**. Unknown is not absent: “no write redirects” cannot succeed when redirect analysis failed. Distinguish an exact quoted literal from shell syntax, including `~/…`. Preserve spelling for old rules that match spelling. Do not resolve data by executing a command, sourcing a file, or reading a mutable query/script as proof of its future contents.

Keep command-specific interpretation only where it supplies facts, such as resolving Git metadata. Do not expose verdicts disguised as facts (`fdIsSafe`, `isReadOnlyGit`, `allowSed`). If a condition cannot be expressed without calling a privileged per-command approval function, the migration of that command is not complete.

## 3. Extend the rule language only where the inventory requires it

Add a tagged, strictly validated Bash matcher alongside the existing formats. Use typed conditions with implicit AND; use separate rules for alternatives unless a concrete case requires a bounded alternative list. A condition that needs unavailable facts does not match. Reject unknown condition names, bad bounds, ambiguous option definitions, and conflicting matchers; report the scope and rule ID or index. Never interpret config as executable code.

Reuse the current positional matcher for fixed sequences, exact flags, optional groups, repeated option/value pairs, and sets. Add a **declared CLI option layout** for command families that accept options in several positions. The layout specifies exact flag names, aliases, arity, value types, whether a value can be attached, whether short flags can cluster, repeat limits, and the effect of `--`. The engine must account for the entire argument vector. A literal operand must not consume an unknown option. A value-taking option must consume its value before interpreting another flag or terminator. If a utility or platform has ambiguous syntax, support a smaller unambiguous subset.

Add conditions for redirects, resolved target facts, and operand counts as needed. Retain the current distinction between a file write and a recognized discard to `/dev/null`. Require an explicit decision for unresolved redirects, descriptor duplication, and redirects around compounds. Avoid a general expression language in the first version.

### First vertical slice: `fd` and `fdfind`

The pilot ships the rule below in `extensions/tool-guard/system-policy.json`. It deliberately covers a small subset of the `fd` CLI:

```json
{
  "id": "fd.search",
  "description": "Search by pattern, optionally including hidden entries or limiting depth",
  "bashCommand": {
    "executable": ["fd", "fdfind"],
    "redirects": "read-or-discard",
    "arguments": {
      "options": [
        { "names": ["-H", "--hidden"], "takes": "none" },
        { "names": ["-d", "--max-depth"], "takes": "unsigned-integer" }
      ],
      "operands": { "type": "known-value", "min": 0 },
      "terminator": "--",
      "unknownOptions": "no-match"
    }
  }
}
```

Here `-H` may be absent. `3` is the value of `-d`; `.` is a search pattern, not part of a path group. The rule need not guess the role of `.` from punctuation. In strict mode, with no other matching rule:

| Request | Expected decision |
|---|---|
| `fd -H -d 3 . ~/.config/pi/agent/extensions` and the same request without `-H` | Allow by `fd.search` when the home path resolves. |
| Same command with a write redirect | Prompt; the redirect condition fails. |
| An execution option, unexpected option, or missing depth value | Prompt. Not a deny: another intentional user approval can still apply. |
| Unresolved executable or argument | No match from this rule. |
| Matching rule plus an explicit deny, including in a compound line | Block the tool call. |
| Rule disabled, no other approval | Prompt. This proves there is no hidden `fd` allow path. |

Exercise aliases, `--`, attached values, and short clusters only according to the documented layout. Verify the chosen layout against the supported CLI versions before enabling additional forms. The same rule copied to a trusted directory or a session must yield the same match there. Demonstrate reuse by changing the executable in a fixture rule without modifying TypeScript.

## 4. Make System policy inspectable and globally disableable

Ship a versioned JSON resource with stable rule IDs. Load it as a separate read-only System scope. Keep user rules and System disable overrides in the ordinary global config. Do not copy all defaults into each user's config on startup: that makes upgrades and local edits indistinguishable. Verify the resource can be found from a checkout, an installed package, and the Pi runtime without relying on the process CWD.

- Report the first matching allow in this order: session, trusted directory, trusted repo, global, System. Explicit command and Git-target denies retain precedence regardless of scope.
- `/guard-list system` shows System rule IDs and enabled state. `/guard-list global` only shows the user-owned Global scope. `/guard-system show <id>` prints the rule JSON. The editor need not expose every condition in v1; it must never silently drop conditions it cannot edit.
- Support disabling one default by ID and disabling the entire default set. Editing a default means disabling it and saving a local replacement; removing that replacement must not silently re-enable the default. Provide an explicit restore operation. Directory/repo/session files must not modify global enablement.
- Keep existing `/guard-clear` numbering consistent with the writable entries it deletes. Label shipped entries by ID, not by a number that could delete a local rule. Define and document `clear global all` as clearing user-authored rules, not as restoring or erasing shipped defaults. Default enablement changes require an explicit operation.
- Validate packaged data in CI and on load. A missing or malformed shipped policy must not fall back to unconditional approvals. If global overrides cannot be read, do not silently re-enable possibly disabled defaults. Report errors visibly; keep the restrictive path available. Invalidate the effective-policy cache when config, trust, or packaged policy changes.
- Preserve legacy string/object regexes, descriptions, structured rules, session entries, legacy filenames, and unknown metadata on unrelated entries. New structured policy rules are Bash-only. Loading a policy must not persist bundled entries into sessions or project files.

## 5. Migrate by command family

| Batch | Work and acceptance gate |
|---|---|
| `fd` pilot | Deliver end-to-end loading, matching, explanation, disabling, and tests for the table above. Remove the `fd` approval branch once this passes. |
| Simple utilities | Migrated `pwd`, `true`, `false`, `ls`, `wc`, `cat`, `head`, and `tail`. The file reader batch supports declared boolean clusters and attached unsigned counts where configured. Simple pipeline stages match independently; enclosing redirects are still checked. Follow mode, signed/suffixed counts, legacy counts, and unsupported shell contexts still prompt. Review options and positional output operands for each remaining utility. Do not give commands like `sort`, `uniq`, or `diff` an unrestricted argument wildcard because they were on the old list. |
| Search and text processing | Inventory `rg`, `find`, `sed`, and `awk` separately. An expression language is not a flat flag list. Permit only verified read-only subsets; leave unknown expressions and external program files to normal approval unless a suitable parser exists. Document any additional prompts. |
| `cd` and `command` | Express `cd` approval using a resolved destination inside CWD, not string prefix matching. Preserve symlink and unknown-context behavior. Express the supported `command -v`/`-V` lookup forms without approving arbitrary dispatch. |
| Git | Match the normalized invocation only when the target resolves. Preserve raw and normalized deny checks, target denies, linked-worktree behavior, and redirection facts from the original command. Separate query forms from mutating forms of the same subcommand. Do not restore a repository-approval prompt. |
| Chill classification | Move command-name-based recognized-risk policy into data as a **prompt classification**, not a deny and not an allow. A matching explicit allow may still approve it. Keep opaque shell structure conservative. In Chill, a known command outside its eligible read-only forms must not become “unfamiliar” just because no allow matched. Test disabled defaults separately. |

Each batch delivers rules, decision fixtures, a short list of intentional differences, and deletion of the superseded approval logic. Keep CLI parsers, argument-editor suggestions, and safety decisions distinct. A UI suggestion is not an allow rule.

## 6. Integrate and verify

1. Add a decision-corpus test that runs old and new behavior against the same facts/config during migration. Review **every new automatic approval**; default to prompting until its safety conditions are demonstrated. Record stricter differences with a reason. Do not ship two live approval engines after cutover.
2. Route ordinary calls, delegated shell authorization, and queued requests through the same evaluator. Recheck active config and Git targets when a request has waited. Check every command in a compound line for denies before allowing the line. Preserve one-time approval, exact session approval, non-UI blocking, and explicit YOLO behavior.
3. Cover all four scopes; trusted vs untrusted projects; first run with no config; malformed config; disable/replace/restore across reload and package updates; empty default set; and `/guard-list` versus `/guard-clear` indices. Verify legacy regexes still work for PowerShell but new Bash rules do not apply there.
4. Test known versus unknown values, quotes, `~`, command context changes, input/output/discard redirects, compounds, SSH, and parser unavailability. Include deny-over-allow tests for shipped and local rules. Parse once per command where possible; compile and index rules on config load. Benchmark the old and new paths on common short commands and long compound lines.
5. Run `npm test`, the targeted strict TypeScript check, `git diff --check`, and a package-content check (`npm pack --dry-run`). In an isolated Pi session with YOLO and Chill off, use harmless local fixtures: verify allow, disable the shipped rule and observe a prompt, add an equivalent user rule and observe reuse, then add a deny and observe a block. Leave approval input to the user.
6. Remove `READ_ONLY_COMMANDS` and obsolete decision tables/branches, including the independent harmless fast path. Update README examples, listing/clear semantics, upgrade notes, and developer instructions. No version bump until the rollout is reviewed.

## Decisions to confirm before implementation

- Keep System read-only with explicit Global disables, rather than seeding and subsequently merging a user-owned copy of the policy.
- Prefer narrower, verified defaults over preserving incidental approvals. Publish the list of newly prompted forms per batch.
- Keep the first milestone small: the `fd` rule, all four scopes, and a visible explanation of its decision. Do not build a general policy editor before this works end to end.

**Done means:** an empty effective allow policy has no hidden automatic Bash command approvals in strict mode; the shipped policy restores the documented defaults; a user-authored rule can reproduce each shipped decision without access to private matcher features. Empty input with no executable commands is not a command approval.
