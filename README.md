# mithril-extensions

Portable extensions for Pi, OMP, and Atomic.

## Extensions

### Early Compact

`extensions/early-compact` triggers the host's native compaction at an absolute working-context size instead of waiting for very large model windows to fill.

Profiles:

- `aggressive`: 64k tokens
- `balanced`: 120k tokens
- `relaxed`: 200k tokens
- `custom`: user-supplied `compactAtTokens`
- `native`: disabled; harness default

The extension calls the standard `ctx.compact()` API and does not replace compaction content. Atomic therefore keeps Verbatim Compaction; only the trigger timing changes.

Use `/early-compact` in TUI mode, or `/early-compact custom 150000` from the command line inside a session.
