# Shared Bash argument facts

Each analyzed Bash item supplies one argument snapshot for matching, rule suggestions, the editor, and validation before and after a save. The snapshot keeps raw spellings, decoded literals, and opaque expansion markers. It is separate from CLI facts, which can resolve values using shell context.

The snapshot describes the final command text, after any redirect separation, Git normalization, or SSH splitting. Analysis reuses syntax nodes when they represent that text as a standalone command. When a separate parse is needed, the item parses on demand and caches the result, including failure, across policy reloads. CLI-only authorization does not trigger a fallback parse. Migration can still parse command text directly.

Rule order, denies, redirect permissions, prompts, saved rule formats, and decision history are unchanged. See the [architecture overview](architecture-overview.md#bash-facts-policy-and-prompts).
