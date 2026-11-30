# Skill Router

Skill Router keeps normal Agent Skills installed, but hides them from the model prompt by default. Before each turn it asks Jev, through `pi-typesafe`, which automatically invocable skills are relevant. If the questions exceed the per-request limit, it scores them in parallel batches and ranks the results together.

Default behaviour:

```json
{
  "backend": "jev",
  "mode": "hide-all",
  "fallback": "normal",
  "maxSkillsPerTurn": 2
}
```

If `pi-typesafe` is missing, unauthenticated, over budget, or any batch fails, Skill Router falls back to normal skill discovery by default rather than ranking partial results. It warns once per session when TypeSafe is unavailable.

## Commands

```text
/skill-router
/skill-router status
/skill-router list
/skill-router selected
/skill-router mode hide-all
/skill-router mode normal
/skill-router fallback normal
/skill-router fallback none
/skill-router max 2
/skill-router rescan
```

`/skill-router` opens a small settings UI in Pi-compatible TUI hosts when available. Other hosts use the command interface.

## TypeSafe setup

Install and configure `pi-typesafe` separately:

```text
/typesafe login
/typesafe status
```

Skill Router uses the programmatic `pi-typesafe` client. It does not require `/typesafe enable`, which only controls the agent-facing `typesafe_evaluate` tool.
