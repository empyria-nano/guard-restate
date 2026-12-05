# Agent guardrails as data

Status: **built** in `lib/harness/Guardrails.js`, used by the generic agent runner (`defineAgentRunner`, `lib/harness/Runner.js`),
where an agent is described by an `AgentSpec` (data) instead of code. Every behaviour below is covered by
`test/harness/Guardrails.test.js` (rules) and `bun run test:live` (guard services, approvals, the runner on a real Restate).
Section 10 lists what the build settled beyond the design.

## 1. Purpose

An agent described by data must also carry its guardrails as data, so that:

- what may enter, leave and be done is stated on the spec, versioned with it and readable by an auditor;
- no code travels with a spec (a spec comes from a caller; code from a caller is not acceptable);
- every decision a guardrail takes is reproducible when Restate replays the run.

Two kinds of guardrail are allowed, and nothing else:

| Kind              | What the spec says                                                  | Where the logic lives                                    |
| ----------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| **Rule**          | a built-in rule kind with its parameters (deny, redact, cap, allow) | this library: fixed, small, tested code                  |
| **Guard service** | the name of a Restate handler, `Service/handler`                    | a service deployed on its own, called as a durable child |

Out of scope on purpose: named code guardrails (a name whose code can change under a running agent), arbitrary regular
expressions from the spec (see 4.2), and per-step guards (`beforeStep` runs on every model call; too costly for a call).

## 2. How the harness runs guardrails (background)

The harness has one hook per point of a run. A hook is not a pure function: it returns a Restate **operation**, so it may do
durable work (a journaled `run`, a call to another service, an awakeable). Code outside such operations runs again on every
replay and must reach the same decision each time.

```mermaid
sequenceDiagram
  participant C as Caller
  participant A as Agent run (harness)
  participant M as Model
  participant T as Tool
  C->>A: ask(prompt)
  A->>A: beforeRun(input)
  loop each step
    A->>M: model call
    M-->>A: tool calls or an answer
    A->>A: beforeTool(call)
    A->>T: execute
    T-->>A: result
    A->>A: afterTool(result)
  end
  A->>A: afterRun(answer)
  A-->>C: result
  Note over A: a steering message passes beforeSteering
```

| Hook             | Allow | Reject: what happens                                     | Replace                                        |
| ---------------- | ----- | -------------------------------------------------------- | ---------------------------------------------- |
| `beforeRun`      | yes   | the input stays, the model gets a note with the reason   | `{message}`: the original never enters history |
| `beforeSteering` | yes   | the message is dropped, the turn goes on                 | `{message}`                                    |
| `beforeTool`     | yes   | the call is denied, the model gets the reason as result  | `{input}`: the tool runs with that input       |
| `afterTool`      | n/a   | n/a                                                      | the result the model and history see           |
| `afterRun`       | yes   | a completed answer goes back to the model for a new step | `{output}`                                     |

Two facts shape the design:

- **The root agent's hooks run first in sub-agents too** (`skillTool`, `agentTool`), so a spec's guardrails cover the work it
  delegates.
- **Replacement is not erasure.** `afterTool` keeps data out of the model, the history and the saved conversation, but a tool
  that returned it from a journaled step left the original in Restate's journal. Data that must never be stored has to be
  removed inside the tool or the MCP server, before its step completes. Guardrails decide what the model sees, not what Restate
  keeps.

## 3. The spec

```json
{
	"guardrails": [
		{
			"on": "input",
			"deny": { "pattern": "card-number" },
			"reason": "No card numbers in requests"
		},
		{ "on": "input", "redact": { "pattern": "iban" } },
		{
			"on": "tool",
			"tools": "s3_*",
			"field": "key",
			"deny": { "glob": "private/*" },
			"reason": "Private keys are off limits"
		},
		{ "on": "tool", "tools": "payments_*", "ask": "Payments need a person" },
		{ "on": "toolResult", "tools": "*", "redact": { "pattern": "email" } },
		{ "on": "toolResult", "tools": "search", "maxChars": 20000 },
		{ "on": "answer", "maxChars": 4000 },
		{ "on": "answer", "guard": "Compliance/checkAnswer" },
		{ "on": "tool", "tools": "payments_*", "guard": "Limits/checkPayment" }
	]
}
```

- `on` is the point of the run: `input` (the prompt and every steering message), `tool` (before a call), `toolResult` (after
  it), `answer` (the final answer). The runner maps them to `beforeRun` + `beforeSteering`, `beforeTool`, `afterTool`,
  `afterRun`.
- `tools` (for `tool` and `toolResult`): a glob over tool names, `*` and `?` only, as in `permissions`.
- Each entry is a rule (`deny`, `redact`, `ask`, `allow`, `maxChars`) or a guard (`guard`), never both.
- `deny` and `allow` take a matcher (4.2) or `true` (every call the entry's `tools` and `field` select). `ask` is the question
  shown to the person; an optional `match` (a matcher) narrows which calls it asks about.
- Order is the spec's order (section 5).

The existing `permissions` rules are `on: "tool"` entries with `allow`, `deny` or `ask`; the runner keeps accepting them in
that place.

## 4. Rules

### 4.1 Rule kinds

| Kind       | Applies to                      | Effect                                                                                       |
| ---------- | ------------------------------- | -------------------------------------------------------------------------------------------- |
| `deny`     | `input`, `tool`, `answer`       | the matcher matches: reject with `reason`                                                    |
| `allow`    | `tool`                          | the call is allowed (stops the chain for this call, as in `permissions`: last match decides) |
| `ask`      | `tool`                          | a person approves or refuses (`approvals`, with its timeout; a timeout is a refusal)         |
| `redact`   | `input`, `toolResult`, `answer` | every match of a named pattern is replaced by `[redacted:<name>]`; the rest is unchanged     |
| `maxChars` | `input`, `toolResult`, `answer` | `input`/`answer`: reject over the limit; `toolResult`: cut, with a note saying so            |

`redact` takes only a named pattern (`{"pattern": "iban"}`), so the marker always says what kind of data was removed
(`[redacted:iban]`), never the data itself. The other kinds take any matcher (4.2).

`field` (for `tool`) narrows a matcher to one string argument, as in `permissions`; without it the matcher sees the arguments'
JSON text. For `toolResult`, `redact` walks every string in the result, so structured results keep their shape.

### 4.2 Matchers: no regular expressions from the spec

A regular expression supplied by a caller runs in our process and can take exponential time on a crafted input. So a spec
names matchers, it does not write them:

| Matcher               | Meaning                                      |
| --------------------- | -------------------------------------------- |
| `{"glob": "..."}`     | anchored glob, `*` and `?` only, linear time |
| `{"contains": "..."}` | literal substring, case-insensitive          |
| `{"pattern": "iban"}` | a named pattern from the runner's catalogue  |

The catalogue is code, set when the runner is defined. The library ships **no** patterns: each runner brings its own, so
what counts as an IBAN or a customer id is the deploying team's decision and is reviewed with its code:

```js
defineAgentRunner({
	// ...
	patterns: {
		iban: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/g,
		email: /[\w.+-]+@[\w-]+\.[\w.]+/g,
	},
})
```

Pattern names follow tool-name rules (`[A-Za-z0-9_-]`, 1 to 64), since they appear in the marker. The runner checks each
pattern once when it is defined: it must be a `RegExp` with the `g` flag (redaction replaces every match).

A spec naming a pattern the runner does not have is **refused** before the run starts (400), never run without it.

### 4.3 Determinism

Rules are pure functions of the spec and the value they see. The spec is part of the request (or the session's state), so a
replay sees the same spec and reaches the same decision. Changing the catalogue's code is the only way to change a rule's
behaviour, and that is a deployment like any other code change.

## 5. Composition

The harness takes one function per hook. The runner builds one chain per point of the run from the spec's entries, in order:

```mermaid
flowchart LR
  V[value] --> R1[entry 1]
  R1 -- allow --> R2[entry 2]
  R1 -- replace --> R2
  R1 -- reject --> X[rejected, reason to the model]
  R2 -- allow / replace --> R3[...]
  R3 --> D[decision: allow, or the replaced value]
```

1. Entries run in the order the spec lists them.
2. The first rejection ends the chain; its reason is what the model sees.
3. A replacement becomes the value the next entry sees (redact, then check what is left).
4. `tool` entries keep `permissions` semantics among themselves for `allow`/`deny`/`ask` (the last matching one decides), so
   existing permission lists mean the same; `guard` entries on `tool` run after that decision, only for an allowed call.
5. With no entry for a point, the harness's default applies (allow).

### 5.1 Two settings: `onError` and `onReject`

How a guard failure and a rejected answer are handled is configurable, at three levels; the most specific one set wins:

| Setting    | Applies to                                   | Values                                                                                                          | Library default |
| ---------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------- |
| `onError`  | `guard` entries                              | `reject`: the point is rejected with "the guard is unavailable" (fail closed); `fail`: the run fails (terminal) | `reject`        |
| `onReject` | entries on `answer` (rules and guards alike) | `retry`: the answer goes back to the model with the reason, for another step; `fail`: the run fails (terminal)  | `retry`         |

```js
defineAgentRunner({ guardDefaults: { onError: 'fail', onReject: 'retry' } }) // the runner's defaults
```

```json
{ "on": "answer", "guard": "Compliance/checkAnswer", "onError": "fail", "onReject": "fail" }
```

- Neither setting can make a failure pass: there is no `allow` value. A guard that cannot answer never lets the value through.
- `retry` is bounded by the agent's `maxSteps`: each retry is a step, and a model that cannot produce an acceptable answer
  ends the run `stopped` with the last reason.
- `onReject` has no meaning for `input`, `tool` and `toolResult`: there a rejection is already reported to the model and the
  run goes on (section 2's table). The runner refuses the setting on those entries (400), so a spec never states a rule it
  does not follow.
- A run that fails this way ends with a terminal error that names the entry (its position and `on`), never the value.

## 6. Guard services

### 6.1 Contract

A guard is an ordinary handler made with `withValidation`, marked so the runner can find and check it:

```js
const Compliance = defineService({
	name: 'Compliance',
	handlers: {
		checkAnswer: withValidation(
			GuardInput,
			GuardDecision,
			async (ctx, { subject }) => {
				return subject.text.includes('guaranteed return')
					? { decision: 'reject', reason: 'No promises of returns.' }
					: { decision: 'allow' }
			},
			{ guard: true },
		),
	},
})
```

Input (`GuardInput`, exported by the library):

| Field          | Content                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------- |
| `on`           | `input`, `tool`, `toolResult` or `answer`                                                    |
| `agent`        | the spec's name                                                                              |
| `session`      | the session key, absent for a stateless run                                                  |
| `invocationId` | the agent's invocation, for correlation and idempotency                                      |
| `subject`      | `{text}` for `input`/`answer`; `{tool, input}` for `tool`; `{tool, output}` for `toolResult` |
| `context`      | the spec's `guardContext` (small, caller-chosen data such as a tenant), if any               |

Output (`GuardDecision`):

| `decision` | Other fields        | Meaning                                                                  |
| ---------- | ------------------- | ------------------------------------------------------------------------ |
| `allow`    | none                | go on                                                                    |
| `reject`   | `reason` (required) | reject, as a rule would; not valid for `toolResult`                      |
| `replace`  | `value` (required)  | the new text, input, result or answer; checked against the point's shape |

### 6.2 How it is called

```mermaid
sequenceDiagram
  participant A as Agent run
  participant G as Guard service (Restate)
  A->>A: rules before this guard
  A->>G: durable call Compliance/checkAnswer {on, subject, ...}
  G-->>A: {decision: reject, reason}
  Note over A,G: the call and its answer are in the journal
  A->>A: reject: the answer goes back to the model with the reason
```

| #   | Step                                                                                                                                                          | Mechanism                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1   | Before the run, every guard the spec names is checked against the runner's allowlist (400 if not)                                                             | runner, from `defineAgentRunner({guards})` |
| 2   | At its point, the guard is called with `GuardInput`                                                                                                           | Restate durable call (child invocation)    |
| 3   | The answer is recorded; a replay reads it back and never calls again                                                                                          | Restate journal                            |
| 4   | The answer is validated (`GuardDecision`); a malformed one counts as a failure (step 6)                                                                       | `withValidation` on both sides             |
| 5   | The decision joins the chain like a rule's                                                                                                                    | runner (section 5)                         |
| 6   | A guard that fails after Restate's retries **fails closed**, as `onError` says (5.1): the point is rejected with "the guard is unavailable", or the run fails | runner                                     |
| 7   | Interrupting the agent cancels a guard call in progress                                                                                                       | Restate cancellation                       |

### 6.3 Trust

- **Allowlist at the runner.** `defineAgentRunner({ guards: ['Compliance/*', 'Limits/checkPayment'] })`. A spec cannot name a
  handler outside it, the same rule as for MCP servers: a spec picks from what the endpoint allows.
- **Marked handlers only.** The runner also checks, through the Admin API, that the handler carries the guard mark
  (`restate.dev/guard` metadata), so an ordinary handler (one that moves money, say) can never be made into a "guard".
- **Data minimisation.** A guard sees only its subject and `guardContext`, never the conversation.

### 6.4 Cost

A call per firing. Fine for `input`, `tool` (only for tools the entry's glob matches) and `answer`; on `toolResult` with
`tools: "*"` it is one call per tool result, which the spec should avoid. No guard on per-step points.

## 7. Failures, at a glance

| Situation                                       | Result                                              |
| ----------------------------------------------- | --------------------------------------------------- |
| Unknown rule kind, pattern or guard in the spec | refused before the run (400), nothing runs          |
| A rule or guard rejects (`input`, `tool`)       | the model gets the reason (as in section 2's table) |
| A rule or guard rejects the answer              | `onReject`: another step (`retry`) or the run fails |
| A guard fails or answers malformed              | `onError`: the point is rejected, or the run fails  |
| An `ask` rule times out                         | refused, as `approvals` does today                  |

## 8. Other engines

An application that also runs agents on another engine (OpenCode, for example) and gives both the same spec must make that
engine enforce the same guardrails, or refuse the spec: never run it with fewer guardrails than it states. Roughly:
`tool` and `toolResult` map to a plugin's before/after tool hooks; `input` to its message hook; `answer` has no general
equivalent there and needs the application's own result check. That mapping belongs to the application, not this library.

## 9. Decisions

| Question                                 | Decision                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| Does redaction say what was removed?     | Yes: `[redacted:<pattern name>]`, never the value (4.1)                           |
| Patterns in the library?                 | No: each runner brings its own catalogue (4.2)                                    |
| A guard fails: reject the point or fail? | Configurable, `onError` per entry, runner default, library default `reject` (5.1) |
| A rejected answer: another try or fail?  | Configurable, `onReject` per entry, runner default, library default `retry` (5.1) |

## 10. What the build settled

| Point                                           | As built                                                                                                                                                                    |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where a guard is checked                        | At `configure` (session runner) and at the start of every turn, one journaled Admin API read; a spec in a stateless call is checked on every call.                          |
| The session a guard sees                        | The object's key; absent in a stateless runner.                                                                                                                             |
| A guard trying to reject a tool result          | Treated as a failed guard (`onError`); with `reject`, the result is replaced by `[withheld: the guard is unavailable]`, never let through.                                  |
| A guard replacing with the wrong shape          | Treated as a failed guard: input and answer replacements must be text, or fit the spec's `output` schema for a structured answer.                                           |
| How a failure ends the run                      | `AgentTerminalError`, naming the entry (`guardrails[i] (point)`) and the reason, never the value. A plain `TerminalError` would only reach the model as a note (AGENTS.md). |
| A hook that fails while redacting a tool result | The harness records the call as failed (`guardrail_failed`) and drops the original result: fail closed.                                                                     |
| MCP headers that depend on the run              | `mcp` may be a function of the spec (journaled per turn, refusing with a `TerminalError`); the spec's `host` carries what it needs and reaches no model and no guard.       |
| A turn waiting for a person                     | `inactivityTimeout` on the runner keeps it from suspending, so it keeps its flow-control slot and key (fluamus' light runner).                                              |
