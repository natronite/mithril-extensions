# Early Compact

Early Compact triggers the host harness' native compaction before very large context windows are mostly full. It uses an absolute working-context ceiling, then clamps safely to the active model's actual context window.

Profiles:

| Profile | Ceiling |
| --- | ---: |
| `aggressive` | 64k tokens |
| `balanced` | 120k tokens |
| `relaxed` | 200k tokens |
| `native` | disabled; host default |
| `custom` | `compactAtTokens` |

Usage:

- `/early-compact` opens the profile picker in TUI mode.
- `/early-compact balanced`, `/early-compact aggressive`, `/early-compact relaxed`, or `/early-compact native` sets a profile.
- `/early-compact custom 150000` sets a custom absolute ceiling.
- `/early-compact status` prints the effective threshold for the current model.

The extension checks the threshold after `agent_settled`, so compaction waits until Pi has finished retries, continuations, and other run-settling work. It calls `ctx.compact()` and never replaces the host compaction strategy. On Atomic this preserves Verbatim Compaction; only the trigger timing changes.
