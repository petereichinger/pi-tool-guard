# On-demand tool advisor

**Status:** Proposal. Implement separately from the [Bash policy migration](../implemented/bash-policy-migration-plan.md), after the `fd` milestone. Start with Bash approval prompts.

## Two actions, neither an approval

- **Explain command…** answers “What would I be approving?” Show the rule engine’s reason first. If it knows that `fd -X` executes another program or that a redirect writes a file, say so without a model call. On request, a low-cost model can explain unfamiliar arguments, likely effects, and what it cannot determine.
- **Suggest rule…** answers “Which parts of this command might I want to vary next time?” Open **Save allow rule…** with proposed edits to the current draft. The user can accept individual edits, change them, or discard them. Only the existing save action grants approval.

Neither action changes the tool call, its scope, or the current decision. Cancellation, timeout, invalid output, or an unavailable model leaves the ordinary approval flow intact.

## Example: recognize the role, not just the digits

Given `gh pr view 13310 --json title,state`, the editor already knows the operation and the approved `--json` field set. The advisor could propose one change:

| | Review shown to the user |
|---|---|
| Argument | `13310` — PR selector for `gh pr view` |
| Edit | **Exact → Any number** |
| Newly allowed example | `gh pr view 13311 --json title,state` |
| Still fixed | Exactly one numeric selector in that position. The existing `--json` condition does not change; adding `body` still requires approval. |

This is not a repeatable group. Making the argument optional or repeatable would grant more than the suggestion describes. Likewise, in `gh pr list --limit 100`, the number is a result limit. Widening it changes how much data the command requests. Do not suggest **Any number** merely because the argument contains digits. If there is no useful generalization, say so and keep the draft exact.

## How a suggestion reaches the editor

1. Start from the actual draft: the saved rule in an update flow, or the editor’s normal defaults for a new rule. Give the advisor the parsed argument positions, supported edit choices, and relevant operation layout. Prefer registered command knowledge; label an unfamiliar argument’s inferred role as an inference.
2. Request a small set of typed edits, each with a target row, proposed match mode, rationale, and example. Do not ask for a replacement command, a complete policy file, or a full-command regex. For the first version, support only edits the normal editor already exposes for that row.
3. Validate locally. Reject stale or ambiguous targets and unsupported modes. Compile the draft with the editor’s existing validator and verify it still matches the original command. Check that each example matches after the edit but not before it; do not execute examples. Schema validity shows that an edit works, not that it is safe to approve.
4. Show the before/after mode and newly allowed example beside each affected row. Keep all other match conditions, metadata, and scope unchanged. If the user rejects every edit, restore the original draft. Revalidate the final combination before saving. Denies retain precedence.

## Privacy and authority

Command arguments can contain credentials, private paths, repository names, and query text. Do not contact a model automatically when a prompt opens. Before sending to a remote provider, identify the provider and show what will be sent; let the user redact or cancel. Send only the selected command and the minimum context needed, not the environment, files, or session history. If redaction makes an argument’s role ambiguous, omit that suggestion.

Treat command text and model output as untrusted data. The advisor gets no shell, file, network-fetch, or persistence tools. It cannot approve once, save a rule, change scope, alter denies, or answer the permission dialog. Use a bounded timeout and output budget so the user can return to the prompt immediately.

## Acceptance checks

- Opening or dismissing a prompt makes no model request and writes no rule.
- A mock advisor proposes the PR-selector edit above. The editor verifies the example, preserves the field set, and saves nothing until the user confirms.
- A numeric limit is not presented as a PR selector. Uncertain roles are labeled, and proposing no edits is valid.
- A malformed suggestion, stale row, changed scope, or example that was already allowed is rejected without changing the draft.
- Declining remote transmission or cancelling after preview leaves the existing prompt and draft usable. A model failure never becomes an approval.
