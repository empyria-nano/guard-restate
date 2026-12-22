# @empyria/restate

[Restate.dev](https://restate.dev) helpers for **Empyria**, a nanoservice framework built
primarily on Bun: an Admin API client, a generic dynamic-dispatch service, cron-driven
workflow scheduling, and Restate-aware input/output schema validation.

Targets Restate server `1.7.x` and `@restatedev/restate-sdk` `1.17.x`.

## Requirements

- Bun `>=1.4.0` or Node.js `>=26`
- Plain ESM, no build step, no TypeScript

Both requirements come from [@empyria/classification](https://github.com/imrefazekas/empyria-classification)
and [@empyria/common](https://github.com/imrefazekas/empyria-common), which this package
depends on and which use the native `Temporal` global for all date/time handling.

## Install

```bash
bun add @empyria/restate
```

## Usage

```js
import { createRestateAdmin, withValidation, cronJob, cronJobInitiator } from '@empyria/restate'

const admin = createRestateAdmin({
	restateAdminURL: 'http://localhost:9070',
	restateURL: 'http://localhost:9071',
})

const services = await admin.listServices()
```

Everything is re-exported from the package root via [index.js](./index.js). Individual
modules under `lib/` can also be imported directly if you only need one:

```js
import { checkServiceHandler } from '@empyria/restate/lib/Admin.js'
```

## Modules

| Module                                   | Purpose                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [lib/Admin.js](./lib/Admin.js)           | Restate Admin API client — service/handler discovery, deployment registration and teardown, workflow/message dispatch, `defineWorkflow`/`defineService`/`defineObject` construct definers, and `setupRestate` for wiring up an endpoint with health checks and graceful shutdown.                                    |
| [lib/Caller.js](./lib/Caller.js)         | `CallerServiceDef` — a generic Restate service that dispatches a call to any handler on any other service by name, for when the target isn't known at compile time.                                                                                                                                                  |
| [lib/Cron.js](./lib/Cron.js)             | `cronJobInitiator`/`cronJob` — Restate services implementing cron-driven, replay-safe recurring job scheduling on top of `croner`.                                                                                                                                                                                   |
| [lib/Pubsub.js](./lib/Pubsub.js)         | `definePubsub` (register a pubsub Virtual Object on your endpoint), `pubsubPublisher` (publish into it from inside a handler, in-process), `pubsubClient` (publish/pull/subscribe to it from anywhere else, over the network) — thin wrappers around `@restatedev/pubsub`/`@restatedev/pubsub-client`.               |
| [lib/Validation.js](./lib/Validation.js) | `withValidation` — publishes its schemas to Restate through `define*`, and wraps a workflow handler with input/output JSON schema validation via `@empyria/common`. Its options also take the handler's own Restate options (`HANDLER_OPTIONS`: `retryPolicy` with `onMaxAttempts: 'kill'`, timeouts, retention, …). |
| [lib/Endpoint.js](./lib/Endpoint.js)     | `serveEndpoint` — serves services/workflows over HTTP/2 without registering itself or deleting its deployment on exit (for a supervisor that registers the address).                                                                                                                                                 |
| [lib/Security.js](./lib/Security.js)     | Who may call a service: `resolveIdentityKeys` (Restate request identity keys from options or the environment, with a required switch; used by `serveEndpoint`/`setupRestate`) and `withPrivate` (`private: true` on a definition, used by the definers). See [Protecting an endpoint](#protecting-an-endpoint).      |
| [lib/Health.js](./lib/Health.js)         | The health server of `serveEndpoint`/`setupRestate` (HTTP/1.1, a port of its own): `/health/liveness`, `/health/readiness`, `/health`, and the service's own `healthCheck` run in the background. See [Health](#health).                                                                                             |
| [lib/Telemetry.js](./lib/Telemetry.js)   | Optional OpenTelemetry tracing, off unless the environment configures it: `withTracing` (used by the definers), `startTelemetry` (used by `serveEndpoint`/`setupRestate`), and `setSpanAttributes`/`addSpanEvent` for library code. See [Tracing](#tracing).                                                         |

## Agents: `@empyria/restate/agent`

LLM agents as Restate building blocks (formerly `@empyria/restate-llm`). A separate entry
point, so the root import never loads the AI SDK. It needs the optional peer dependencies:

```bash
bun add ai @ai-sdk/openai-compatible @ai-sdk/provider
```

| Module                                       | Purpose                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [lib/agent/Agent.js](./lib/agent/Agent.js)   | `defineAgent` — builds the service/object and its `ask` handler: validated I/O, `loadContext` that journals only the skill index, session memory (object state or an external `historyStore`), step/token budgets, invocation retry policy. `createAgentService` is the deprecated `AgentService` shortcut. |
| [lib/agent/Loop.js](./lib/agent/Loop.js)     | `runAgentLoop` — one round at a time; every LLM call and tool call is its own durable step. Journals model responses, never prompts or prior history.                                                                                                                                                       |
| [lib/agent/Tools.js](./lib/agent/Tools.js)   | Tool specs and execution: block tools (`ctx.genericCall`), execute tools (bounded `ctx.run` with an idempotency key), approval through an awakeable with a timeout, `load_skill`, `final_answer`.                                                                                                           |
| [lib/agent/Skills.js](./lib/agent/Skills.js) | Skill bodies stay out of the journal: `load_skill` records `{name, sha256}`, and `expandSkillRefs` puts the body back inside each LLM step. A hash mismatch within one invocation is terminal; across session turns the current body is used.                                                               |
| [lib/agent/Errors.js](./lib/agent/Errors.js) | `toRestateLLMError` (AI SDK error → terminal / `RetryableError` / transient) and the default retry policies for LLM steps, tool steps and the agent invocation.                                                                                                                                             |
| [lib/agent/Model.js](./lib/agent/Model.js)   | `createModel` — AI SDK model for an OpenAI-compatible endpoint (e.g. Bifrost).                                                                                                                                                                                                                              |

## Agents on Restate Harness: `@empyria/restate/harness`

[`@restatedev/harness`](https://github.com/restatedev/harness) agents as Restate building blocks, with **our** JSON Schemas and
validation instead of zod, and the parts the harness leaves to each application (session handlers, approvals with a timeout,
questions, planning, permissions, skills, MCP with headers, services as tools, progress). Every model call and tool call is its
own journaled step. A separate entry point; it needs the optional peers `@restatedev/harness`, `@restatedev/restate-sdk-gen` and
`zod` (plus `@ai-sdk/openai-compatible` for `harnessModel`):

```bash
bun add @restatedev/harness @restatedev/restate-sdk-gen zod @ai-sdk/openai-compatible
```

**Import the harness only from here.** `@empyria/restate/harness` re-exports the harness's own building blocks (`agent`,
`agentTool`, `handoff`, `Conversation`, `ToolError`, …) and must load before it: under Bun, `@restatedev/harness` 0.4 fails to
import at all (its code mode reads a CommonJS default the way only Node hands it over), and this entry fixes that first
([lib/harness/BunCompat.js](./lib/harness/BunCompat.js)).

```js
import {
	defineHarnessAgent,
	harnessModelOptions,
	asyncTool,
	planTool,
	questionTool,
	permissions,
	mcpToolSet,
	textSkills,
	skillTool,
} from '@empyria/restate/harness'
import { defineSchema, string, bool } from '@empyria/common'
import { readLlmEnv } from '@empyria/restate/agent'

const runTests = asyncTool({
	description: 'Run the test suite.',
	input: defineSchema({}),
	output: defineSchema({ passed: bool(), log: string() }),
	background: true,
	async execute() {
		return sandbox.exec('npm test')
	},
})

export const Helper = defineHarnessAgent({
	name: 'Helper',
	memory: 'session', // per session: a controller object (Helper) and the object that runs its turns (HelperTurns)
	output: defineSchema({ summary: string() }), // the structured answer, checked
	*agent(input) {
		// a generator may yield* operations first
		const mcp = yield* mcpToolSet({
			's3-storage': { url: S3_MCP, headers: { 'x-fluamus-claims': claims } },
		})
		// a skill with assets/input.schema.json + output.schema.json, as a typed tool run by a sub-agent
		const quote = yield* skillTool({
			skill: 'fx-quote',
			readText: (key) => s3.getObject(key),
			agent: { model },
		})
		return {
			// the model and its limits: {context, output} as in llm-endpoints.json, else MODEL_CONTEXT_WINDOW / MODEL_OUTPUT_TOKENS
			...harnessModelOptions(readLlmEnv(), { model: input.model, limit: input.limit }),
			tools: { ...mcp.tools, runTests, quote, plan: planTool(), ask: questionTool() },
			skills: textSkills({
				names: ['js-engine-detection'],
				readText: (key) => s3.getObject(key),
			}),
			...permissions([{ tool: 'runTests', effect: 'ask', reason: 'Runs on shared CI' }]),
			close: mcp.close,
		}
	},
})
// curl :8080/Helper/<session>/ask --json '{"prompt":"…"}'   ·   submit · status · steer · interrupt · answer · history · reset
```

#### Sessions: a controller and its turns

A session agent is two virtual objects keyed by the session id, as in the reference architecture of `@restatedev/harness`:
the **controller** (`name`, what callers use) decides when a turn starts and never runs one itself; the **session object**
(`sessionName`, default `<name>Turns`, private) runs one turn at a time over the conversation and reports its end back to the
controller. `defineHarnessAgent` returns the controller with the session object attached: `serveEndpoint` and `setupRestate`
serve both, and a caller that builds its own endpoint passes `withCompanions(services)` to `restate.createEndpointHandler`.

| Controller handler              | What it does                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask({prompt})` (shared)        | Starts the turn, or queues it behind the running one, and **waits** for its end: `{status, output, reason?, steps, usage}` as before; a turn that failed (a terminal error, setting up included) fails `ask` with its error.                                                                                                                      |
| `submit({prompt})`              | The same without waiting: `{decision: 'start', turnId}` or `{decision: 'queue', position}`. At most 32 wait (429 beyond).                                                                                                                                                                                                                         |
| `steer({message})`              | Into the running turn: `{delivered: true, id}`. The turn reports which ids it took; one that arrived too late (the turn was ending) opens the **next** turn instead of being lost. Without a running turn (or while it is being interrupted) the message is routed like `submit`: `{delivered: false, reason, decision, …}`. At most 32 per turn. |
| `interrupt({reason, message?})` | The running turn ends `interrupted` with a summary; `message` is queued as the next turn (steering the interrupted turn did not take goes ahead of it). Without a running turn, `message` starts one.                                                                                                                                             |
| `status` (shared)               | `running` (the turn's invocation id or null), `turn` (`{turnId, message, startedAt, interrupting, steering}`: steering still pending), `queue`, `requests`, `plan`, `approvedAlways`.                                                                                                                                                             |
| `answer`, `history` (shared)    | As before; they read the session object.                                                                                                                                                                                                                                                                                                          |
| `reset`                         | Interrupts the running turn, fails whoever waits, forgets the queue and the controller's state (a runner's spec too), then has the session object forget the conversation, after the interrupted turn ended.                                                                                                                                      |

Every way a turn ends is reported: completed, stopped, interrupted, failed (a terminal error while setting up or running) and
cancelled (reported as `interrupted`, then the invocation fails). A retryable error is left to Restate's retries, so a turn that
is **killed** in the UI never reports: `reset` clears such a session. `turnInput(ctx, input)` (session memory) makes the turn's
input in the controller when the turn starts, not when it is queued; `defineAgentRunner` uses it to hand the turn the spec of
that moment, so a spec configured during a turn applies from the next one.

**`steering: {whenIdle, missed}`** (session memory, `defineHarnessAgent` and `defineAgentRunner`) is for hosts whose turns belong
to a run of their own (a task run that waits on `ask` and holds a slot): a turn started by steering would escape that run.
`whenIdle: 'refuse'` answers steering without a running turn `{delivered: false, reason}` and keeps nothing; `missed: 'report'`
gives the steering a turn did not take to whoever waits for that turn (`ask` adds `missedSteering: [{id, message}]`) instead of
starting a turn with it. Defaults `start` and `next-turn`, as above.

**What changes for callers (0.6).** `ask`, `configure`, `answer`, `interrupt({reason})`, `status`, `history` and `reset` keep
their URLs and their answers. Different: `steer` without a running turn starts one (it answered `delivered: false` and dropped
the message before), and answers `id`; `status` adds `turn` and `queue`, and `running` is the turn's invocation (in
`<name>Turns`), not the `ask`'s; a busy `ask` is queued by the controller (visible in `status`) instead of waiting in Restate's
inbox; `reset` stops a running turn instead of waiting for it; questions and approvals (`notify`, `settled`) carry the turn's
invocation id; the conversation, the requests, the plan and the approved tools live in `<name>Turns`, and
`externalConversation` keys start with `<name>Turns/<key>/`. Upgrading: let running turns end first, since `ask` changes from
exclusive to shared and a session's conversation from before the upgrade stays in the old object (a new turn starts empty).

**Retention per handler.** Finished invocations are kept only as long as they are useful, after the reference's
`retention.ts` ([lib/harness/Retention.js](./lib/harness/Retention.js)): a turn's journal and idempotency key an hour
(`EXECUTION_RETENTION`, also a stateless agent's `ask`), `ask`/`submit` ten minutes, `steer`/`interrupt` no journal and a key
for ten minutes, coordination (`answer`, `reset`, `configure`, the private `enqueue`/`turnEnded`) no journal and a key for an
hour, reads (`status`, `history`, `spec`) nothing. `journalRetention` on the agent sets the turn's journal as before; `retention`
overrides any handler, by object and handler, and `false` leaves Restate's own defaults:

```js
defineAgentRunner({
	name: 'Agents',
	llm,
	retention: { turns: { turn: { journalRetention: { days: 7 } } } },
})
```

| Module                                                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [lib/harness/Schema.js](./lib/harness/Schema.js)               | `schema(jsonSchema)`: our JSON Schema as the zod schema the harness asks for. The model is shown our schema unchanged (carried as zod metadata) and `@empyria/common`'s validator decides (a refinement), defaults included. `agentOutput`, `jsonChecker`.                                                                                                                                                                                                                                                                          |
| [lib/harness/Tools.js](./lib/harness/Tools.js)                 | `asyncTool`, `tool`, `handlerTool` with `input` **and `output`** schemas (the harness has no output schema) and byte caps (16 KB in, 32 KB out). Bad arguments reach the model as `invalid_input`; a result outside `output` as `invalid_output`, checked inside the journaled step for `asyncTool`, so it is never recorded.                                                                                                                                                                                                       |
| [lib/harness/Agent.js](./lib/harness/Agent.js)                 | `defineHarnessAgent`: a service (`ask`) or, per session, a controller and the object that runs its turns, built with `defineService`/`defineObject` (traced, validated, contracts published); see above. Agents start from `HARNESS_AGENT_DEFAULTS`: code mode off, 30 steps.                                                                                                                                                                                                                                                       |
| [lib/harness/Controller.js](./lib/harness/Controller.js)       | The controller's decisions (`route`, `steer`, `interrupt`, `turnEnded`, `stopAll`, `activity`) over its state, and `steeringTracker` (the steering ids a run took, from its progress events). `MAX_QUEUED`, `MAX_STEERING`.                                                                                                                                                                                                                                                                                                         |
| [lib/harness/Person.js](./lib/harness/Person.js)               | `approvals({notify, timeout, always})` (the agent's `onHumanApproval`: an awakeable with a timeout, default a day; a timeout is a "no"; with `always`, a person may approve a tool for the rest of the session), `questionTool` (free-form or choice questions to a person), `askPerson`. Requests are recorded in the session's state and optionally sent to a `notify` handler.                                                                                                                                                   |
| [lib/harness/Permissions.js](./lib/harness/Permissions.js)     | `permissions(rules, {fallback})`: OpenCode-style rules (`tool` glob, optional `field` + `pattern`, `allow`/`deny`/`ask`), **last match wins**, as the agent's `beforeTool`.                                                                                                                                                                                                                                                                                                                                                         |
| [lib/harness/Plan.js](./lib/harness/Plan.js)                   | `planTool`: the model's todo list, kept in the session's state (shown by `status`) and reported as progress.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [lib/harness/Skills.js](./lib/harness/Skills.js)               | `textSkills({names, readText})` over any store laid out as `<name>/SKILL.md` (only the named skills, paths confined to the skill; an S3 client's `getObject` is a reader as it is), `folderSkills(dir)`. Scripts can be read, not run.                                                                                                                                                                                                                                                                                              |
| [lib/harness/SkillTool.js](./lib/harness/SkillTool.js)         | `skillTool({skill, readText, agent})`: a skill as a typed tool. Its `assets/input.schema.json` and `output.schema.json` become the tool's schemas, and a sub-agent (the harness's `agentTool`) does the work with the skill as its instructions, outside the parent's context. Without an input schema it takes `{task}`.                                                                                                                                                                                                           |
| [lib/harness/Handler.js](./lib/harness/Handler.js)             | `genHandler(function* (input) {…})`: an sdk-gen generator handler as the async handler `withValidation` and the definers take. A raw generator handler is refused with a pointer here (it would answer with an iterator).                                                                                                                                                                                                                                                                                                           |
| [lib/harness/Connect.js](./lib/harness/Connect.js)             | `mcpToolSet(servers)` (several remote MCP servers, per-server `headers`, `allow`; tools visible unless `deferred`), `serviceTools({adminUrl, allow})` (handlers marked `withValidation(…, {tool: 'name'})`, found through the Admin API; their arguments are `{input}`, plus `key` for objects), `instructionsFrom(load)` (one journaled read per run).                                                                                                                                                                             |
| [lib/harness/Conversations.js](./lib/harness/Conversations.js) | `externalConversation(kv)`: the harness's `Conversation` with its chunks in any key-value store instead of object state. `progressTo(pubsub)`: progress events to a pubsub topic per session.                                                                                                                                                                                                                                                                                                                                       |
| [lib/harness/Model.js](./lib/harness/Model.js)                 | `harnessModel(env, {model})`: `aiModel` over `createModel` (Bifrost), traced with this package's tracer. `harnessModelOptions(env, {model, limit})` adds the model's `contextWindow` and `maxOutputTokens` (the harness cannot read them and assumes 200,000 tokens) from `{context, output}` or `MODEL_CONTEXT_WINDOW` / `MODEL_OUTPUT_TOKENS`; `modelLimits`, `readModelLimits`. `outputInInstructions(model)` (in `harnessModel` already): the answer schema goes into the instructions, so an endpoint keeps the agent's tools. |

#### A generic agent: `defineAgentRunner`

One building block whose agents are **data** (an `AgentSpec`), as a cron object's jobs are, instead of code. The spec names a
model, context, skills, typed skill tools, MCP servers with their claims, Restate services, a plan and questions, permissions
and **guardrails**; the runner decides what each name means and what may be named at all. A name the runner does not have is
a 400 that lists every problem, before anything connects: an agent gets exactly what its spec says, or does not run.

```js
import { defineAgentRunner } from '@empyria/restate/harness'

export const Agents = defineAgentRunner({
	name: 'Agents', // memory: 'session' (default) or 'none'
	llm: readLlmEnv(),
	models: {
		'qwen-3.8-27b': { id: 'vllm/qwen-3.8-27b', limit: { context: 131072, output: 16384 } },
	},
	readText: (key) => s3.getObject(key), // skills: skills/<name>/SKILL.md, assets/*.schema.json
	readContext: (name) => s3.getObject(`context/${name}/AGENTS.md`),
	mcp: { s3: { url: S3_MCP, claimsHeader: 'x-claims', claims: ClaimsSchema } },
	adminUrl, // for services and guards
	services: ['Weather/*'], // what a spec may call
	guards: ['Compliance/*'], // which guard services a spec may name
	patterns: { iban: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/g }, // each runner brings its own
	guardDefaults: { onError: 'reject', onReject: 'retry' },
	inactivityTimeout: { days: 31 }, // a turn waiting for a person keeps its flow-control slot
})
// curl :8080/Agents/<session>/configure --json '{"model":"qwen-3.8-27b","skills":["greeting"],"guardrails":[…]}'
// curl :8080/Agents/<session>/ask --json '{"prompt":"…"}'      ·  spec · status · steer · interrupt · answer · history · reset
```

Guardrails are data too: built-in rules (`deny`, `allow`, `ask`, `redact` with a named pattern, `maxChars`) at four points
(`input`, `tool`, `toolResult`, `answer`), and **guard services**, ordinary handlers marked `withValidation(…, {guard: true})`
that the runner calls as durable child calls. Design, decisions and every step: [docs/agent-guardrails.md](./docs/agent-guardrails.md).

**Who is asked, and when it ends.** `person: {notify, settled, timeout}` on the runner: `notify` is told when a question or an
approval opens (with the awakeable id the answer resolves), `settled` when it ends, `answered` or `timeout`, so a board can move
its card back whoever answered. Each target is `{service, handler, key?, sameKey?}`: `key` for a fixed virtual object,
`sameKey: true` for one keyed like the session (a per-session object that tracks what that session waits for).

**Approve always, code mode, sub-agents.** `approveAlways: true` on a spec lets a person approve a tool for the rest of the
session: the approval request says `always: true`, and an answer `{id, approved: true, always: true}` approves every later call
of that tool without asking (kept in the session's state, listed by `status` as `approvedAlways`, forgotten by `reset`). Without
the flag, `always` in an answer approves only that call. `codeMode: true` adds the harness's `run_program`: the model writes one
JavaScript program, run in QuickJS (no files, no network), whose tool calls are each journaled and pass the same permissions,
guardrails and approvals; off unless the spec asks. A skill in `skills` is read by the model itself; one in `skillTools` runs as
a sub-agent with its own instructions, its input and output schemas enforced (`skillTool`).

**MCP headers per run.** When a server's headers depend on the run (a signed token, claims the host builds), `mcp` is a
function of the spec instead of a registry: `mcp: async (spec) => ({s3: {url, headers}})`. It is called once per turn as a
journaled step, only for a spec that names servers, must answer every one of them and throws a `TerminalError` for one it
refuses. What the host knows about the run goes in the spec's `host` (any object), which only the runner's own functions see,
never the model or a guard. **Waiting turns:** `inactivityTimeout` (and `abortTimeout`, `journalRetention`) go to the Restate
definition, as on `defineHarnessAgent`: Restate's flow control counts a turn only until it suspends.

| Module                                                       | Purpose                                                                                                                                                                                                           |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [lib/harness/Sandbox.js](./lib/harness/Sandbox.js)           | `openTurnSandbox` (lazy, shared acquisition; `release` suspends), `destroySandbox`, `localFolderProvider`, `sandboxProviders`, `checkProvider`, `containedPath`.                                                  |
| [lib/harness/SandboxTools.js](./lib/harness/SandboxTools.js) | `sandboxTools(turnSandbox, {files, commands})`: `list_files`, `read_file`, `write_file`, `run_command`, each one journaled step.                                                                                  |
| [lib/harness/Runner.js](./lib/harness/Runner.js)             | `defineAgentRunner`: a session agent (`configure`, `spec` on the controller, besides the session handlers; the spec is handed to each turn as it starts) or a stateless service (`ask({spec, prompt})`).          |
| [lib/harness/AgentSpec.js](./lib/harness/AgentSpec.js)       | `AgentSpecSchema`, `specProblems` (everything wrong, against the runner), `agentOptionsFor` (a spec as harness options, connecting MCP servers and discovering services as journaled steps), `permissionEntries`. |
| [lib/harness/Guardrails.js](./lib/harness/Guardrails.js)     | `guardrailHooks` (one chain per point), `guardrailProblems`, `verifyGuards` (the guard mark, through the Admin API), `GuardInput` / `GuardDecision` (a guard's contract), `checkPatterns`, `GUARD_DEFAULTS`.      |

#### A sandbox per session

A session's **sandbox** is its tool execution environment and persistent workspace, after the reference's `sandbox/` and
`docs/sandboxes.md`: files one turn writes are there for the next turns of the session. There is no sandbox service: the session
object keeps the provider's ref in its state, and its turns run one at a time, so no lease is needed.

```js
import { defineAgentRunner, localFolderProvider } from '@empyria/restate/harness'

export const Agents = defineAgentRunner({
	name: 'Agents',
	llm: readLlmEnv(),
	sandbox: localFolderProvider({ root: '/var/lib/agents' }), // <root>/<agent>/<session key>
})
// curl :8080/Agents/<session>/configure --json '{"sandbox":{"files":"write","commands":true}}'
```

- **Lifecycle.** The first sandbox tool of a turn resumes the stored sandbox or provisions one (tools running alongside share
  that one acquisition); the turn **always suspends** it when it ends, failures and cancellation included; `reset` destroys it
  with its files (after any running turn). A turn that uses no sandbox tool does not touch it.
- **Tools.** A spec grants them with `sandbox: {files: 'read' | 'write', commands: true}`: `list_files`, `read_file`,
  `write_file` (64 KB), `run_command` (one foreground command, never retried: a transport error may come after it ran). Text
  returned is cut at 12 KB with a note. A provider error or a path outside the workspace reaches the model as `sandbox_error`.
  With `defineHarnessAgent`, pass `sandbox: provider` and build the tools from the turn's handle:
  `agent: (input, { sandbox }) => ({ model, tools: sandboxTools(sandbox, { files: 'read' }) })`.
- **Providers.** `{name, provision, suspend, resume, destroy, connect}`: each lifecycle call and each client method runs in its
  own journaled `run` with that run's `AbortSignal`; `connect` is synchronous and builds a client around the ref; the ref
  (`{provider: name, …}`, small JSON) is the only provider data Restate stores. Operations must be safe to retry.
  `sandboxProviders({local, nomad}, 'local')` makes new sandboxes with the default and keeps every existing ref on the provider
  that made it.
- **`localFolderProvider` is not a security boundary.** Commands run as the service's user and can read what it can; they get a
  minimal environment (`PATH`, `LANG`, `HOME` = the workspace, `TERM=dumb`), never the service's, so no API key or token is read
  into the model's context or the journal. For development and trusted work.
- **Adding a container provider** (Docker, Nomad: one container per turn over a volume per session): `provision` creates the
  volume (named deterministically from agent and key, so a retry finds it) and returns `{provider, volume, container: null}`;
  `resume` starts a container on the volume (reusing one the ref names only if it still runs) and returns the ref with it;
  `suspend` stops it and returns the ref without it; `destroy` removes both; `connect` wraps the runtime's exec and file API,
  keeping paths inside the workspace. Keep credentials out of the ref.

What it does not do: running a skill's scripts by itself (a spec with `commands` can run them in the sandbox). `bun run test:live` runs every helper against a real Restate server with scripted models and a minimal
MCP server ([test/harness/harness.live.js](./test/harness/harness.live.js)).

### Recurring jobs

`cronJob` (a virtual object, registered as `CronJob`) runs a target handler on a cron schedule: each run sends the target,
then schedules the next one from the current time, so a restart or an outage never causes a backlog of runs. Register
`cronJob` on your endpoint, then create jobs with either:

- `cronJobInitiator.create(request)`: a new job with a random ID each call (good for jobs created by users);
- `ensureCronJob({restateURL, id, name?, cronExpression, service, method, key?, payload?})`: **idempotent, for code that
  starts with the application.** The job has the stable `id` you give it, so calling it on every start never adds a second
  job: the same request changes nothing, and a changed request (another schedule, target or payload) replaces the pending
  run under the same ID. Call it once the endpoint has registered, e.g. from `setupRestate`'s `registrationCallbackFn`.
- `getCronJob({restateURL, id, name?})`: the job's request and next run, or `null` when it does not exist;
- `cancelCronJob({restateURL, id, name?})`: cancels the pending run, clears the job and **reads it back**: it resolves only
  when the job is really gone, and throws otherwise. Safe to repeat, and for a job that never existed.

`name` is the cron object to talk to, `CronJob` when left out.

Every handler of the cron object and the initiator publishes its input and output JSON Schema and a description
(`CRON_JOB_REQUEST_SCHEMA`, `CRON_JOB_INFO_SCHEMA`, `null` for none). These are published, not enforced: the job's own
request check is unchanged.

**A cron object of your own.** `cronJob` is `defineCronJob()`. Call the factory yourself to register the object under
another name or with other Restate options:

```js
import { defineCronJob, defineCronJobInitiator, ensureCronJob } from '@empyria/restate'

const reportCron = defineCronJob({
	name: 'ReportCron', // default 'CronJob'
	options: { inactivityTimeout: 60_000 }, // Restate object options, merged over { retryPolicy: RETRY_FOREVER }
	jobStateName: 'report-job', // state key, default 'empyria-job-state'
})
const reportCronInitiator = defineCronJobInitiator({
	name: 'ReportCronInitiator',
	cronJob: reportCron,
})

// register reportCron (and reportCronInitiator) on the endpoint, then:
await ensureCronJob({
	restateURL,
	name: 'ReportCron',
	id: 'reports:refresh',
	cronExpression,
	service,
	method,
})
```

The never-give-up retry policy (`RETRY_FOREVER`) stays unless `options.retryPolicy` replaces it. Each cron object
schedules its runs on itself, so several may share an endpoint. A job lives on the object it was created on: `name` in
`ensureCronJob`/`getCronJob`/`cancelCronJob` must be that object's name, and renaming an object does not move its jobs.

Cron expressions are `croner` patterns (five fields, or six with seconds for tests). The target handler is sent the
`payload` as its input, or no input when there is none.

**Time zone.** A request may name `timezone`, an IANA name (`Europe/Zurich`): the expression's hours are then on that clock,
daylight saving included, so `0 6 * * *` runs at 06:00 in Zurich in winter and in summer. Without it they are on the
machine's clock, which in a container is usually UTC. A zone the runtime does not know is refused (a terminal 400). The zone
is part of the request: `ensure` with another zone replaces the job's schedule, as another expression does.

### Serving and registering an endpoint

`setupRestate({ restateAdminURL, serviceURL: 'https://agent-service.internal:9080', services })` takes one complete URL, the
address Restate reaches the endpoint at. It is registered as given and the endpoint listens on its port (80 or 443 when
the URL has none or states the scheme's default), so the scheme is required (there is no separate host or port option);
pass `port` when the endpoint listens on another port than the one in the URL (a container behind a Service or proxy). The
health endpoint listens on the port after that unless `healthPort` is set.

It serves, registers the deployment, and deletes it again on SIGINT/SIGTERM. Invocations in flight are
pinned to their deployment, so deleting it strands them: a restarted process cannot finish them and they can only be
killed. For a process restarted at the same address, pass `keepDeploymentOnShutdown: true` and `forceRegistration: true`:
Restate keeps the deployment ID when the same address registers again (checked against Restate 1.7), running
invocations resume on the new process, and `force` updates the services and handlers in place (a plain
re-registration keeps the old handler list). Only compatible changes are safe this way: an invocation of a removed or
renamed handler cannot resume.

To serve without registering: when something else owns registration (a supervisor that registers a process's address once and restarts the process), use
`serveEndpoint({port, services})` instead: it only serves. Invocations already running on a deployment are pinned to its
address, so the deployment must survive the process stopping and come back at the same address.

### Health

`serveEndpoint` and `setupRestate` serve the endpoint's health over HTTP/1.1 on a port of its own (the Restate endpoint
speaks HTTP/2 only, which Nomad's checks and most load balancers' cannot): `healthPort`, else `HEALTH_PORT`, else the
endpoint's port + 1. A port that was asked for must be free or the start fails; a derived one that is taken is logged and
the endpoint serves without health.

| Path                | 200 when                                                                                  | For                             |
| ------------------- | ----------------------------------------------------------------------------------------- | ------------------------------- |
| `/health/liveness`  | the process answers                                                                       | restarting a process that hangs |
| `/health/readiness` | started, not stopping, registered (`setupRestate`), and `healthCheck` does not say `fail` | taking a copy out of rotation   |
| `/health`           | as readiness                                                                              | people, simple probes           |

Otherwise 503. The status code is the answer; the body is a small JSON for people:
`{ "status": "ok" | "unavailable", "reason"?, "check"?: { "status", "checks"?, "output"? } }` (and the deployment and services
for `setupRestate`).

What only the service knows, it says in `healthCheck`: can it do its job right now (its database, its model provider, its
queue).

```js
serveEndpoint({
	port,
	services,
	healthCheck: async ({ signal }) => {
		const ok = await db.ping({ signal })
		return { status: ok ? 'pass' : 'fail', checks: { mongo: { status: ok ? 'pass' : 'fail' } } }
	},
})
```

- It is called in the background every `healthCheckIntervalMs` (5 s), never per probe, so a probe costs nothing and a slow
  check never makes one time out.
- `pass` and `warn` are ready, `fail` is not. A throw, an answer without one of those, or no answer within
  `healthCheckTimeoutMs` (2 s) is `fail`; `signal` (an `AbortSignal`) is aborted then, so pass it to what the check waits on.
  A result older than three intervals is not trusted.
- It never touches liveness: a dependency that is down takes every copy out of rotation, it does not restart them all.
- Without it the endpoint is ready once it listens.
- Every change of readiness is logged and, when tracing is on, is a span `health.change` (ERROR when not ready), with the
  status, reason and check status as attributes, never the output text.
- When metrics are on (the same OTLP endpoint, see [Tracing](#tracing)), readiness is also the gauge `health.ready`: 1 ready,
  0 not, collected every `OTEL_METRIC_EXPORT_INTERVAL` (15 s). Who reports is the resource (`OTEL_SERVICE_NAME`); an alert
  watches this.

`setupRestate`'s `healthCheckFn(req, res, state)` still takes over the whole health port when given (and `healthCheck` is
not used then). Before this, its liveness was 503 until the deployment registered; it is now 200 whenever the process
answers.

### Protecting an endpoint

A Restate service is an HTTP/2 server that Restate calls, so anything that can reach its address can call it too. Two
settings close that. Neither puts a token inside a handler. Together they are the recommended minimum for every service:
request identity with `RESTATE_IDENTITY_REQUIRED=true` on every endpoint, and `private: true` on every service that is
only a step of a workflow. Request identity is a signature, not encryption: it proves who calls, it does not hide content.

**Request identity (who may call the endpoint).** Restate signs every request it sends, discovery included. Give the
endpoint the public key and it answers 401 to everything else:

```bash
RESTATE_IDENTITY_KEYS=publickeyv1_...   # one or more, separated by commas or whitespace
RESTATE_IDENTITY_REQUIRED=true          # refuse to start without a key
```

or `serveEndpoint({ port, services, identityKeys: ['publickeyv1_...'], requireIdentity: true })`; `setupRestate` takes the
same two options, and an option wins over its variable. Set `RESTATE_IDENTITY_REQUIRED=true` wherever the endpoint must be
protected: without it a missing key only means the SDK's warning and an open endpoint. A value that is not a v1 public key
is refused at startup. The Restate server signs once it has a private key (`request-identity-private-key-pem-file`, or
`RESTATE_REQUEST_IDENTITY_PRIVATE_KEY_PEM_FILE`: an ed25519 key in PKCS#8 PEM) and logs the matching public key at startup.
A signature is bound to the path it was made for.

**Private services (what may be started from outside).** `private: true` on a definition keeps it off Restate's ingress:
only other services can call it.

```js
const riskAssessment = defineService({
	name: 'RiskAssessment',
	private: true,
	handlers: { assess },
})
const onboarding = defineWorkflow({ name: 'Onboarding', handlers: { run } }) // the one way in
```

Use it for the steps of a workflow that must not be run on their own. It needs Restate 1.4 or newer. The signature says
"Restate called"; it does not say who asked Restate, so the ingress itself still belongs behind a gateway or a private
network.

### Tracing

OpenTelemetry tracing needs nothing in a service, and is off unless the environment asks for it:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318   # on: OTLP/HTTP, traces to <endpoint>/v1/traces, metrics to <endpoint>/v1/metrics
OTEL_METRIC_EXPORT_INTERVAL=15000                   # how often metrics are sent, in ms
OTEL_SERVICE_NAME=HelloService_v1                   # who reports (and OTEL_RESOURCE_ATTRIBUTES for version, revision, ...)
OTEL_SDK_DISABLED=true                              # off, whatever else is set
```

When it is on, every definition made with `defineService`/`defineWorkflow`/`defineObject`/`defineAgent` gets Restate's
`openTelemetryHook` (`@restatedev/restate-sdk-opentelemetry`): a span per handler attempt and per executed `ctx.run`,
under the trace Restate passes in, so Restate's spans and the service's are one trace. `serveEndpoint` and `setupRestate`
start the exporter and flush it on shutdown. Agents add OpenTelemetry's GenAI attributes to each model step (model, token
counts, finish reason) and the tool name to each tool's span; a validation failure is an event with the side. Never
prompt, reply or payload text.

Metrics go to the same collector: `serveEndpoint` and `setupRestate` register a meter provider and report the endpoint's
readiness as `health.ready` (see [Health](#health)).

A crash is reported before the process goes: with telemetry on, `serveEndpoint` and `setupRestate` install `reportCrashes`.
An error nobody caught or a rejection nobody handled becomes a span `process crashed` in the error state, with the
exception's type, message and stack (`process.crash` says which of the two); the spans and metrics still buffered are sent
(at most 2 s), the error is written to stderr as before, and the process exits with 1, as it would have.

When it is off (no endpoint), nothing is added or registered: services behave exactly as before. One service can stay
out while the rest is traced: `defineService({ name, handlers, tracing: false })` (the same for `defineAgent`).

### Shaping an agent

`defineAgent` options beyond the basics:

| Option                   | Does                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools` as a function    | `tools: (input) => ({...})` builds the tools from the validated request, for tools that depend on it. It runs outside any `ctx.run` on every execution and replay, so it must be pure. An invalid map fails that request terminally (500).                                                                                                                            |
| `output` as a function   | `output: (input) => schema \| undefined` chooses the answer's JSON Schema per request (same rules as `tools`: pure, no I/O); `undefined` means a free-text answer for that request. With any `output`, the model's answer is checked against the schema: a wrong one is handed back to the model to correct, and a model that never gets it right ends at `maxSteps`. |
| `respond(result, input)` | Shapes what `ask` returns from the loop result `{text, output?, steps, totalTokens, trace}`. Pair it with `responseSchema`, which validates the shaped value before Restate records it.                                                                                                                                                                               |
| `label(input)`           | A terminal failure then reads `[label] message`, so a failed run says what it was working on. Code and metadata are kept; cancellations, timeouts and retryable errors are untouched.                                                                                                                                                                                 |
| `limits.maxInputBytes`   | Largest request (JSON bytes, default 64 KB); a larger one is refused terminally (413).                                                                                                                                                                                                                                                                                |

**Keying block tools.** A block tool calls another Restate building block. Its `key(args, meta)` and `input(args, meta)`
hooks decide the target key and the parameter from the model's arguments and a per-call idempotency key
(`meta.idempotencyKey`, unique for every tool call). A key that is the same for several calls (e.g. `lock:<resource>`)
makes a virtual object run those calls one at a time and queue the rest durably; a key built from the idempotency key
makes every call independent. `input` adds what the model must not control, such as the caller or the allowed folder.
Both hooks must not throw: validate before the run, not inside them.

**Size caps on tool calls.** Tool arguments and results are journaled and replayed, so each tool has
`maxInputBytes` (default 16 KB) and `maxOutputBytes` (default 32 KB). Oversized arguments are not run and
the model is told why; an oversized result is replaced by an error the model sees. For an `execute` tool the
check happens inside its own `ctx.run`, so the big value is never recorded.

**What a run records.** Each `llm-step-N` journals a small `meta` (`model`, `finishReason`, `inputTokens`,
`outputTokens`, `durationMs`), never the prompt or the reply. The loop returns the same facts as `trace`
(one entry per step with the tool names asked for) and logs one `ctx.console` line per step, which stays
silent on replay.

**Configuration.** `readLlmEnv(process.env)` returns `{LLM_BASE_URL, LLM_API_KEY?, MODEL_ID}` and fails with a
terminal 500 that names the missing setting and never prints a value.

**Testing agents.** `@empyria/restate/testing` exports `fakeCtx` (a journaling `run`, `genericCall`,
`awakeable`, state and a capturing `console`) and the model-result helpers `textResult`, `toolCallResult`
and `sequence`, without loading the AI SDK.

Error policy: a tool that fails terminally (rejected or timed-out approval, a callee's
`TerminalError`, an execute tool out of retries) goes back to the model as an error result,
so the agent can adapt. Transient errors are left to Restate to retry, and cancellation
always propagates.

There is no official Restate Admin API client (verified directly against the published
`@restatedev/restate-sdk`/`-clients` packages) — `lib/Admin.js` is a hand-written wrapper kept
in sync with the live Admin API's OpenAPI spec (`<admin-url>/openapi`) by hand.

Every exported function is documented with JSDoc directly in its source file — hovering
a function in VSCode or Zed shows its parameters and return type without any extra
tooling, since both editors read JSDoc from plain `.js` files automatically.

Tests live under [test/](./test/), one file per module, separate from the sources. They
mock `fetch` and the Restate SDK client rather than requiring a live server — the one
exception is `setupRestate`, which binds real ports and installs process signal handlers
and is deliberately left untested (see [AGENTS.md](./AGENTS.md)).

## Scripts

```bash
bun run format       # check formatting (oxfmt)
bun run format:fix   # apply formatting
bun run lint         # lint (oxlint)
bun run lint:fix     # lint and fix
bun run test         # run tests with coverage
bun run test:live    # the harness helpers against a real Restate server (binds ports)
```

## License

MIT © Imre Fazekas
