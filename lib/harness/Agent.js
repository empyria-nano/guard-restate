import { TerminalError } from '@restatedev/restate-sdk'
import { agent as harnessAgent, Conversation } from '@restatedev/harness'
import { execute, gen, invocation } from '@restatedev/restate-sdk-gen'
import { defineObject, defineService, restate } from '../Admin.js'
import { withValidation } from '../Validation.js'
import { APPROVED_KEY, REQUESTS_KEY, approvals } from './Person.js'
import { PLAN_KEY } from './Plan.js'
import { agentOutput } from './Schema.js'
import { jsonBytes } from './Tools.js'

/** Largest request an agent accepts, in JSON bytes, as in `@empyria/restate/agent`. */
export const DEFAULT_MAX_INPUT_BYTES = 64 * 1024

/** Invocation-level retry policy, as `@empyria/restate/agent`'s: ten attempts, then pause for an operator. */
export const DEFAULT_HARNESS_RETRY_POLICY = { maxAttempts: 10, onMaxAttempts: 'pause' }

/**
 * What every agent made by {@link defineHarnessAgent} starts from, under its own options:
 * - `codeMode: false`: an agent gets the tools it was given, not a JavaScript sandbox besides.
 * - `maxSteps: 30`: the harness's 10 (the final answer included) runs out for an agent that plans, asks and then works through
 *   tools; 30 still ends a model that loops. `maxToolCalls` (128) and the other limits stay the harness's.
 */
export const HARNESS_AGENT_DEFAULTS = Object.freeze({ codeMode: false, maxSteps: 30 })

/** Where a session keeps the id of the turn that is running, so `steer` and `interrupt` can reach it. */
export const RUNNING_KEY = 'running'
export const STEER_SIGNAL = 'steer'
export const INTERRUPT_SIGNAL = 'interrupt'

export const HarnessAskInput = {
	type: 'object',
	properties: { prompt: { type: 'string', minLength: 1 } },
	required: ['prompt'],
	additionalProperties: false,
}

const UsageSchema = {
	type: 'object',
	properties: {
		inputTokens: { type: 'number' },
		outputTokens: { type: 'number' },
		totalTokens: { type: 'number' },
		cachedInputTokens: { type: 'number' },
		cacheWriteInputTokens: { type: 'number' },
	},
}

/** What `ask` answers by default: the run's outcome as data, a stopped or interrupted run included. */
export const HarnessAskOutput = {
	type: 'object',
	properties: {
		status: { type: 'string', enum: ['completed', 'stopped', 'interrupted'] },
		output: {},
		reason: { type: 'string' },
		steps: { type: 'integer' },
		usage: UsageSchema,
	},
	required: ['status', 'steps'],
}

const SteerInput = {
	type: 'object',
	properties: { message: { type: 'string', minLength: 1, maxLength: 8000 } },
	required: ['message'],
	additionalProperties: false,
}
const InterruptInput = {
	type: 'object',
	properties: { reason: { type: 'string', minLength: 1, maxLength: 2000 } },
	required: ['reason'],
	additionalProperties: false,
}
const DeliveredOutput = {
	type: 'object',
	properties: { delivered: { type: 'boolean' }, reason: { type: 'string' } },
	required: ['delivered'],
	additionalProperties: false,
}
const AnswerInput = {
	type: 'object',
	properties: {
		id: { type: 'string', minLength: 1 },
		approved: { type: 'boolean' },
		// With `approved: true`: approve this tool for the rest of the session, when the request offered it (`always: true`).
		always: { type: 'boolean' },
		answer: { type: 'string', minLength: 1, maxLength: 8000 },
		reason: { type: 'string', maxLength: 2000 },
	},
	required: ['id'],
	additionalProperties: false,
}
const StatusOutput = {
	type: 'object',
	properties: {
		running: { type: ['string', 'null'] },
		requests: { type: 'array' },
		plan: { type: ['array', 'null'] },
		approvedAlways: { type: 'array', items: { type: 'string' } },
	},
	required: ['running', 'requests', 'plan'],
}
const HistoryInput = {
	type: ['object', 'null'],
	properties: {
		from: { type: 'integer', minimum: 0 },
		limit: { type: 'integer', minimum: 1, maximum: 200 },
	},
	additionalProperties: false,
}
const HistoryOutput = {
	type: 'object',
	properties: { messages: { type: 'array' }, next: { type: 'integer' } },
	required: ['messages', 'next'],
}
const Nothing = { type: ['object', 'null'] }

/**
 * @typedef {Object} HarnessAgentSpec
 * @property {string} name Restate service / object name.
 * @property {'none'|'session'} [memory] `none` (default): a stateless service with an `ask` handler. `session`: a virtual object
 *   keyed by session id: turns of one session run one at a time over the conversation so far, and it gets the session handlers
 *   (`status`, `steer`, `interrupt`, `answer`, `history`, `reset`).
 * @property {object | ((input: any) => object) | ((input: any) => Generator)} agent The harness's agent options (`model`, `tools`,
 *   `instructions`, `skills`, hooks, limits, …), or a function of the validated request that returns them, or returns an
 *   operation (`gen(...)`) that does; a generator function may `yield*` operations first (`mcpToolSet`, `serviceTools`). It runs on every execution and replay: no I/O outside
 *   operations. It may add `close`, an operation run when the turn ends (e.g. the MCP set's `close`). It goes over
 *   {@link HARNESS_AGENT_DEFAULTS} (code mode off, 30 steps). Spread `harnessModelOptions(env, {limit})` into it for the model and
 *   its context window.
 * @property {object} [input] Input JSON Schema; default {@link HarnessAskInput} (`{prompt}`).
 * @property {(input: any) => string} [prompt] The user message from the request; default `input.prompt`.
 * @property {object} [output] JSON Schema of the agent's structured answer (the model must answer in it; a wrong answer goes back
 *   to it). `ask` then returns it as `output`.
 * @property {(result: object, input: any) => any} [respond] Shapes what `ask` returns from the run's result. Pair it with
 *   `responseSchema`.
 * @property {object} [responseSchema] JSON Schema of `respond`'s value, checked before Restate records it.
 * @property {import('./Person.js').PersonOptions | false} [person] How approvals reach a person (`approvals`): `notify` and
 *   `timeout`. Default: the session's `answer` handler, waiting up to a day. `false` leaves the harness's own mechanism.
 * @property {(input: any) => import('@restatedev/harness').ConversationBackend} [conversation] Session memory only: where the
 *   conversation lives. Default: a harness `Conversation` in the object's state (see `externalConversation` for long sessions).
 *   `history` calls it with `null` (it has no request), so the store must not depend on the request to find the session; the
 *   session key is the object's (`externalConversation` scopes by it).
 * @property {import('@restatedev/harness').ProgressHandler<any>} [onProgress] e.g. `progressTo('AgentProgress')`.
 * @property {(input: any) => unknown} [context] Host data for tools and hooks (`context.context`), never sent to the model.
 * @property {(input: any) => string} [label] A terminal failure then reads `[label] message`.
 * @property {string} [description] Published with `ask`.
 * @property {{maxInputBytes?: number}} [limits]
 * @property {import('@restatedev/restate-sdk').RetryPolicy} [retryPolicy] Default {@link DEFAULT_HARNESS_RETRY_POLICY}.
 * @property {boolean} [tracing]
 * @property {boolean} [private] Keep it off the ingress (callable only from other services).
 * @property {number | {minutes?: number, hours?: number, days?: number}} [inactivityTimeout] How long a turn may wait (for a
 *   person, a sub-agent) before Restate suspends it. Restate's flow control counts an invocation only while it is not suspended,
 *   so an agent whose turns must keep their concurrency slot while they wait sets this longer than its longest wait.
 * @property {number | {minutes?: number, hours?: number, days?: number}} [abortTimeout] After the inactivity timeout, how long
 *   Restate waits for a suspension before it aborts the attempt.
 * @property {number | {minutes?: number, hours?: number, days?: number}} [journalRetention] How long Restate keeps a finished
 *   turn's journal.
 * @property {Record<string, Function>} [handlers] Session memory only: more handlers on the object (e.g. an agent runner's
 *   `configure`), next to the generated ones; a name the agent already uses is refused.
 */

/**
 * Defines an agent of `@restatedev/harness` as a Restate building block: a service (`memory: 'none'`) or a virtual object per
 * session (`memory: 'session'`) made with `defineService`/`defineObject`, so it is traced, validated (`withValidation` on every
 * handler) and publishes its schemas like any other. The harness runs inside the handler through `execute(ctx, gen(...))`: every
 * model call and tool call is its own journaled step.
 *
 * What it adds around the harness, which leaves each of these to the application:
 * - `ask`: the request validated and capped, the run started with the session's conversation, steering and interrupt signals, the
 *   approval mechanism (`person`) and `onProgress`; the outcome returned as data (`{status, output, reason?, steps, usage}`).
 * - Session handlers, shared so they answer during a turn: `status` (the running turn, the requests waiting for a person, the plan),
 *   `steer` (a message into the running turn), `interrupt` (stop it with a summary), `answer` (resolve a pending approval or
 *   question, only if it is still pending: the harness's own `approve` does not check), `history` (the conversation, paged); and
 *   the exclusive `reset` (forget the session).
 * @param {HarnessAgentSpec} spec
 * @returns {import('@restatedev/restate-sdk').ServiceDefinition<string, unknown> | import('@restatedev/restate-sdk').VirtualObjectDefinition<string, unknown>}
 * @throws {TypeError} If the spec is invalid.
 */
export function defineHarnessAgent(spec) {
	const {
		name,
		memory = 'none',
		agent: build,
		input = HarnessAskInput,
		prompt = (validated) => validated.prompt,
		output,
		respond,
		responseSchema,
		person = {},
		conversation,
		onProgress,
		context,
		label,
		description,
		limits = {},
		retryPolicy = DEFAULT_HARNESS_RETRY_POLICY,
		tracing,
		private: isPrivate,
		inactivityTimeout,
		abortTimeout,
		journalRetention,
		handlers: extraHandlers = {},
	} = spec

	if (typeof name !== 'string' || name === '')
		throw new TypeError('defineHarnessAgent needs a name')
	if (memory !== 'none' && memory !== 'session') {
		throw new TypeError(`Agent '${name}': memory must be 'none' or 'session'`)
	}
	if (!build || (typeof build !== 'object' && typeof build !== 'function')) {
		throw new TypeError(`Agent '${name}' needs agent options or a function that returns them`)
	}
	if (
		conversation !== undefined &&
		(memory !== 'session' || typeof conversation !== 'function')
	) {
		throw new TypeError(
			`Agent '${name}': conversation is a function, and needs memory: 'session'`,
		)
	}
	if (Object.keys(extraHandlers).length > 0 && memory !== 'session') {
		throw new TypeError(`Agent '${name}': handlers need memory: 'session'`)
	}
	for (const [option, value] of [
		['respond', respond],
		['label', label],
		['context', context],
		['onProgress', onProgress],
	]) {
		if (value !== undefined && typeof value !== 'function')
			throw new TypeError(`Agent '${name}': ${option} must be a function`)
	}
	const { maxInputBytes = DEFAULT_MAX_INPUT_BYTES } = limits
	const session = memory === 'session'
	const outputZod = output ? agentOutput(output) : undefined
	const personHooks = person === false ? {} : approvals(person)
	const askOutput = respond ? (responseSchema ?? {}) : HarnessAskOutput

	const ask = withValidation(
		input,
		askOutput,
		async (ctx, validated) => {
			try {
				const bytes = jsonBytes(validated)
				if (bytes > maxInputBytes) {
					throw new TerminalError(
						`Agent '${name}': the request is ${bytes} bytes, over the limit of ${maxInputBytes}`,
						{
							errorCode: 413,
						},
					)
				}
				const userPrompt = prompt(validated)
				if (typeof userPrompt !== 'string' || userPrompt === '') {
					throw new TerminalError(`Agent '${name}': the input produced no prompt`, {
						errorCode: 400,
					})
				}
				if (session) ctx.set(RUNNING_KEY, ctx.request().id)
				try {
					const result = await execute(ctx, runTurn(validated, userPrompt))
					return respond ? respond(result, validated) : shape(result)
				} finally {
					if (session) {
						ctx.clear(RUNNING_KEY)
						ctx.clear(REQUESTS_KEY)
					}
				}
			} catch (error) {
				throw withLabel(error, label, validated)
			}
		},
		description ? { description } : undefined,
	)

	function runTurn(validated, userPrompt) {
		return gen(function* () {
			const built = yield* resolveOptions(build, validated)
			const { close, ...options } = built ?? {}
			const runner = harnessAgent({
				...HARNESS_AGENT_DEFAULTS,
				name,
				...personHooks,
				...options,
				...(outputZod ? { output: outputZod } : {}),
			})
			try {
				return yield* runner.run(userPrompt, {
					...(session
						? {
								conversation: conversation
									? conversation(validated)
									: new Conversation(),
								steeringSignal: STEER_SIGNAL,
								interruptSignal: INTERRUPT_SIGNAL,
							}
						: {}),
					...(onProgress ? { onProgress } : {}),
					...(context ? { context: context(validated) } : {}),
				})
			} finally {
				if (typeof close === 'function') yield* close()
			}
		})
	}

	const options = {
		retryPolicy,
		...(inactivityTimeout !== undefined ? { inactivityTimeout } : {}),
		...(abortTimeout !== undefined ? { abortTimeout } : {}),
		...(journalRetention !== undefined ? { journalRetention } : {}),
	}
	const generated = ['ask', 'reset', 'status', 'steer', 'interrupt', 'answer', 'history']
	const clash = Object.keys(extraHandlers).find((handler) => generated.includes(handler))
	if (clash) throw new TypeError(`Agent '${name}': the handler '${clash}' is generated`)
	if (!session) {
		return defineService({ name, handlers: { ask }, options, tracing, private: isPrivate })
	}

	return defineObject({
		name,
		handlers: {
			...extraHandlers,
			ask,
			reset: async (ctx) => {
				ctx.clearAll()
			},
			status: shared(
				Nothing,
				StatusOutput,
				async (ctx) => ({
					running: (await ctx.get(RUNNING_KEY)) ?? null,
					requests: Object.values((await ctx.get(REQUESTS_KEY)) ?? {}),
					plan: (await ctx.get(PLAN_KEY)) ?? null,
					approvedAlways: (await ctx.get(APPROVED_KEY)) ?? [],
				}),
				'The running turn, the requests waiting for a person, the plan, and the tools approved for the rest of the session.',
			),
			steer: shared(
				SteerInput,
				DeliveredOutput,
				async (ctx, { message }) => signalRunning(ctx, STEER_SIGNAL, message),
				'Adds a message to the running turn.',
			),
			interrupt: shared(
				InterruptInput,
				DeliveredOutput,
				async (ctx, { reason }) => signalRunning(ctx, INTERRUPT_SIGNAL, reason),
				'Stops the running turn; it ends with a summary.',
			),
			answer: shared(
				AnswerInput,
				DeliveredOutput,
				async (ctx, reply) => answerRequest(ctx, reply),
				'Answers a pending approval ({id, approved, reason?}) or question ({id, answer}).',
			),
			history: shared(
				HistoryInput,
				HistoryOutput,
				async (ctx, query) => {
					const { from = 0, limit = 50 } = query ?? {}
					const backend = conversation ? conversation(null) : new Conversation()
					// A backend of its own without pages (not a harness `Conversation`) has nothing to show here.
					if (typeof backend?.page !== 'function') return { messages: [], next: from }
					return execute(ctx, backend.page(from, limit))
				},
				'The conversation so far, a page at a time.',
			),
		},
		options,
		tracing,
		private: isPrivate,
	})
}

/** The run's result as `ask` answers it by default. */
function shape(result) {
	return {
		status: result.status,
		...(result.output !== undefined ? { output: result.output } : {}),
		...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
		steps: result.steps,
		usage: result.usage,
	}
}

/** Agent options from a fixed object, a function, or a generator function of the request. */
function resolveOptions(build, validated) {
	return gen(function* () {
		if (typeof build !== 'function') return build
		const value = build(validated)
		// A generator, or an sdk-gen operation (`gen(...)`, `mcpToolSet(...)`): both are iterable, options never are.
		if (value && typeof value[Symbol.iterator] === 'function') return yield* value
		return value
	})
}

/** A shared object handler that validates and publishes its schemas (shared handlers publish through their own options). */
export function shared(inputSchema, outputSchema, handler, description) {
	return restate.handlers.object.shared(
		{
			input: new restate.serde.JsonSerde(inputSchema),
			output: new restate.serde.JsonSerde(outputSchema),
			description,
		},
		withValidation(inputSchema, outputSchema, handler),
	)
}

/** Resolves one of the running turn's signals; `{delivered: false}` when no turn is running. */
async function signalRunning(ctx, signalName, value) {
	const running = await ctx.get(RUNNING_KEY)
	if (!running) return { delivered: false, reason: 'no turn is running' }
	await execute(
		ctx,
		// A generator without `yield`: `execute` takes an operation, and resolving a signal is a synchronous journal entry.
		// oxlint-disable-next-line require-yield
		gen(function* () {
			invocation(running).signal(signalName).resolve(value)
		}),
	)
	return { delivered: true }
}

/** Resolves a pending request's awakeable with the person's reply, after checking it is pending and the reply fits its kind. */
async function answerRequest(ctx, { id, approved, always, answer, reason }) {
	const pending = (await ctx.get(REQUESTS_KEY)) ?? {}
	const request = pending[id]
	if (!request) return { delivered: false, reason: 'no such request is pending' }
	if (request.kind === 'approval') {
		if (typeof approved !== 'boolean')
			return { delivered: false, reason: 'an approval needs approved: true or false' }
		ctx.resolveAwakeable(id, {
			approved,
			// Only where the request offered it, and only for a yes: the approvals hook reads it then.
			...(approved && always === true && request.always === true ? { always: true } : {}),
			...(reason ? { reason } : {}),
		})
	} else {
		if (typeof answer !== 'string')
			return { delivered: false, reason: 'a question needs an answer' }
		ctx.resolveAwakeable(id, { answer })
	}
	return { delivered: true }
}

/** Prefixes a plain `TerminalError` with the request's label; anything else is returned untouched. */
function withLabel(error, label, input) {
	if (!label || error?.constructor !== TerminalError) return error
	return new TerminalError(`[${label(input)}] ${error.message}`, {
		errorCode: error.code,
		metadata: error.metadata,
	})
}
