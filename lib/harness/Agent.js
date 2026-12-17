import { CancelledError, serde, TerminalError } from '@restatedev/restate-sdk'
import { agent as harnessAgent, Conversation } from '@restatedev/harness'
import { execute, gen } from '@restatedev/restate-sdk-gen'
import { defineObject, defineService, restate } from '../Admin.js'
import { attachCompanions } from '../Security.js'
import { handlerContract, withValidation } from '../Validation.js'
import {
	activity,
	INTERRUPT_SIGNAL,
	interrupt,
	route,
	STEER_SIGNAL,
	steer,
	steeringTracker,
	stopAll,
	turnEnded,
} from './Controller.js'
import { APPROVED_KEY, REQUESTS_KEY, approvals } from './Person.js'
import { requestKey } from './Handler.js'
import { PLAN_KEY } from './Plan.js'
import { retentionResolver, SERVICE_RETENTION, SESSION_RETENTION } from './Retention.js'
import { checkProvider, destroySandbox, openTurnSandbox } from './Sandbox.js'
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
		missedSteering: {
			type: 'array',
			items: {
				type: 'object',
				properties: { id: { type: 'string' }, message: { type: 'string' } },
				required: ['id', 'message'],
			},
		},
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
	properties: {
		reason: { type: 'string', minLength: 1, maxLength: 2000 },
		// A replacement: queued as the next turn, so it starts as soon as the interrupted one ends.
		message: { type: 'string', minLength: 1, maxLength: 8000 },
	},
	required: ['reason'],
	additionalProperties: false,
}
const DeliveredOutput = {
	type: 'object',
	properties: { delivered: { type: 'boolean' }, reason: { type: 'string' } },
	required: ['delivered'],
	additionalProperties: false,
}
/** What `submit` answers, and what `steer` and `interrupt` add when they start or queue a turn. */
const Routed = {
	decision: { type: 'string', enum: ['start', 'queue'] },
	turnId: { type: 'string' },
	position: { type: 'integer' },
}
const SubmitOutput = {
	type: 'object',
	properties: Routed,
	required: ['decision'],
	additionalProperties: false,
}
const SteerOutput = {
	type: 'object',
	properties: {
		delivered: { type: 'boolean' },
		id: { type: 'string' },
		reason: { type: 'string' },
		...Routed,
	},
	required: ['delivered'],
	additionalProperties: false,
}
const InterruptOutput = {
	type: 'object',
	properties: {
		delivered: { type: 'boolean' },
		reason: { type: 'string' },
		queued: { type: 'boolean' },
		...Routed,
	},
	required: ['delivered'],
	additionalProperties: false,
}
const TurnRequest = {
	type: 'object',
	properties: { message: { type: 'string', minLength: 1 }, input: {} },
	required: ['message'],
}
const TurnEnd = {
	type: 'object',
	properties: {
		turnId: { type: 'string' },
		status: { type: 'string', enum: ['completed', 'stopped', 'interrupted', 'failed'] },
		reason: { type: 'string' },
		code: { type: 'integer' },
		response: {},
		consumedSteering: { type: 'array', items: { type: 'string' } },
	},
	required: ['turnId', 'status', 'consumedSteering'],
}
const EnqueueInput = {
	type: 'object',
	properties: { input: {}, replyTo: { type: 'string', minLength: 1 } },
	required: ['input', 'replyTo'],
	additionalProperties: false,
}
const Accepted = { type: 'object', properties: { accepted: { type: 'boolean' } } }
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
const SessionState = {
	type: 'object',
	properties: {
		requests: { type: 'array' },
		plan: { type: ['array', 'null'] },
		approvedAlways: { type: 'array', items: { type: 'string' } },
	},
	required: ['requests', 'plan', 'approvedAlways'],
}
const StatusOutput = {
	type: 'object',
	properties: {
		// The running turn's invocation id (in the session object), or null.
		running: { type: ['string', 'null'] },
		turn: { type: ['object', 'null'] },
		queue: { type: 'array' },
		...SessionState.properties,
	},
	required: ['running', 'turn', 'queue', 'requests', 'plan'],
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
 * @property {string} name Restate service / object name. For `memory: 'session'` it names the controller, the object callers
 *   use; the turns run in a second object, `sessionName`.
 * @property {'none'|'session'} [memory] `none` (default): a stateless service with an `ask` handler. `session`: two virtual
 *   objects keyed by session id, after the reference architecture of `@restatedev/harness`: the controller (`name`), whose
 *   exclusive handlers are short and decide when a turn starts (`submit`, `steer`, `interrupt`, `reset`, plus the shared `ask`,
 *   `status`, `answer`, `history`), and the session object (`sessionName`), which runs one turn at a time over the conversation
 *   so far and reports its end back.
 * @property {string} [sessionName] Session memory only: the name of the object that runs the turns; default `<name>Turns`.
 *   Private (callable only from other services): callers go through the controller.
 * @property {object | ((input: any) => object) | ((input: any) => Generator)} agent The harness's agent options (`model`, `tools`,
 *   `instructions`, `skills`, hooks, limits, …), or a function of the validated request that returns them, or returns an
 *   operation (`gen(...)`) that does; a generator function may `yield*` operations first (`mcpToolSet`, `serviceTools`). It runs on every execution and replay: no I/O outside
 *   operations. It may add `close`, an operation run when the turn ends (e.g. the MCP set's `close`). It goes over
 *   {@link HARNESS_AGENT_DEFAULTS} (code mode off, 30 steps). Spread `harnessModelOptions(env, {limit})` into it for the model and
 *   its context window. In session memory it gets the turn's input (see `turnInput`).
 * @property {object} [input] Input JSON Schema; default {@link HarnessAskInput} (`{prompt}`).
 * @property {(input: any) => string} [prompt] The user message from the request; default `input.prompt`. A steering message
 *   that reaches no turn becomes a turn of its own with the input of the turn it steered and `prompt` set to the message.
 * @property {(ctx: import('@restatedev/restate-sdk').ObjectContext, input: any) => Promise<any>} [turnInput] Session memory only:
 *   what the turn gets as its input, made in the controller when the turn starts (not when it is queued). Default: the request.
 *   It becomes part of the turn's recorded request, so it decides the same on replay.
 * @property {object} [output] JSON Schema of the agent's structured answer (the model must answer in it; a wrong answer goes back
 *   to it). `ask` then returns it as `output`.
 * @property {(result: object, input: any) => any} [respond] Shapes what `ask` returns from the run's result. Pair it with
 *   `responseSchema`.
 * @property {object} [responseSchema] JSON Schema of `respond`'s value, checked before Restate records it.
 * @property {import('./Person.js').PersonOptions | false} [person] How approvals reach a person (`approvals`): `notify` and
 *   `timeout`. Default: the session's `answer` handler, waiting up to a day. `false` leaves the harness's own mechanism.
 * @property {(input: any) => import('@restatedev/harness').ConversationBackend} [conversation] Session memory only: where the
 *   conversation lives. Default: a harness `Conversation` in the session object's state (see `externalConversation` for long
 *   sessions). `history` calls it with `null` (it has no request), so the store must not depend on the request to find the
 *   session; the session key is the object's (`externalConversation` scopes by it).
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
 *   so an agent whose turns must keep their concurrency slot while they wait sets this longer than its longest wait. In session
 *   memory it applies to the session object (the controller's handlers are short).
 * @property {number | {minutes?: number, hours?: number, days?: number}} [abortTimeout] After the inactivity timeout, how long
 *   Restate waits for a suspension before it aborts the attempt.
 * @property {number | {minutes?: number, hours?: number, days?: number}} [journalRetention] How long Restate keeps a finished
 *   turn's journal: on the definitions, and on the handler that runs the turn over its default (`retention` still wins).
 * @property {import('./Controller.js').SteeringPolicy} [steering] Session memory only: what happens to steering that reaches
 *   no turn (`whenIdle: 'start'|'refuse'`, `missed: 'next-turn'|'report'`). Default `start` and `next-turn`, as the reference.
 *   With `missed: 'report'`, `ask` adds the messages its turn did not take as `missedSteering`.
 * @property {import('./Sandbox.js').SandboxProvider} [sandbox] Session memory only: the session's persistent workspace. Each
 *   turn gets a handle (`agent`'s second argument: `{sandbox}`) for `sandboxTools(sandbox, grant)`; the first sandbox tool of
 *   a turn resumes the stored sandbox or provisions one, the turn suspends it however it ends, and `reset` destroys it.
 * @property {import('./Retention.js').RetentionOverrides | false} [retention] Journal and idempotency retention per handler,
 *   over the defaults ({@link SESSION_RETENTION}: an hour for a turn, ten minutes for `ask`/`submit`, none for reads and
 *   internal calls; {@link SERVICE_RETENTION}: an hour for a stateless `ask`), by object (`controller`, `turns`; `service`) and
 *   handler, e.g. `{turns: {turn: {journalRetention: {days: 1}}}}`. `false`: no defaults (Restate's own apply).
 * @property {Record<string, Function>} [handlers] Session memory only: more handlers on the controller (e.g. an agent runner's
 *   `configure`), next to the generated ones; a name the agent already uses is refused.
 */

/** The controller's generated handlers; `handlers` may not reuse these names. */
export const SESSION_HANDLERS = Object.freeze([
	'ask',
	'submit',
	'steer',
	'interrupt',
	'status',
	'answer',
	'history',
	'reset',
	'enqueue',
	'turnEnded',
])

/**
 * Defines an agent of `@restatedev/harness` as a Restate building block: a service (`memory: 'none'`) or, per session
 * (`memory: 'session'`), a controller object and a session object, made with `defineService`/`defineObject`, so they are
 * traced, validated (`withValidation` on every handler) and publish their schemas like any other. The harness runs inside the
 * handler through `execute(ctx, gen(...))`: every model call and tool call is its own journaled step.
 *
 * In session memory the controller (returned, with the session object attached: `serveEndpoint`/`setupRestate` serve both, and
 * `withCompanions(services)` lists both for `restate.createEndpointHandler`) has:
 * - `ask({prompt})` (shared): routes the message like `submit` and waits for its turn's end; answers the run's outcome as data
 *   (`{status, output, reason?, steps, usage}`) as before, and fails with the turn's error when the turn failed.
 * - `submit({prompt})`: starts a turn when none runs, else queues it (FIFO, at most `MAX_QUEUED`); answers at once with
 *   `{decision: 'start', turnId}` or `{decision: 'queue', position}`.
 * - `steer({message})`: into the running turn, with an id, recorded until the turn reports it took it (at most
 *   `MAX_STEERING` per turn); a message the turn did not take opens the next turn. Without a turn it is routed like `submit`.
 * - `interrupt({reason, message?})`: the running turn ends `interrupted` with a summary; `message` is queued as the next turn.
 * - `status` (shared): the running turn, its pending steering, the queue, the requests waiting for a person, the plan.
 * - `answer` (shared): resolves a pending approval or question, only if it is still pending (the harness's own `approve` does
 *   not check). `history` (shared): the conversation, paged.
 * - `reset`: interrupts the running turn, fails whoever waits, forgets the queue and the controller's state, then has the
 *   session object forget the conversation (after the interrupted turn has ended).
 * - `turnEnded`, `enqueue`: private, for the session object and `ask`.
 * @param {HarnessAgentSpec} spec
 * @returns {import('@restatedev/restate-sdk').ServiceDefinition<string, unknown> | import('@restatedev/restate-sdk').VirtualObjectDefinition<string, unknown>}
 * @throws {TypeError} If the spec is invalid.
 */
export function defineHarnessAgent(spec) {
	const {
		name,
		memory = 'none',
		sessionName = `${spec?.name}Turns`,
		agent: build,
		input = HarnessAskInput,
		prompt = (validated) => validated.prompt,
		turnInput,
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
		retention,
		steering,
		sandbox,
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
	if (turnInput !== undefined && (memory !== 'session' || typeof turnInput !== 'function')) {
		throw new TypeError(`Agent '${name}': turnInput is a function, and needs memory: 'session'`)
	}
	if (steering !== undefined) {
		if (memory !== 'session')
			throw new TypeError(`Agent '${name}': steering needs memory: 'session'`)
		const { whenIdle = 'start', missed = 'next-turn', ...rest } = steering ?? {}
		if (
			!['start', 'refuse'].includes(whenIdle) ||
			!['next-turn', 'report'].includes(missed) ||
			Object.keys(rest).length > 0
		)
			throw new TypeError(
				`Agent '${name}': steering is {whenIdle?: 'start'|'refuse', missed?: 'next-turn'|'report'}`,
			)
	}
	if (sandbox !== undefined) {
		if (memory !== 'session')
			throw new TypeError(`Agent '${name}': a sandbox needs memory: 'session'`)
		checkProvider(sandbox)
	}
	if (memory === 'session' && (typeof sessionName !== 'string' || sessionName === name)) {
		throw new TypeError(`Agent '${name}': sessionName must be another name`)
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

	/** The request checked and its prompt; a TerminalError (400, 413) when it cannot run. */
	function admit(validated) {
		const bytes = jsonBytes(validated)
		if (bytes > maxInputBytes) {
			throw new TerminalError(
				`Agent '${name}': the request is ${bytes} bytes, over the limit of ${maxInputBytes}`,
				{ errorCode: 413 },
			)
		}
		const userPrompt = prompt(validated)
		if (typeof userPrompt !== 'string' || userPrompt === '') {
			throw new TerminalError(`Agent '${name}': the input produced no prompt`, {
				errorCode: 400,
			})
		}
		return userPrompt
	}

	function runTurn(validated, userPrompt, controls = {}) {
		return gen(function* () {
			// Acquired by the first sandbox tool, suspended however the turn ends (after the agent's own `close`).
			const turnSandbox = sandbox
				? openTurnSandbox(sandbox, { agent: name, key: requestKey() })
				: undefined
			try {
				const built = yield* resolveOptions(
					build,
					validated,
					turnSandbox ? { sandbox: turnSandbox } : {},
				)
				const { close, ...options } = built ?? {}
				const runner = harnessAgent({
					...HARNESS_AGENT_DEFAULTS,
					name,
					...personHooks,
					...options,
					...(outputZod ? { output: outputZod } : {}),
				})
				const progress = controls.onProgress ?? onProgress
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
						...(progress ? { onProgress: progress } : {}),
						...(context ? { context: context(validated) } : {}),
					})
				} finally {
					if (typeof close === 'function') yield* close()
				}
			} finally {
				if (turnSandbox) yield* turnSandbox.release()
			}
		})
	}

	const options = {
		retryPolicy,
		...(inactivityTimeout !== undefined ? { inactivityTimeout } : {}),
		...(abortTimeout !== undefined ? { abortTimeout } : {}),
		...(journalRetention !== undefined ? { journalRetention } : {}),
	}
	const clash = Object.keys(extraHandlers).find((handler) => SESSION_HANDLERS.includes(handler))
	if (clash) throw new TypeError(`Agent '${name}': the handler '${clash}' is generated`)

	if (!session) {
		const ask = withValidation(
			input,
			askOutput,
			async (ctx, validated) => {
				try {
					const userPrompt = admit(validated)
					const result = await execute(ctx, runTurn(validated, userPrompt))
					return respond ? respond(result, validated) : shape(result)
				} catch (error) {
					throw withLabel(error, label, validated)
				}
			},
			description ? { description } : undefined,
		)
		const retain = retentionResolver(SERVICE_RETENTION, retention, {
			turnHandler: ['service', 'ask'],
			journalRetention,
		})
		return defineService({
			name,
			handlers: {
				ask: restate.handlers.handler(
					{
						input: new restate.serde.JsonSerde(input),
						output: new restate.serde.JsonSerde(askOutput),
						...(description ? { description } : {}),
						...retain('service', 'ask'),
					},
					ask,
				),
			},
			options,
			tracing,
			private: isPrivate,
		})
	}

	const config = {
		session: sessionName,
		...(turnInput ? { turnInput } : {}),
		...(steering ? { steering } : {}),
	}
	const retain = retentionResolver(SESSION_RETENTION, retention, {
		turnHandler: ['turns', 'turn'],
		journalRetention,
	})
	const ex = (object, handler, i, o, fn, about, more) =>
		exclusive(i, o, fn, about, { ...retain(object, handler), ...more })
	const sh = (object, handler, i, o, fn, about, more) =>
		shared(i, o, fn, about, { ...retain(object, handler), ...more })
	const toSession = (ctx, method, parameter) =>
		ctx.genericCall({
			service: sessionName,
			method,
			key: ctx.key,
			parameter: parameter ?? null,
			inputSerde: serde.json,
			outputSerde: serde.json,
		})

	// The session object: runs one turn at a time and reports its end; holds the conversation, the requests waiting for a
	// person, the plan and the tools approved for good.
	const turns = defineObject({
		name: sessionName,
		handlers: {
			turn: ex(
				'turns',
				'turn',
				TurnRequest,
				TurnEnd,
				async (ctx, { message, input: turnIn }) => {
					const turnId = ctx.request().id
					/** @type {string[]} */
					const consumedSteering = []
					const report = (end) => {
						ctx.genericSend({
							service: name,
							method: 'turnEnded',
							key: ctx.key,
							parameter: end,
							inputSerde: serde.json,
						})
						return end
					}
					try {
						const result = await execute(
							ctx,
							runTurn(turnIn, message, {
								onProgress: steeringTracker(consumedSteering, onProgress),
							}),
						)
						return report({
							turnId,
							status: result.status,
							...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
							response: respond ? respond(result, turnIn) : shape(result),
							consumedSteering,
						})
					} catch (error) {
						// Every exit reports, so the controller never keeps a turn that is over. Cancellation still fails the
						// invocation, after the report; a retryable error is left to Restate's retries (the turn still runs).
						if (isCancellation(error)) {
							report({
								turnId,
								status: 'interrupted',
								reason: 'The turn was cancelled',
								consumedSteering,
							})
							throw error
						}
						if (!(error instanceof TerminalError)) throw error
						const labelled = withLabel(error, label, turnIn)
						return report({
							turnId,
							status: 'failed',
							reason: labelled.message,
							...(Number.isInteger(labelled.code) ? { code: labelled.code } : {}),
							consumedSteering,
						})
					} finally {
						ctx.clear(REQUESTS_KEY)
					}
				},
			),
			reset: ex('turns', 'reset', Nothing, Nothing, async (ctx) => {
				// After any turn (exclusive), so the sandbox is suspended and not in use.
				if (sandbox) await execute(ctx, destroySandbox(sandbox))
				ctx.clearAll()
				return null
			}),
			state: sh('turns', 'state', Nothing, SessionState, async (ctx) => ({
				requests: Object.values((await ctx.get(REQUESTS_KEY)) ?? {}),
				plan: (await ctx.get(PLAN_KEY)) ?? null,
				approvedAlways: (await ctx.get(APPROVED_KEY)) ?? [],
			})),
			answer: sh('turns', 'answer', AnswerInput, DeliveredOutput, async (ctx, reply) =>
				answerRequest(ctx, reply),
			),
			history: sh('turns', 'history', HistoryInput, HistoryOutput, async (ctx, query) => {
				const { from = 0, limit = 50 } = query ?? {}
				const backend = conversation ? conversation(null) : new Conversation()
				// A backend of its own without pages (not a harness `Conversation`) has nothing to show here.
				if (typeof backend?.page !== 'function') return { messages: [], next: from }
				return execute(ctx, backend.page(from, limit))
			}),
		},
		options,
		tracing,
		private: true,
	})

	const labelled = (validated, fn) =>
		fn().catch((error) => {
			throw withLabel(error, label, validated)
		})

	const controller = defineObject({
		name,
		handlers: {
			...withRetention(extraHandlers, (handler) => retain('controller', handler)),
			ask: sh(
				'controller',
				'ask',
				input,
				askOutput,
				(ctx, validated) =>
					labelled(validated, async () => {
						admit(validated)
						const { id, promise } = ctx.awakeable()
						await ctx.genericCall({
							service: name,
							method: 'enqueue',
							key: ctx.key,
							parameter: { input: validated, replyTo: id },
							inputSerde: serde.json,
							outputSerde: serde.json,
						})
						/** @type {Promise<import('./Controller.js').TurnEnd>} */
						return promise
					}).then((end) => {
						// The turn labelled its own failure already.
						if (end.status === 'failed')
							throw new TerminalError(
								end.reason ?? 'The turn failed',
								end.code ? { errorCode: end.code } : {},
							)
						const response =
							end.response ??
							shape({ status: end.status, steps: 0, reason: end.reason })
						return end.missedSteering?.length &&
							response &&
							typeof response === 'object' &&
							!Array.isArray(response)
							? { ...response, missedSteering: end.missedSteering }
							: response
					}),
				description ??
					'Runs a turn (now, or when the turns before it end) and waits for its answer.',
			),
			submit: ex(
				'controller',
				'submit',
				input,
				SubmitOutput,
				(ctx, validated) =>
					labelled(validated, async () =>
						route(ctx, config, { message: admit(validated), input: validated }),
					),
				'Starts a turn now when none runs, else queues it; answers at once.',
			),
			enqueue: ex(
				'controller',
				'enqueue',
				EnqueueInput,
				SubmitOutput,
				async (ctx, { input: validated, replyTo }) =>
					route(ctx, config, { message: admit(validated), input: validated, replyTo }),
				undefined,
				{ ingressPrivate: true },
			),
			steer: ex(
				'controller',
				'steer',
				SteerInput,
				SteerOutput,
				async (ctx, { message }) => steer(ctx, config, message),
				'Adds a message to the running turn; one it does not take opens the next turn.',
			),
			interrupt: ex(
				'controller',
				'interrupt',
				InterruptInput,
				InterruptOutput,
				async (ctx, request) => interrupt(ctx, config, request),
				'Stops the running turn (it ends with a summary); a message given with it is the next turn.',
			),
			turnEnded: ex(
				'controller',
				'turnEnded',
				TurnEnd,
				Accepted,
				async (ctx, end) => turnEnded(ctx, config, end),
				undefined,
				{ ingressPrivate: true },
			),
			reset: ex(
				'controller',
				'reset',
				Nothing,
				Nothing,
				async (ctx) => {
					await stopAll(ctx, 'The session was reset')
					ctx.clearAll()
					// One-way: it runs in the session object after the interrupted turn has ended.
					ctx.genericSend({
						service: sessionName,
						method: 'reset',
						key: ctx.key,
						parameter: null,
						inputSerde: serde.json,
					})
					return null
				},
				'Forgets the session: stops its turn, the queue, the conversation and what the controller holds.',
			),
			status: sh(
				'controller',
				'status',
				Nothing,
				StatusOutput,
				async (ctx) => ({ ...(await activity(ctx)), ...(await toSession(ctx, 'state')) }),
				'The running turn and its pending steering, the queue, the requests waiting for a person, the plan, and the tools approved for the rest of the session.',
			),
			answer: sh(
				'controller',
				'answer',
				AnswerInput,
				DeliveredOutput,
				async (ctx, reply) => toSession(ctx, 'answer', reply),
				'Answers a pending approval ({id, approved, reason?}) or question ({id, answer}).',
			),
			history: sh(
				'controller',
				'history',
				HistoryInput,
				HistoryOutput,
				async (ctx, query) => toSession(ctx, 'history', query),
				'The conversation so far, a page at a time.',
			),
		},
		options,
		tracing,
		private: isPrivate,
	})
	return attachCompanions(controller, [turns])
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

/** Agent options from a fixed object, a function, or a generator function of the request (and the turn: `{sandbox}`). */
function resolveOptions(build, validated, turn) {
	return gen(function* () {
		if (typeof build !== 'function') return build
		const value = build(validated, turn)
		// A generator, or an sdk-gen operation (`gen(...)`, `mcpToolSet(...)`): both are iterable, options never are.
		if (value && typeof value[Symbol.iterator] === 'function') return yield* value
		return value
	})
}

/**
 * A shared object handler that validates and publishes its schemas (shared handlers publish through their own options).
 * @param {object} inputSchema
 * @param {object} outputSchema
 * @param {Function} handler
 * @param {string} [description]
 * @param {object} [options] More handler options (retention, `ingressPrivate`, …).
 */
export function shared(inputSchema, outputSchema, handler, description, options = {}) {
	return restate.handlers.object.shared(
		{
			input: new restate.serde.JsonSerde(inputSchema),
			output: new restate.serde.JsonSerde(outputSchema),
			...(description ? { description } : {}),
			...options,
		},
		withValidation(inputSchema, outputSchema, handler),
	)
}

/** An exclusive object handler, as {@link shared}. */
export function exclusive(inputSchema, outputSchema, handler, description, options = {}) {
	return restate.handlers.object.exclusive(
		{
			input: new restate.serde.JsonSerde(inputSchema),
			output: new restate.serde.JsonSerde(outputSchema),
			...(description ? { description } : {}),
			...options,
		},
		withValidation(inputSchema, outputSchema, handler),
	)
}

/**
 * Extra controller handlers with their retention: a `withValidation` handler (a plain function with a contract) becomes an
 * exclusive handler that publishes its contract and carries the retention options; any other is left as it is.
 */
function withRetention(handlers, retentionOf) {
	return Object.fromEntries(
		Object.entries(handlers).map(([handler, fn]) => {
			const contract = typeof fn === 'function' ? handlerContract(fn) : undefined
			const options = retentionOf(handler)
			if (!contract || Object.keys(options).length === 0) return [handler, fn]
			return [
				handler,
				restate.handlers.object.exclusive(
					{
						input: new restate.serde.JsonSerde(contract.input),
						output: new restate.serde.JsonSerde(contract.output),
						...(contract.description ? { description: contract.description } : {}),
						...options,
					},
					fn,
				),
			]
		}),
	)
}

/** Cancellation of the invocation, or an interrupted sdk-gen task: these always propagate. */
export function isCancellation(error) {
	return error instanceof CancelledError || error?.name === 'InterruptedError'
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
