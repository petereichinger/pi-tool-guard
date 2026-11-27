# Changes

## Reuse and extend approved unordered argument sets

Use command- and argument-specific contracts for unordered sets of independently selectable values rather than guessing from commas or braces. The initial contracts cover `gh pr view` and `gh pr list`; other commands can add contracts.

- Give each recognized set-valued argument its own editor row and structured approved set. Match any non-empty subset in any order. Preserve the command's value comparison semantics, such as case-sensitive field names.
- For example, in `gh pr view 13310 --json isDraft,headRefOid,state --jq '{isDraft,headRefOid,state}'`, `--json` and `--jq` have independent sets. For `--jq`, recognize only simple projections of distinct field names. Keep arbitrary expressions, aliases, duplicates, and any unrecognized or order-sensitive syntax exact.
- Show proposed additions inline on affected arguments inside **Save allow rule…**. Require explicit approval and preserve all other match conditions.

## Update or move an existing rule

- When exactly one existing rule matches except for new set members, open **Save allow rule…** at that rule’s current scope. Keep the additions inline on the affected rows and preselect the update action.
- Show only one save action in this flow: **Update rule · Session** when the scope is unchanged, or **Move and update rule · Session → Repo** when Tab or Shift+Tab selects a different scope. Use the actual source and destination in the label. Moving to a broader scope must clearly indicate that the entire rule moves, including previously approved values.
- On update, add the new values and preserve all other conditions and metadata. On move, save the updated rule in the destination and remove the original, leaving one rule. If the move fails, report the error and do not silently lose the original or leave an extra allow.
- Do not offer **Save as new rule** in this flow. When no unique existing rule qualifies, or a change also falls outside an existing non-set condition, use the normal rule editor. Denies still take precedence.

## Edit other match modes during an update

- Start from the saved rule plus the proposed new set members, not from the new-rule defaults. Keep all other match modes unchanged unless the user edits them.
- Let users edit another argument or group where it can be mapped unambiguously to the saved rule. For example, change the single PR number from **Exact** (`13310`) to **Any number**. Show the change on its row alongside the proposed set additions.
- Keep one **Update rule** or **Move and update rule** action. Validate that the edited rule still matches the current command before saving. Explain that the edited conditions apply to all approved set members, not only the new ones.

## Review a structurally similar rule

- Inside **Save allow rule…**, offer **Review existing rule…** if one structured rule matches a known `gh pr view` operation except for a changed exact numeric PR argument, optionally with new set members. Reuse the registered operation and option layout. Do not suggest across different operations, changed flags, or ambiguous candidates.
- Show the old and requested numbers and highlight the changed argument. Require an explicit choice such as **Any number** or **Replace exact value**. Enable the update only when the edited rule matches the current command.

## GraphQL variables and reusable `gh api graphql` rules

The structured rule and editor are implemented. The local Herdr check confirmed that changing only the PR number reuses an **Any number** rule, while changing the selection from `title` to `body` prompts again.

### 1. Pending: Update the global agent instructions

`~/.config/pi/agent/AGENTS.md` is managed by chezmoi. Edit its source at `~/.local/share/chezmoi/dot_config/pi/agent/AGENTS.md`, apply only this target, verify the installed file, and commit only the relevant dotfiles change. Suggested instruction:

> For `gh api graphql`, use GraphQL variables for values that change between calls. Keep the query text stable and pass the variables as separate arguments. For example, use `pullRequest(number: $number)` with `-F number=13310`. Use a simpler `gh` command when it provides the data you need.

### 2. Recognize one narrow request shape

- Start with `gh api graphql --hostname github.com` and an inline literal `-f query=…`. Parse the GraphQL document with a standard parser, not a regex. Accept a single read-only query. First support the common `repository(owner: $owner, name: $repo) { pullRequest(number: $number) { … } }` shape. Verify that `$number` is declared as an integer and used only in the approved PR selector; pin the owner and repository. Keep the full selection tree fixed. Normalize formatting only, not field order, aliases, or nested selections.
- Parse the `gh api` options and variable values separately. Require the host to be explicit or otherwise resolved and pinned. Keep all inputs exact by default; let the user opt into **Any number** for a verified typed PR argument such as `-F number=13310`. No match for a hardcoded number change, a changed query, a changed host or repository, extra variables, or duplicate flags that affect the request.
- Route mutations, multiple operations, fragments or directives not supported by the first version, unknown flags, custom headers, method overrides, pagination, `--input`, and file/stdin values such as `query=@file` or `query=@-` through normal approval. Do not approve a mutable query file by path. Do not change existing rule behavior or deny precedence.
- `parseBashArgumentCommand()` currently rejects embedded newlines. Start with a single-line shell literal; if supporting multiline queries in this pass, accept line breaks only inside a verified literal argument and test that shell sequences cannot be mistaken for part of the query.

### 3. Save and verify the structured rule

- Add a structured matcher to the existing rule editor, not a full-command regex. Show the query, host, repository, and typed variable matches separately. Changing the query shape or adding fields requires fresh approval; no automatic field-set merging in this version.
- Test config round trips, deny precedence, formatting-only changes, and a changed numeric PR value with and without **Any number**. Test that wrong variable types, hardcoded selector changes, changed fields or target, mutations, and file/stdin payloads do not match the structured rule. Run `npm test` and the targeted TypeScript check.
- For a live check, start a fresh Pi right-hand split in the **pi-tool-guard** Herdr space using an explicit pane target, an isolated config, and the local `gh` fixture. Leave approval input to the user. Save the baseline, then send a changed PR number and a changed query as separate follow-ups. Verify the first reuses the rule and the second prompts.

References: [GitHub CLI `gh api` manual](https://cli.github.com/manual/gh_api), [GitHub GraphQL calls](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql), [PR review query using stdin](https://github.com/openai/skills/blob/main/skills/.curated/gh-address-comments/scripts/fetch_comments.py).
