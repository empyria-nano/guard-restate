# AGENTS.md

Restate.dev helpers for **Empyria**, a nanoservice framework built primarily on Bun:
an Admin API client, a dynamic-dispatch service, cron-driven workflow scheduling, and
schema validation for workflow handlers.

Targets Restate server `1.8.x` and `@restatedev/restate-sdk` `1.19.x` (pinned in `package.json`; 1.19.0 verified live on server 1.8.1) —
check both when touching version pins; the SDK's own version numbering runs well ahead of the
server's, so "latest" is not the right default here.

## Runtime

- Requires Bun `>=1.4.0` or Node.js `>=26`, inherited from `@empyria/classification`'s use
  of native `Temporal`. Both `@empyria/classification` and `@empyria/common` are **git
  dependencies** — this package only sees their pushed commits, not local working-tree changes
  in sibling repos.
- Plain ESM, no TypeScript, no build step. The original `admin.ts`/`admin.types.ts`/`Caller.ts`
  (and the `generateTypes.sh` script that regenerated `admin.types.ts` from a live server's
  `/openapi` spec) have been removed — `lib/Admin.js`/`lib/Caller.js` are the canonical,
  hand-converted, tested equivalents. There is no generated-types workflow left in this repo;
  if the Admin API needs re-syncing, diff `lib/Admin.js`'s assumptions against a live server's
  `<admin-url>/openapi` by hand.
- Relative imports must include explicit `.js` extensions — Bun tolerates missing ones, Node's
  ESM resolver doesn't.

## Agent entry point (`lib/agent/`)

`lib/agent/` (merged in from the former `@empyria/restate-llm`) is exported only through
`@empyria/restate/agent` ([agent.js](./agent.js)), never from [index.js](./index.js). The AI
SDK packages (`ai`, `@ai-sdk/*`) are **optional** peer dependencies (and devDependencies for
the tests): a consumer that only uses Admin/Cron/Pubsub must be able to import the package
root without them installed. Never import `lib/agent/` from a root-exported module.

Agent tests use `fakeCtx` from `lib/testing/Fakes.js` (exported as `@empyria/restate/testing`; `test/agent/fakes.js` re-exports it), which mimics the journal's JSON round trip
and a bounded `ctx.run` turning an exhausted retry into a `TerminalError` — keep it in step
with the real SDK behaviour when touching either.

## Harness entry point (`lib/harness/`)

`lib/harness/` wraps `@restatedev/harness` and is exported only through `@empyria/restate/harness` ([harness.js](./harness.js)),
never from [index.js](./index.js) or `agent.js`. `@restatedev/harness`, `@restatedev/restate-sdk-gen` and `zod` are **optional**
peer dependencies (and devDependencies for the tests), like the AI SDK for `lib/agent/`.

- **Bun.** `@restatedev/harness` 0.4 does not import under Bun: `code-mode/guest.js` reads `variant.default` of a CommonJS module
  in a top-level `await`, and Bun (honouring `__esModule`) hands over `exports.default` itself. `lib/harness/BunCompat.js`
  `require`s the same module first and gives the variant a self-referencing `default`. It must stay **synchronous** (with a
  top-level `await`, Bun evaluated the harness before it finished) and must be `harness.js`'s **first** import; nothing in
  `lib/harness/` may be imported from elsewhere ahead of it. Re-check when bumping the harness, and drop it once fixed upstream.
- **Hosting.** Harness operations run inside our ordinary async handlers through `execute(ctx, gen(...))` of
  `@restatedev/restate-sdk-gen`, so `defineService`/`defineObject`/`withValidation` are unchanged. Shared handlers publish their
  schemas through their own options (`shared()` in `Agent.js`).
- **The zod adapter (`Schema.js`).** The harness only calls `z.toJSONSchema` and `safeParse`. `schema()` carries our JSON Schema
  as metadata and validates in a refinement. `.meta()` must be the **last** call: a refinement returns a copy without the
  metadata. A transform is not an option: the harness converts an agent's `output` without `io: 'input'`. zod's metadata
  registry is shared by every zod copy in the process (the harness had its own 4.6.7 next to ours): keep it that way when bumping.
- **Verified on a live 1.8.1 server** (`bun run test:live`): state an exclusive handler sets is visible to shared handlers
  during the turn (`status` relies on it); steering taken mid-run reaches the model as a runtime note (JSON with the message),
  one requeued as a turn as a plain user message; an interrupt ends the run
  `interrupted` with its reason; MCP and discovered tools come `deferred` from the harness, our wrappers make them visible;
  a discovered handler's arguments are `{input}` (plus `key` for objects); an external conversation store gets keys under
  `<service>/<key>/` only and `history` reads it back; a typed skill's sub-agent runs only for valid input and gets the skill as
  instructions; `maxOutputTokens` from `modelLimits` reaches the model request; a `genHandler` object keeps sdk-gen `state()`.
- **`person.settled`** is sent (one-way) after a request ends, answered or timed out, never on cancel or interrupt: a board
  moves its card back from "Needs input" there whoever answered, and decides what an unanswered request means (fluamus ends
  the run, as for its OpenCode runs). Sent only on those two outcomes, not from the `finally`.
- The session object's `turn` clears the pending requests in a `finally`, so a stopped or failed turn leaves none behind. `answer`
  resolves only a request that is pending and of the right kind; the harness's own approval signal has neither check nor timeout.
- `withValidation(..., {tool})` publishes handler metadata `restate.dev/agent`, which is how the harness's discovery finds tools.
- **Defaults.** `HARNESS_AGENT_DEFAULTS` (code mode off, `maxSteps: 30`) goes under every agent's own options, `skillTool`'s
  sub-agents included. Model limits are not a default: the harness assumes a 200,000-token window, so agents spread
  `harnessModelOptions(env, {limit})` (`{context, output}` as fluamus' `llm-endpoints.json` keeps them, else
  `MODEL_CONTEXT_WINDOW` / `MODEL_OUTPUT_TOKENS` from `process.env`, since `readLlmEnv` keeps only three keys).
- **An agent's `output` and its tools.** `harnessModel` tells the model the answer schema in the instructions
  (`outputInInstructions`) and sends `response_format` only when the request has no tools. `createOpenAICompatible` drops the
  schema (it sends a bare `json_object`), and an endpoint may drop the tools when both come together, which made agents answer
  without their skills or plan. The harness still checks every answer. A `createModel` of your own that does not go through
  `harnessModel` needs the wrapper too.
- **`history` with a store of its own** calls `conversation(null)`: it has no request. `externalConversation` scopes its keys by
  the handler's own service and key (`handlerRequest()`), so it finds the session either way; a backend without `page` shows none.
- **`skillTool`** wraps the harness's `agentTool` and calls its `execute` with `{task}` built from the typed input. Keep it
  that way: `agentTool` counts the sub-agent's usage in the parent's, forwards progress and approvals, and refuses a fork, all
  through internals that a copy would lose. The skill's files are read in one journaled `run` per turn.
- **Generator handlers.** `withValidation` and `withContracts` (so every definer) refuse a `function*`: Restate would record
  the iterator it returns. `genHandler` (harness entry, since it needs sdk-gen) bridges it through `execute(ctx, gen(...))`;
  the generator must not touch `ctx`, sdk-gen owns the journal there.
- **Never read `handlerRequest().key` directly**: it throws in a service ("this handler type doesn't support key()"). Use
  `requestKey()` (Handler.js), which answers `undefined` there. It bit the stateless agent runner: inside a harness hook a
  `TerminalError` does not fail the run, it reaches the model as a note, so the guard was never called and the answer was
  rejected on every step until `maxSteps`.
- **Errors inside hooks.** The harness turns a `TerminalError` thrown in `afterRun` into a note for the model, and one in
  `beforeTool`/`afterTool` into the call's error result (`guardrail_failed`; the original result is dropped, so a failing
  redaction fails closed). Only `AgentTerminalError` (and plain errors, which Restate retries) end the run: that is why
  `onError`/`onReject: 'fail'` throw `AgentTerminalError`.

## Session agents: controller and turns (`Agent.js`, `Controller.js`)

After the harness's reference architecture (`agent/turns.ts`, `session/service.ts`). Keep these true:

- **Two objects per session.** The controller (`name`) decides; the session object (`<name>Turns`, private) runs turns and
  holds the conversation, the requests, the plan and the approved tools (so `Person.js` and `Plan.js` write where the turn
  runs). The controller forwards `answer`, `history` and part of `status` to the session object's shared handlers.
- **The controller's exclusive handlers are short**: they start (one-way send), queue, signal, never wait. `ask` is shared and
  waits on an awakeable that `turnEnded` resolves; it gets there through the private exclusive `enqueue`.
- **Every exit of a turn reports** `turnEnded` (one-way), including a terminal failure while setting up and cancellation
  (reported `interrupted`, then rethrown). A retryable error is rethrown without a report, so Restate retries the turn.
  `turnEnded` for a turn that is not the running one is ignored (a reset session, a late duplicate).
- **Steering is never lost**: each message gets an id, the signal value is `{message, data: {id}}`, the turn collects the ids
  from the `steering` progress events (`steeringTracker`) and reports them as `consumedSteering`; the others go to the front
  of the queue. Limits: `MAX_QUEUED` and `MAX_STEERING` (32), a 429 beyond.
- **`steering` policy** (`whenIdle: 'refuse'`, `missed: 'report'`) is the opt-out for hosts that own their turns: then no turn is
  ever started by steering, and missed steering reaches the waiting `ask` as `missedSteering`. Defaults stay the reference's.
- **`turnInput` runs at start, not at enqueue**, in the controller; its value is the turn's recorded request. The runner
  passes the spec through it, so the spec stays part of the recorded input.
- `defineHarnessAgent` returns the controller with the session object attached (`attachCompanions`, a non-enumerable
  symbol); `endpointOptions` expands them (`withCompanions`), so `serveEndpoint`/`setupRestate` serve both. Anything calling
  `restate.createEndpointHandler` itself must pass `withCompanions(services)` (the live test does).

## Retention (`Retention.js`)

Per-handler journal and idempotency retention, after the reference's `retention.ts`: `SESSION_RETENTION` (by object,
`controller` and `turns`, then handler) and `SERVICE_RETENTION`. They are handler options, so they win over a definition's own
`journalRetention`; that is why the agent's `journalRetention` is also put on the handler that runs the turn (it always meant a
finished turn's journal). `retention` overrides field by field; `false` drops the defaults. A controller extra handler made
with `withValidation` (a runner's `configure`) is wrapped as an exclusive handler to carry them (`withRetention`); one wrapped
already (`spec`) passes its own options. Restate 1.8.1 accepts `journalRetention: 0` at registration (the live test registers it).

## Sandbox (`Sandbox.js`, `SandboxTools.js`)

After the reference's `sandbox/` and `docs/sandboxes.md`. Keep these true:

- **The ref is the only provider data in Restate** (`SANDBOX_KEY` in the session object's state, `{provider, …}`); clients and
  credentials never go there. Every lifecycle call and every client method is its own `run` with that run's `AbortSignal`.
- **Acquisition is inline in the first tool, not a spawned task** (an sdk-gen interrupt would cascade to it); waiters share a
  `channel`, an interrupted or failed owner hands over to the next waiter, nothing is cached on failure.
- **Release in the turn's `finally`**, after the agent's `close`, however the turn ends; a handle released once refuses to
  acquire again. `reset` of the session object destroys the sandbox before clearing state; it runs after any turn (exclusive).
- `run_command` has `maxAttempts: 1`; reads, listings and whole-file writes retry three times. Text results are clipped to
  `MAX_SANDBOX_TEXT_BYTES` inside the step, so the journal never holds more (the journal rule of `Tools.js`).
- Sandbox needs session memory: `defineHarnessAgent` and `defineAgentRunner` refuse it for `memory: 'none'`. A spec's grant
  without a runner sandbox is a `specProblems` line.
- `localFolderProvider` passes commands a minimal environment, never `process.env`: keep it that way.
- Verified live: two sandbox tools in one batch provision once (their results come in finishing order), a later turn resumes,
  `reset` destroys. Release on cancellation is not covered by a live test.

## Agent runner and guardrails (`Runner.js`, `AgentSpec.js`, `Guardrails.js`)

Design and decisions: [docs/agent-guardrails.md](./docs/agent-guardrails.md). Keep these true:

- **The runner decides, the spec picks.** Models, skill store, context, MCP servers (and their claims schema and header),
  service and guard allowlists, patterns: all set in `defineAgentRunner`, read once when it is defined. A spec naming
  anything else is refused by `specProblems` with every problem at once; nothing is skipped, nothing connects first.
- **No regular expressions from a spec.** Matchers are anchored globs (at most 8 wildcards), literal substrings, or names in
  the runner's pattern catalogue (`RegExp` with `g`, checked by `checkPatterns`). `redact` takes only a named pattern, so its
  marker says `[redacted:<name>]`. Matching uses `String#search` so a shared global RegExp keeps no `lastIndex` state.
- **Guards fail closed.** `onError` and `onReject` have no `allow`. A guard is called only if it is on the runner's allowlist
  and its handler carries `restate.dev/guard` (checked through the Admin API, journaled, at `configure` and every turn).
- **Tool entries keep `permissions` semantics**: among `allow`/`deny`/`ask` the last match decides; guard entries on `tool`
  then run in order, for an allowed call only. A spec's `permissions` are turned into such entries (`permissionEntries`).
- **The spec is part of the recorded input or state**, so rules decide the same on replay; only a deployment changes a rule.
- `createModel` replaces `llm` (another provider; the live test's scripted model).
- **`mcp` as a function of the spec** is for hosts whose headers depend on the run. It runs inside `agentOptionsFor` as one
  journaled `run` per turn (so its headers, a token included, are in the journal, as OpenCode's run config is), only when the
  spec names servers; it must answer every named server, and `specProblems` leaves `mcp`/`mcpClaims` checks to it. `host` in
  the spec is for the runner's functions only: never put it in instructions, tool context or guard input.
- `inactivityTimeout`, `abortTimeout` and `journalRetention` pass through `defineAgentRunner` and `defineHarnessAgent` to the
  definition's options. A runner whose waiting turns must keep a flow-control slot sets `inactivityTimeout` past its longest wait.

## Keep this package generic

Only things that are generic to Restate or to LLM agents belong here. Anything specific to one
consumer (its folder layout, its service names, its prompts, its UI) stays in that consumer. A consumer
that finds itself writing a generic helper should add it here with tests, release it, then bump its pin.

Journal discipline is enforced by the library, not left to each agent: step metadata is small numbers
only (never prompt or reply text), and tool arguments/results have byte caps (`Tools.js`). Keep both
true when touching `Loop.js` or `Tools.js`.

Block tools take `key(args, meta)` and `input(args, meta)` hooks (`meta.idempotencyKey` is unique per tool call); both must be
total, because an exception there is a non-terminal error that Restate would retry forever.

`defineAgent`'s `tools` may be a function of the request; it is evaluated outside `ctx.run` on every
replay, so it must stay pure. `test/agent/fakes.js`'s result helpers use the AI SDK's v4 result shape
(`finishReason: {unified, raw}`); the older plain-string form makes `generateText` report no finish reason.

## No official Admin API client

Verified directly against the published `@restatedev/restate-sdk`/`-clients` package
internals (both the line this repo targets and the latest available at the time):
zero Admin API exports. Only the ingress/invocation client and the service-authoring API
(`restate.service`/`object`/`workflow`) are official. `lib/Admin.js` fetches the Admin API's
REST endpoints directly — that's not a stopgap, it's the only way to do this today.

## Testing Restate service/object definitions

`restate.service({...})`/`restate.object({...})` do **not** return your handler functions
under `.handlers` — that property doesn't exist on the returned definition. The raw handler
functions are reachable at `.service` (for `restate.service`) or `.object` (for
`restate.object`), e.g. `cronJob.object.initiate(mockCtx, request)`. See `test/Cron.test.js`.

`@restatedev/restate-sdk-clients`'s `clients` export (re-exported from `lib/Admin.js`) is a
live ESM namespace binding — you cannot reassign `clients.connect` directly (`TypeError:
Attempted to assign to readonly property`). Use `mock.module('@restatedev/restate-sdk-clients',
() => ({...}))` instead, and capture the _real_ `connect` function once at module load (before
any mocking) if you need to restore it — reading it back off the live `clients` binding later
may observe an already-mocked value. See `test/Admin.test.js`.

`setupRestate`'s shutdown decision is `shouldDeleteOnShutdown` (unit tested); `keepDeploymentOnShutdown` and
`forceRegistration` exist because invocations are pinned to their deployment: Restate 1.7 keeps the deployment ID when the
same address registers again, but only `force: true` updates its handler list. Check both against a live server when
touching them.

`setupRestate` takes ONE complete `serviceURL` (scheme and explicit port included): it is registered as given and the
endpoint listens on its port. There is deliberately no `host` or `port` option — never assemble a URL from parts, the
scheme and any mapping are the caller's to state. `parseServiceURL` validates it (unit tested).
`createRestateAdmin().setupRestate` must forward every option to `setupRestate` — it once dropped
`keepDeploymentOnShutdown`/`forceRegistration`/`registrationCallbackFn`.

`setupRestate` (in `lib/Admin.js`) is not unit tested: it binds real HTTP/2 + health-check
ports, installs process-wide `SIGTERM`/`SIGINT` handlers, and its returned `forceClose` calls
`process.exit()` — none of which are safe to exercise in-process in a test run.

## Every call has a time limit

Every `fetch` in `lib/Admin.js` passes `signal: AbortSignal.timeout(timeoutMs)`, so a Restate that accepts a connection and never
answers fails the call instead of holding it for ever. Defaults: `REQUEST_TIMEOUT_MS` (10 s) for the admin API, one-way sends and
output reads; `CALL_TIMEOUT_MS` (30 s) for `sendMessage` (it waits for the handler's answer) and `registerDeployment` (Restate
calls the service back); `WAIT_TIMEOUT_MS` (10 min) for `waitForInvocation` and `pollInvocation` (which also has an overall
deadline). Each function takes `timeoutMs`. Inside a handler a timeout is an ordinary error, which Restate retries: this matters
most in a service whose `inactivityTimeout` is long (Restate's own abort then comes late or never). A new call gets a limit too.

## Flow control (`setLimitRules`)

`setLimitRules` upserts Restate's rule book (`PUT /limits/rules`, atomic, idempotent: the same rules keep their version), and
`isLimitKeyPart` says whether a value can be a scope or a limit-key level as it is (`[a-zA-Z0-9_.-]`, 1 to 36). Verified on a live
1.8.1 server, and the reason the doc comment says so: **an invocation holds its concurrency slot only while it runs**. One that
waits is suspended after the service's `inactivityTimeout` (1 minute by default) and its slot goes to the next one; when its
wait ends it queues again (`ready`) until a slot frees. A service whose waiting invocations must keep their slot (a lock held
across a wait) sets `inactivityTimeout` longer than its longest wait; such an invocation then also keeps its slot across a
restart of the service (it is replayed back to its wait).

## Cron jobs

`CronJob.ensure` is the idempotent entry point (`ensureCronJob` is its ingress client). Never make a boot-time scheduler
with `CronJobInitiator.create`: it generates a new random job ID on every call, so each restart would add another copy.
`ensure` compares the normalised request (`cronExpression`, `service`, `method`, `key`, `payload`) and only reschedules
when it changed. A change here must keep `initiate`, `execute` and `cancel` behaving as before.

**A job is a chain, and `ensure` heals a broken one.** Each `execute` sends the next `execute` to itself with a delay and stores
its id and time. Durable, so a restart loses nothing; but if that one pending `execute` is killed, cancelled or purged (an
operator in the UI or CLI), nothing sends another, while the stored state still names it. So `ensure` takes a job whose next run
is more than `staleAfterMs` in the past (default `STALE_AFTER_MS`, a minute; per instance through `defineCronJob`) for dead:
it cancels the stale id (harmless when it is gone, and it stops a late one from running twice) and schedules again. A job
whose time cannot be read (no `next_execution_at` and no parsable `next_execution_time`) is left alone. `ensure` is cheap and
idempotent, so a consumer may call it as often as it likes (on every start, on every pass of a watcher) to keep its jobs alive.

The object and the initiator are made by factories: `defineCronJob({ name, options, jobStateName })` and
`defineCronJobInitiator({ name, cronJob })`. `cronJob` and `cronJobInitiator` are their default instances (`CronJob`,
`CronJobInitiator`) and must stay as they are: consumers register them and have jobs stored under those names.

- **The self-send targets the instance.** `scheduleNextExecution` is handed the definition it runs in and sends `execute`
  to that, never to the default `cronJob`: two cron objects on one endpoint must not cross.
- **Options are merged over `{ retryPolicy: RETRY_FOREVER }`**, so only an explicit `retryPolicy` removes the
  never-give-up policy (a paused invocation would hold the object's lock, see `RETRY_FOREVER`).
- **State key:** an instance's `jobStateName`, else the module-level `JOB_STATE_NAME` read on every call, so
  `setJobStateName` still works after the default instance was made.
- `ensureCronJob`/`getCronJob`/`cancelCronJob` take the object's `name` (default `CronJob`). `ensureCronJob` spreads the
  rest of its params into the request, so `name` is taken out first. Names are checked by `checkName` (a `TypeError`),
  since they become a path segment of the ingress URL.

## Published contracts (`withValidation` and `define*`)

A handler's input and output schemas are published to Restate, so a dashboard can read them from the Admin API (`GET
/services/<name>`: `input_json_schema`, `output_json_schema`, `documentation`) and generate a form. A service author does
nothing: `withValidation` keeps its schemas on the function it returns (`handlerContract`), and
`defineService`/`defineWorkflow`/`defineObject` make such a handler into the SDK handler with `new restate.serde.JsonSerde(schema)`
as its input and output (`withContracts` in `lib/Admin.js`). The same schema objects are enforced and published, so the two
cannot drift.

- **It describes; it does not enforce.** Checked against Restate 1.8.1: the server accepts `$schema` 2020-12 and refuses nothing
  because of a published schema, not even an extra field under `additionalProperties: false`. `withValidation` remains the check.
- **No handler changes kind.** `run` of a workflow is `WORKFLOW`, its other handlers `SHARED`, an object's `EXCLUSIVE`, a
  service's as for a plain function. `test/Contracts.test.js` pins this through the SDK's real discovery answer: changing a
  handler's kind would break workflows that are running.
- **What is left alone:** plain functions, handlers the author wrapped with `restate.handlers.*` (the SDK wraps a copy, so the
  contract is not on it; such a handler publishes through its own options), and every handler of a definition with its own
  `serde`, which may not speak JSON.
- `withValidation`'s fourth argument takes a `description`, published with the handler. A definition's own `description` and
  `metadata` are passed on as before; `metadata` values must be strings, so a schema does not go there.
- `withValidation` also takes the SDK's per-handler options (`HANDLER_OPTIONS`: `retryPolicy`, `inactivityTimeout`, `abortTimeout`,
  retention, `ingressPrivate`, `preemptable`, `asTerminalError`, `metadata`); they are kept on the contract and registered by
  `contractHandlerOptions`, which `withContracts` and the harness's `withRetention` both use. An unknown option is a `TypeError`,
  so a misspelt `retryPolicy` is not silently dropped. Wrapping a validated handler with `restate.handlers.*` by hand loses its
  schemas: pass the option to `withValidation` instead.
- `defineAgent` builds on `defineService`/`defineObject`, so its `ask` publishes too. The Cron definitions use `restate.object`
  directly and publish through each handler's own options (`CRON_JOB_REQUEST_SCHEMA`, `CRON_JOB_INFO_SCHEMA`, `null` for no
  input or output): published only, `normalizeRequest` stays the check, so their behaviour and error codes are unchanged.

## Tracing (`lib/Telemetry.js`)

OpenTelemetry tracing is optional and transparent: a service author does nothing. `withTracing` (used by
`defineService`/`defineWorkflow`/`defineObject`, so by `defineAgent`, and by the Cron definitions) adds `TRACING_HOOK` —
Restate's own `openTelemetryHook` from `@restatedev/restate-sdk-opentelemetry`, one instance — before the definition's own
hooks, **only when** the environment has an OTLP endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT` or `..._TRACES_ENDPOINT`, and not
`OTEL_SDK_DISABLED=true`) and the definition does not say `tracing: false`. Otherwise the definition is returned as it was
(without its `tracing` flag): no hook, nothing registered. `serveEndpoint` and `setupRestate` call `startTelemetry` (provider,
OTLP/HTTP exporter, resource from `OTEL_SERVICE_NAME`/`OTEL_RESOURCE_ATTRIBUTES`, AsyncLocalStorage context manager) and flush
on shutdown.

Metrics share the endpoint (`metricsEndpoint`: `..._METRICS_ENDPOINT`, else `<endpoint>/v1/metrics`): `startTelemetry` also
registers a `MeterProvider` with a periodic OTLP/HTTP reader (`OTEL_METRIC_EXPORT_INTERVAL`, default 15 s), and the endpoints
call `observeHealth(monitor)` right after it. The order matters: the metrics API has no proxy provider, so a meter taken
before the provider is registered stays a no-op. Tests pass `metricReader` (and/or `processor`): only what is passed starts.

Crashes: the endpoints call `reportCrashes()` when `startTelemetry().enabled`. It listens to `uncaughtException` and
`unhandledRejection` (once per process), records a `process crashed` error span with the exception, flushes, logs to stderr
and exits with 1. Adding such a listener takes the default exit away, so it must always end in `exit(1)`, whatever fails on
the way. Tests pass `{on, exit, log}`: never let a test install it on the real `process`.

Not through `defaultServiceOptions`: the SDK spreads a service's own `options` over the endpoint defaults, so a service with
hooks of its own would silently lose the tracing hook (`buildServiceComponent` in the SDK's `endpoint.js`).

`setSpanAttributes`/`addSpanEvent` are what library code uses (validation, the agent loop, tools): they do nothing without a
recording span and never throw. Keep the journal rule for spans too: attributes are small values (model, token counts, tool
names, the validation side), **never** prompt, reply, input or output text. The instrumentation scope (`TRACER_NAME`) is the
package name by OpenTelemetry convention; who reports is the resource (`OTEL_SERVICE_NAME`), set by whoever deploys.

The OpenTelemetry packages are pinned to the 3.x line (`@opentelemetry/*` 3.0.0, exporter 0.300.0, API 1.10.0). Move all of
them together: each SDK major accepts only its own API minor (`sdk-trace` 3.0 needs API 1.10.x), and `ncu` misses that. 3.0
replaced `sdk-trace-base` with `sdk-trace`, renamed `BasicTracerProvider` to `TracerProvider`, made the span processors take
`{ exporter }`, and stopped reading the `OTEL_BSP_*`, sampler and span-limit variables (none are used here). It also calls
span events deprecated: `addSpanEvent` (the `validation.failed` event) still works, but may need to become an attribute later.

## Health (`lib/Health.js`)

`serveEndpoint` and `setupRestate` serve `/health/liveness`, `/health/readiness` and `/health` over HTTP/1.1 on a port of
their own (`healthPort`, `HEALTH_PORT`, else port + 1). Keep these rules when touching it:

- **Liveness never depends on anything but the process answering.** Not on registration, not on the service's
  `healthCheck`: a shared dependency that is down must not make every copy restart in a loop. Readiness carries the rest.
- **The service's `healthCheck` runs in the background**, never per request, with a timeout that aborts its `signal`;
  probes only read the last result. A throw, a wrong answer, a timeout or a stale result is `fail`.
- **A derived health port that is taken is not fatal** (logged, the endpoint serves without health): a supervisor that hands
  out consecutive ports (the fluamus deployer) would otherwise see one revision kill the next. An explicit one must be free.
- Readiness changes are reported by `reportHealthChange` (log line and span `health.change`); never put the check's output
  text on the span.
- `defaultHealthCheck` and `healthCheckFn` stay for callers that use them.

## Protection (`lib/Security.js`)

Two settings, both delegated to Restate and the SDK; the library adds no check of its own inside a handler.

- **Request identity.** `serveEndpoint` and `setupRestate` build their endpoint options with `endpointOptions`, which calls
  `resolveIdentityKeys` **before anything is started**: option over `RESTATE_IDENTITY_KEYS`, and `requireIdentity` over
  `RESTATE_IDENTITY_REQUIRED`. Required without a key throws; so does a value that is not `publickeyv1_...` (the message
  never repeats the value, it may be a private key). Any new place that calls `restate.createEndpointHandler` must go through
  `endpointOptions`, or it serves unprotected.
- **Private.** `withPrivate` turns a definition's `private` flag into the SDK's `ingressPrivate` and removes the flag; the
  definers apply it first. Not the default: making services private by default would cut off consumers that call them from
  the ingress.

Checked against Restate 1.8.1 with a real server: an unsigned call to the endpoint gets 401, a private service called through
the ingress gets 400 "the invoked service is not public", and a public workflow still reaches it. The JWT Restate sends is
EdDSA with `kid` = the public key and `aud` = the request path; `test/Security.test.js` signs one itself to test the accepted
case. Not for authorising a caller with a token: a hook runs on every attempt (a token valid at the start has expired when a
workflow wakes up), so such a check would have to be a handler wrapper that journals its result.

## Zero-dependency preference

Cron parsing uses `croner` (zero dependencies), not `cron-parser` (pulls in `luxon`). If you
touch `lib/Cron.js`'s scheduling logic: `new Cron(pattern)` without a callback just parses —
it does not start a timer — and `.nextRun(referenceDate)` is what gives a deterministic next
run time from Restate's replay-safe `ctx.date.now()`, matching the library's actual API rather
than `cron-parser`'s `CronExpressionParser.parse(...).next()` shape.

## Style

- Formatting is enforced by oxfmt ([.oxfmtrc.json](./.oxfmtrc.json)): tabs, single quotes, no
  semicolons, trailing commas. Run `bun run format:fix` before committing.
