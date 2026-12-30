<p>
  <img src="https://raw.githubusercontent.com/nicobailon/pi-subagents/main/banner.png" alt="pi-subagents" width="1100">
</p>

# pi-subagents

`pi-subagents` lets Pi delegate work to focused child agents. Use it for code review, scouting, implementation, parallel audits, saved workflows, background jobs, and anything else that benefits from a second or third set of model eyes.

## Install

```bash
pi install npm:pi-subagents
```

That is the only required step. pi-subagents needs Pi 1.2.0 or newer. Background children use the host's SDK: npm Pi keeps its detached Node runner; the official Pi 1.2.0 Linux x64 standalone release loads the same runner through Pi's embedded SDK, without a separate SDK install. See [Standalone background execution](docs/standalone-background.md) for the supported boundary and validation gate.

## Try this first

You do not need to create agents, write config, or learn slash commands. After installing, ask Pi in plain language:

```text
Use reviewer to review this diff.
```

```text
Ask oracle for a second opinion on my current plan. Challenge assumptions and tell me what I might be missing.
```

```text
Use scout to understand this code based on our discussion, then ask me clarification questions.
```

```text
Run parallel reviewers: one for correctness, one for tests, and one for unnecessary complexity.
```

That is enough to start. Pi decides whether to call the `subagent` tool, which agent to use, and how to compose the work.

## How it works

Pi is the parent session. A subagent is a focused child Pi session with its own job.

All subagents run in the background. Pi returns a run ID and wakes the parent session when the run finishes. Use `subagent_status` to inspect progress or retrieve results.

When the root Pi was launched by an ACP adapter with its exact parent-pid startup variable in `--mode rpc`, the extension consumes that one-shot signal in the root process and passes the packaged optional `first-party-write-collector` to local child launches. The collector records bounded write evidence in the child session for the adapter's native write diff, without replacing a user-defined `write` tool and without making child startup depend on it. Collector failures (session ID, snapshot, evidence building or entry append) are isolated from the native write result and errors. Abort is rechecked before the snapshot and after the pre-write snapshot, so an aborted write is not performed and keeps Pi's original error. Shell-launched or independently started Pi processes, external runners and placed machines do not enable it, and recovery descriptors do not store the collector path.

Every session without Pi's codemode declares eight small tools, plus `contact_supervisor`, and they never change during the session:

| Tool | What it does |
|------|--------------|
| `subagent` | Starts one child with `agent` and `task`, or several in parallel with `tasks`. A background run wakes your agent when it finishes. |
| `subagent_agents` | Lists the agents you can launch, or describes one. |
| `subagent_status` | Shows runs and child questions, or one run. |
| `subagent_steer` | Redirects a running run. |
| `subagent_resume` | Continues a finished or paused run. |
| `subagent_stop` | Ends runs, or pauses them for a later resume. |
| `subagent_reply` | Answers a child's question. |
| `subagent_workflow` | Runs a workflow script: steps in order, in parallel, or both. |

With codemode active at the first request, only `subagent` is declared directly among these eight tools. Codemode scripts can call the other seven. See [Configuration](docs/configuration.md#the-subagent-tools).

Schedules, missions, worktree cleanup, agent files and the other rarely used features are tools of their own that Pi's tool search loads when your agent needs them; see [Rarely used tools](docs/tool-reference.md#rarely-used-tools).

Installing the extension does not start an automatic reviewer in the background. If you want every implementation reviewed, say so in your prompt or project instructions:

```text
When you finish implementing, run a reviewer subagent before summarizing.
```

### Delegating by default

Paste this block into your project's `AGENTS.md` to make a session hand searches and larger changes to subagents without being asked, which keeps its own context small:

```markdown
## Delegation
- Decide whether to delegate before you read any code.
- Broad searches (where something is handled, every caller of a function): launch a `scout`.
- A change that touches more than three files: launch a `worker` with the goal; don't read those files first.
- Independent parts: one subagent each, launched in parallel.
- A quick lookup in one file or a one-line edit: do it yourself.
- Don't redo a subagent's work to check it; read only the lines its report cites.
- You keep the decisions and write the final answer.
```

With it, broad searches went to a `scout` in every test run, and a change across seven files went to a `worker` on Claude Opus 5.5. Claude Sonnet 5 followed it for searches but made the larger change itself, and quick lookups and one-line fixes stayed in the parent on both models. [How it was measured](docs/delegation-recipe.md)

## Builtin agents

The extension ships with agents you can use immediately:

| Agent | Use it when you want... |
|-------|--------------------------|
| `scout` | Fast local codebase recon: relevant files, entry points, data flow, risks. |
| `researcher` | Web/docs research with sources and a concise research brief. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `evidence-auditor` | Independently checks whether important research claims are supported by their sources. Requires [pi-web-access in the child](docs/agents.md#web-research-prerequisites). |
| `worker` | Implementation work. Edits files, validates, escalates unapproved decisions instead of guessing. |
| `reviewer` | Read-only code review against the task/plan, tests, edge cases, and simplicity. |
| `oracle` | A second opinion before acting. Challenges assumptions without editing. |
| `delegate` | A lightweight general delegate that behaves close to the parent session. |

Rule of thumb: `scout` before you understand the code, `researcher` before you trust external facts, `evidence-auditor` before you rely on important research, `worker` to implement, `reviewer` to check, and `oracle` when the decision itself feels risky.

## Common workflows

The package includes `/council` and `council-mode`, plus documented model-based
`council-*` profile examples that you add in your own agent directory.

| Want | Ask naturally |
|------|---------------|
| Get a second opinion | "Ask oracle to review this plan and challenge assumptions." |
| Solve a hard problem | "Use oracle to investigate this bug before we edit." |
| Review a diff | "Use reviewer to review this diff." |
| Run parallel reviewers | "Run reviewers for correctness, tests, and cleanup." |
| Debate a material decision | "Use `/council` with model-based advisors to compare this decision." |
| Implement then review | "Implement this, then review it." |
| Review until clean | "Run a review loop on this change with a max of 3 rounds." |
| Execute a plan carefully | "Have worker implement this approved plan, then run reviewers and apply the feedback." |
| Scout before planning | "Use scout to inspect the auth flow before planning." |
| Use a saved workflow | "Run the review chain on this branch." |
| Browse agents | "Show me the available subagents." |
| See running work | "Show active async runs." or "Show the subagent fleet." |
| Check setup | Run `/subagents-doctor`. |

For implementation work, the recommended loop is `clarify → scout → worker → fresh reviewers → worker`. Packaged prompt shortcuts like `/parallel-review` and `/review-loop` make these patterns repeatable — see [Workflows](https://github.com/nicobailon/pi-subagents/blob/main/docs/workflows.md).

## Where running work shows up

To adjust long-running reminders, set `control.needsAttentionAfterMs` for inactivity between tool calls, `control.openToolAfterMs` for individual tool calls and `control.checkInAfterMs` for periodic check-ins in `~/.pi/agent/extensions/subagent/config.json`. Set any of these values to `0` to disable that reminder. See [Control](docs/configuration.md#control).

In the TUI, a persistent FleetView below the editor keeps active work visible. `/subagents-fleet` opens a live inspector where you can browse children, read transcripts, steer a running child, or stop a run. You can also just ask: "Show me the current async runs."

Details, keybindings, and the machine-readable run artifacts are in [Observability](https://github.com/nicobailon/pi-subagents/blob/main/docs/observability.md).

For bounded orchestration, `maxSubagentSpawnsPerRun` limits cumulative logical children in one run tree. It defaults to 64 and stays separate from active concurrency and the session-wide cumulative spawn budget. See [Configuration](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md#maxsubagentspawnsperrun).

## If something feels off

```text
/subagents-doctor
```

It checks the setup of subagents and intercom.

For installed-version help, use `/subagents-guide [topic]`. The default topic is `overview`; available topics are `overview`, `workflows`, `agents`, `missions`, `observability`, `tool-reference`, `configuration`, `models`, `watchdog`, `extension-api`, and `council`.

## Documentation

The full reference lives in `docs/`:

| Doc | What's in it |
|-----|--------------|
| [Agents](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md) | Custom agents, frontmatter reference, overriding builtins, tools, extensions, skills, per-agent memory. |
| [Models](https://github.com/nicobailon/pi-subagents/blob/main/docs/models.md) | Single-model selection and launch, defaults, per-role overrides, recommended tiering, thinking levels, model scope enforcement, profiles. |
| [Workflows](https://github.com/nicobailon/pi-subagents/blob/main/docs/workflows.md) | Orchestration patterns, prompt shortcuts, scripted workflows, worktree isolation, child-to-parent coordination, the recursion guard. |
| [Watchdog](https://github.com/nicobailon/pi-subagents/blob/main/docs/watchdog.md) | The opt-in adversarial change reviewer, scope monitoring, LSP checks, and child tool permissions. |
| [Tool reference](https://github.com/nicobailon/pi-subagents/blob/main/docs/tool-reference.md) | The eight tools and their fields, the rarely used tools that tool search loads, launch options, acceptance gates, external CLI runners. |
| [Observability](https://github.com/nicobailon/pi-subagents/blob/main/docs/observability.md) | FleetView, the fleet inspector, lifecycle artifacts, events, logs, session sharing. |
| [Missions and schedules](https://github.com/nicobailon/pi-subagents/blob/main/docs/missions.md) | Durable mission records, delivery receipts, timed and recurring runs. |
| [Configuration](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md) | Every `config.json` key and environment variable. |
| [Extension API](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md) | The RPC, delegation API, preflight, capability ceilings, [trusted workflow resources](docs/extension-api.md#trusted-workflow-resources), background-work providers, Herdr integration. |

## Fork licensing

The upstream and third-party material retains its original licenses, including [MIT](LICENSE). Original contributions to this fork for which hei-f owns the copyright are subject to [MITNC-1.0](LICENSE-MITNC), within the scope stated there. Earlier grants remain unaffected.
