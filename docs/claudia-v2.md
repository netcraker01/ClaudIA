# Claudia V2 (experimental)

Claudia V2 is installed alongside, not in place of, the existing `claudia` and
`claudia-light` agents. Its primary identity is `claudia-v2`; workers use the
`claudia-v2-*` namespace. The V2 model manager chooses V2 agents and
`claudia-v2-*` profiles when that primary agent is present; otherwise it keeps
the existing V1 selection.

The cheap orchestrator aims for the best possible result at the lowest total
cost. On every task it balances three premises: spend few tokens, finish quickly,
and use the right model for the work. It optimizes total token spend, not the
number of child sessions. Before delegating, it estimates the full overhead of a
child (task context, contract, skill catalog, tool results, and report
consolidation) and compares it with doing the work directly. Simple or
mechanical tasks that it can finish reliably with fewer tokens stay in the
orchestrator; `low` is not used merely to label work as delegated. Delegation is
not the default, but it must be agile: when the user asks to parallelize or the
task graph contains independent tasks, it splits and launches them promptly so
they run at the same time, still choosing the cheapest tier that can deliver a
correct result. Correctness and final quality are never sacrificed merely to
save tokens; if the expected cost of a wrong result exceeds the cost of a
stronger model, it escalates. A child is created only when difficulty, required
capability, context size, parallelism, or the risk of a wrong result justifies
that overhead. The lowest reliable tier is used: `low` for bounded mechanical
work, `med` for moderate reasoning or multi-file changes, `high` for
architecture, ambiguous tradeoffs, or irreversible decisions.

The orchestrator does not assign one permanent worker per discipline. It splits
delegated work into atomic tasks, assigns a capability tier (`low`, `med`,
`high`) to each task, and launches one child session per task. A tier is a
difficulty/capability level, not a fixed role: two low tasks can run as two
separate low subagent instances at the same time, for example one searching the
web and another creating images, as long as their scopes do not interfere.
There is no fixed global parallelism limit; the orchestrator creates as many
children as the dependency graph and non-interference allow.

Background work is used with judgment, not reflexively. The orchestrator sets
`background: true` on `shell` only for genuinely long-running independent
commands, uses `execute` Code Mode to batch independent tool calls, and relies
on subagent calls already running in the background. It starts background work
only when it can keep coordinating other useful work, collects results from
completion notifications instead of polling or duplicating tasks, and avoids
backgrounding trivial or blocking commands or creating hidden state races.

V2 agent objects use OpenCode's current `agents` config shape: `mode`,
`model`, `system`, and `permissions` as ordered `{ action, resource, effect }`
rules. The primary permits only the V2 `subagent` resource namespace; low/med/
high workers deny subagent invocation and can allow project skill IDs only.
This shape follows the official [agent schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/config/agent.ts)
and [permission ruleset schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/permission.ts).
OpenCode documents direct user invocation as distinct from a primary agent's
subagent permission.

## Install

Run `node install-claudia-v2.mjs install` (or `update`) to merge the V2 agent
definitions and bundled profiles into the existing OpenCode config. Existing
unmanaged agents with the same names are preserved and cause a safe refusal.
Use `node install-claudia-v2.mjs status` and `uninstall` to inspect or remove
only marked V2-managed entries. The root `claudia` command also accepts
`claudia v2 status|update|uninstall`.

`claudia install` and `claudia update --version=vX.Y.Z` run this installer
automatically whenever the release ships `install-claudia-v2.mjs`, so updating
the CLI is enough to get the V2 agents. `install-claudia-all.mjs` also runs it
on a clean machine.

The installer creates one primary `claudia-v2` orchestrator and three
subagents: `claudia-v2-low`, `claudia-v2-med`, and `claudia-v2-high`. The user
chooses the orchestrator model in `/claudia`; the orchestrator first decides
whether delegation is worth its token cost and then selects the worker level by
capability, launching as many independent children as useful. There is no fixed
global parallelism cap. Each child receives only the task context, contracts,
allowed paths, acceptance commands, and the project skill catalog. The child
chooses the skills it needs or explicitly reports that it does not need one.
Missing skills are proposed in the task report, never created automatically.
The orchestrator applies the same project-skill rule to work it performs
directly.

Default profiles use Haiku 5.5 for the orchestrator and low worker, Sonnet 5.5
for med, and Opus 5.5 for high. `/claudia` lets the user override the model of
the orchestrator and every subagent. The installer does not create model servers
or external skills.

The orchestrator uses OpenCode's native interactive `question` tool for
clarifications, missing information, ambiguity, meaningful decisions, and
authorization requests. It offers concrete options and waits for the answer,
using the same interaction pattern as the primary `claudia` agent. It never
renders decision menus as plain chat text. Workers return `NEEDS_INPUT` to the
orchestrator instead of questioning the user directly.

In `/claudia`, the first menu chooses the variant: **Claudia** or **Claudia V2**
when V2 is installed. Each variant has independent model assignment and profile
management. Claudia exposes its primary agent and `claudia-*` workers; Claudia
V2 exposes only the three workers `low`, `med`, and `high`. The V2 orchestrator
model comes from the active V2 profile, so it is not offered in the worker model
menu. Legacy `claudia-*` profiles and V2 `claudia-v2-*` profiles are stored in
separate file namespaces and never mixed.

## Runtime boundary

The bounded task runtime described below implements schema/dependency/skill/
acceptance validation, allowed-path checks against Git changes, per-task
worktrees/branches, retry outcomes, and run artifacts. It executes configured
shell commands; it does **not** invoke models or OpenCode agent sessions. The
V2 primary remains a configuration/orchestration scaffold around that runtime,
not an autonomous model-driven task executor. Do not treat prompts or
OpenCode permissions as an OS security boundary.

The V2 agent models are configurable in the model manager. Profile model IDs
are sourced from repository profiles; if a model is missing from a host it
must be changed to an available ID in `/claudia`.

## Task runtime (command executor; not model inference)

`claudia v2 run <run-id> [tasks.yaml] [--mock]` validates and executes a
bounded task graph. The accepted schema has only `id`, `title`, `role`, `model`,
`depends_on`, `skills`, `acceptance`, `allowed_paths`, `max_attempts`,
`command`, and `mock_command`. Every task requires title, role, model,
acceptance commands, and allowed-path globs. Dependencies must resolve and
must be acyclic; skills must occur in `v2/skills-index.yaml`; attempts are
limited to 1–10. The small built-in parser intentionally accepts only this
simple list-oriented YAML subset, not arbitrary YAML features.

Each task is given a separate Git worktree and branch
`v2/<run-id>/<task-id>`. The runtime checks changed worktree paths against
allowed globs after each command, runs all acceptance commands, retries up to
`max_attempts`, then records `blocked` on failure. State, append-only JSONL
events, and Markdown report are written under `.claudia/run/`. JSONL entries
include role, model, zero-valued token/cost counters, skills, attempts, and
escalations. These counters are zero because this runtime does not call a model.
Use `mock_command` with `--mock` to exercise the path without model execution;
without mock mode, `command` is a shell executor command, not an LLM invocation.

Workers have a V2 `permissions` rule denying `subagent` invocation, while the
primary allows only names matching `claudia-v2-*`; the runtime checks that a
configured worker is a subagent with a deny rule before non-mock worker command
execution. The current OpenCode schema removes denied subagents from that
agent's task-tool description; this is not protection from a user directly
invoking a subagent. The runtime does not launch OpenCode subagents, call an
LLM, or enforce OS-level filesystem isolation. A shell command may cause side
effects outside its worktree; the allowed-path check detects Git-tracked or
untracked changes visible in the task worktree, not arbitrary external writes.

Task worktrees are intentionally left in place for inspection and cleanup.
Tasks are ordered by dependencies, but dependency work is not automatically
merged into dependent branches. The mock E2E verifies three contract/module
tasks' scheduling and reporting, not actual model cooperation or integration.
