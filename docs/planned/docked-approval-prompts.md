# Docked approval prompts

**Status:** Proposal. No change to approval policy.

## User experience

Keep the initial approval prompt above the pi composer so the user can respond without leaving the conversation. Show a compact summary of the pending command or file path and why it needs approval. For redirects, identify both the command and the destination. Make the full command, affected paths, and per-subcommand decisions available on demand.

Keep the existing approval choices and rule editors. With a composer draft, offer **Deny and send message**: for example, send “Use the workspace copy instead,” deny the pending call, and do not save a rule. Drafting text alone must not answer the prompt.

## Feasibility and queue behavior

First verify that pi's extension API can keep the composer active alongside a docked prompt, route keys without conflicts, and deliver the steering message after denying the call. Verify that Tool Guard can also reject requests already queued for the same turn, including delegated requests, without leaving promises unresolved or cancelling requests from a later turn. The current permission queue serializes requests and rechecks rules when each request starts; it does not provide cancellation. Do not ship **Deny and send message** until cancellation works for the requests it claims to cover.

Keep the current dialogs as a fallback for RPC and hosts that cannot dock a prompt. Non-UI calls that need confirmation still block. Leave explicit denies, separate command and path decisions, and rule-saving behavior unchanged.

## Acceptance checks

- A docked prompt leaves the composer usable and shows the reason for approval. Expanding it reveals the full details without answering it.
- Typing a draft does not approve or deny anything. **Deny and send message** denies the active call, rejects queued requests from the same turn without opening fresh prompts, and delivers the draft once. No rule is saved.
- Cancelling one turn does not affect a later turn. Normal approvals still recheck current rules as queued requests start.
- RPC and unsupported UI hosts retain the existing confirmation flow. Non-UI requests do not gain approval.

Inspiration: [Oh My Pi's approval prompt](https://github.com/can1357/oh-my-pi/blob/main/docs/approval-mode.md#per-tool-prompt-details).
