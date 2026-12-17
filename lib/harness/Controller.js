import { serde, TerminalError } from '@restatedev/restate-sdk'

// The controller of a session agent (`defineHarnessAgent` with `memory: 'session'`), after the reference architecture of
// `@restatedev/harness` (`agent/turns.ts`): a virtual object keyed like the session whose exclusive handlers are short. It never
// runs a turn itself. When no turn runs, a message starts one: it is sent to the session object's `turn` handler, and the turn
// reports back with `turnEnded`. When one runs, a message is queued, steers the running turn, or interrupts it.
//
// Steering is a Restate signal on the turn's invocation, which the harness reads between steps. A steering message can arrive
// just as a turn ends, too late for it to take. The turn reports the ids of the messages it took (`consumedSteering`), and the
// controller queues the others for the next turn, ahead of the queue, so none is lost.

/** Where the controller keeps the running turn: `{turnId, message, input, startedAt, steering, interrupting, replyTo?}`. */
export const TURN_KEY = 'turn'
/** Where the controller keeps the messages waiting for a turn, oldest first: `[{id, message, input, replyTo?}]`. */
export const QUEUE_KEY = 'queue'
/** The steering and interrupt signals on the turn's invocation. */
export const STEER_SIGNAL = 'steer'
export const INTERRUPT_SIGNAL = 'interrupt'
/** At most this many messages wait for a turn. */
export const MAX_QUEUED = 32
/** At most this many steering messages reach one turn. */
export const MAX_STEERING = 32

/**
 * @typedef {Object} ControllerConfig
 * @property {string} session The session object's name (where `turn`, `reset` and the session's reads are).
 * @property {(ctx: any, input: any) => Promise<any>} [turnInput] What the turn gets as its input, from the request's, when it
 *   starts (e.g. the session's spec at that moment). Default: the request's input.
 * @property {SteeringPolicy} [steering] What happens to steering that reaches no turn. Default: as the reference architecture.
 *
 * @typedef {Object} SteeringPolicy
 * @property {'start' | 'refuse'} [whenIdle] Steering while no turn runs (or the running one is being interrupted): `start` routes
 *   it like a new message (it starts a turn or waits in the queue); `refuse` answers `{delivered: false, reason}` and keeps
 *   nothing. Default `start`. `refuse` is for hosts whose turns belong to a run of their own, which a turn started by steering
 *   would escape.
 * @property {'next-turn' | 'report'} [missed] Steering the turn did not take (it arrived as the turn ended): `next-turn` puts
 *   it at the front of the queue; `report` gives it to whoever waits for that turn as `missedSteering` (`[{id, message}]`) and
 *   starts nothing. Default `next-turn`.
 *
 * @typedef {{id: string, message: string, input: any, replyTo?: string}} Queued
 * @typedef {{turnId: string, message: string, input: any, startedAt: number, steering: {id: string, message: string}[],
 *   interrupting: boolean, replyTo?: string}} Running
 * @typedef {{turnId: string, status: 'completed'|'stopped'|'interrupted'|'failed', reason?: string, code?: number,
 *   response?: any, consumedSteering: string[], missedSteering?: {id: string, message: string}[]}} TurnEnd
 */

const tooMany = (message) => new TerminalError(message, { errorCode: 429 })

/** The running turn, or `undefined`. Works in shared handlers too. */
export async function runningTurn(ctx) {
	return (await ctx.get(TURN_KEY)) ?? undefined
}

/** The queue, oldest first. Works in shared handlers too. */
export async function queued(ctx) {
	return (await ctx.get(QUEUE_KEY)) ?? []
}

function setQueue(ctx, items) {
	if (items.length > 0) ctx.set(QUEUE_KEY, items)
	else ctx.clear(QUEUE_KEY)
}

const newId = (ctx) => ctx.rand.uuidv4().slice(0, 8)

/**
 * Routes a message: it starts a turn when none runs, else it waits at the end of the queue.
 * @param {any} ctx An exclusive handler's context.
 * @param {ControllerConfig} config
 * @param {{message: string, input: any, replyTo?: string}} message
 * @returns {Promise<{decision: 'start', turnId: string} | {decision: 'queue', position: number}>}
 */
export async function route(ctx, config, { message, input, replyTo }) {
	if (!(await runningTurn(ctx))) {
		const turnId = await start(ctx, config, { id: newId(ctx), message, input, replyTo })
		return { decision: 'start', turnId }
	}
	return { decision: 'queue', position: await enqueue(ctx, { message, input, replyTo }) }
}

/** Adds a message to the queue (at the end, or `first`); returns its position, from 1. */
async function enqueue(ctx, { message, input, replyTo }, { first = false } = {}) {
	const items = await queued(ctx)
	if (items.length >= MAX_QUEUED)
		throw tooMany(`At most ${MAX_QUEUED} messages can wait for a turn`)
	const entry = { id: newId(ctx), message, input, ...(replyTo ? { replyTo } : {}) }
	setQueue(ctx, first ? [entry, ...items] : [...items, entry])
	return first ? 1 : items.length + 1
}

/**
 * Starts a turn: sends the message to the session object's `turn` handler (one-way) and records it as running.
 * @returns {Promise<string>} The turn's invocation id.
 */
async function start(ctx, config, { message, input, replyTo }) {
	const turnInput = config.turnInput ? await config.turnInput(ctx, input) : input
	const handle = ctx.genericSend({
		service: config.session,
		method: 'turn',
		key: ctx.key,
		parameter: { message, input: turnInput },
		inputSerde: serde.json,
	})
	const turnId = await handle.invocationId
	/** @type {Running} */
	const running = {
		turnId,
		message,
		input,
		startedAt: await ctx.date.now(),
		steering: [],
		interrupting: false,
		...(replyTo ? { replyTo } : {}),
	}
	ctx.set(TURN_KEY, running)
	return turnId
}

/** Starts the turn at the head of the queue, if there is one. */
async function startNext(ctx, config) {
	const [next, ...rest] = await queued(ctx)
	if (!next) return undefined
	setQueue(ctx, rest)
	return start(ctx, config, next)
}

/**
 * Steers the running turn: the message gets an id and goes to the turn's steering signal as `{message, data: {id}}`, and is
 * recorded as pending until the turn reports it took it. Without a turn to steer (none runs, or it is being interrupted), the
 * message is routed like a new one: it starts a turn or waits in the queue.
 * @returns {Promise<{delivered: true, id: string} | {delivered: false, reason: string, decision: 'start'|'queue', turnId?: string, position?: number}>}
 */
export async function steer(ctx, config, message) {
	const running = await runningTurn(ctx)
	if (!running || running.interrupting) {
		const reason = running ? 'the running turn is being interrupted' : 'no turn is running'
		if (config.steering?.whenIdle === 'refuse') return { delivered: false, reason }
		const routed = await route(ctx, config, {
			message,
			input: running?.input ?? { prompt: message },
		})
		return { delivered: false, reason, ...routed }
	}
	if (running.steering.length >= MAX_STEERING)
		throw tooMany(`The running turn already received ${MAX_STEERING} steering messages`)
	const id = newId(ctx)
	ctx.invocation(running.turnId).signal(STEER_SIGNAL).resolve({ message, data: { id } })
	ctx.set(TURN_KEY, { ...running, steering: [...running.steering, { id, message }] })
	return { delivered: true, id }
}

/**
 * Interrupts the running turn with `reason` (it ends `interrupted`, with a summary). A replacement `message` is queued as the
 * next turn; without a running turn it starts one.
 * @returns {Promise<{delivered: boolean, reason?: string, queued?: boolean, turnId?: string}>}
 */
export async function interrupt(ctx, config, { reason, message }) {
	const running = await runningTurn(ctx)
	if (!running) {
		if (message === undefined) return { delivered: false, reason: 'no turn is running' }
		const routed = await route(ctx, config, { message, input: { prompt: message } })
		return { delivered: false, reason: 'no turn is running', ...routed }
	}
	const sent = !running.interrupting
	if (sent) {
		ctx.invocation(running.turnId).signal(INTERRUPT_SIGNAL).resolve(reason)
		ctx.set(TURN_KEY, { ...running, interrupting: true })
	}
	if (message !== undefined) {
		await enqueue(
			ctx,
			{ message, input: { ...running.input, prompt: message } },
			{ first: true },
		)
		return {
			delivered: sent,
			...(sent ? {} : { reason: 'already interrupting' }),
			queued: true,
		}
	}
	return sent ? { delivered: true } : { delivered: false, reason: 'already interrupting' }
}

/**
 * The turn's end, from the session object. Ignored unless it is the running turn's. Answers whoever waits for that turn,
 * puts the steering it did not take at the front of the queue (or, with `steering.missed: 'report'`, gives it to whoever
 * waits as `missedSteering`), and starts the next turn.
 * @param {TurnEnd} end
 */
export async function turnEnded(ctx, config, end) {
	const running = await runningTurn(ctx)
	if (running?.turnId !== end.turnId) return { accepted: false }
	ctx.clear(TURN_KEY)
	const taken = new Set(end.consumedSteering ?? [])
	const missed = running.steering.filter(({ id }) => !taken.has(id))
	const report = config.steering?.missed === 'report'
	if (running.replyTo)
		ctx.resolveAwakeable(
			running.replyTo,
			report && missed.length > 0 ? { ...end, missedSteering: missed } : end,
		)
	if (!report && missed.length > 0)
		setQueue(ctx, [
			...missed.map(({ id, message }) => ({
				id,
				message,
				input: { ...running.input, prompt: message },
			})),
			...(await queued(ctx)),
		])
	const next = await startNext(ctx, config)
	return { accepted: true, ...(next ? { next } : {}) }
}

/**
 * Stops everything: interrupts the running turn, fails whoever waits for it or for a queued message, and forgets the queue.
 * The caller clears the rest of the state.
 */
export async function stopAll(ctx, reason) {
	const running = await runningTurn(ctx)
	if (running) {
		if (!running.interrupting)
			ctx.invocation(running.turnId).signal(INTERRUPT_SIGNAL).resolve(reason)
		if (running.replyTo) ctx.rejectAwakeable(running.replyTo, reason)
	}
	for (const item of await queued(ctx))
		if (item.replyTo) ctx.rejectAwakeable(item.replyTo, reason)
	ctx.clear(TURN_KEY)
	ctx.clear(QUEUE_KEY)
}

/** What `status` shows of the controller: the running turn and the queue, without inputs and awakeable ids. */
export async function activity(ctx) {
	const running = await runningTurn(ctx)
	return {
		running: running?.turnId ?? null,
		turn: running
			? {
					turnId: running.turnId,
					message: running.message,
					startedAt: running.startedAt,
					interrupting: running.interrupting,
					steering: running.steering,
				}
			: null,
		queue: (await queued(ctx)).map(({ id, message }) => ({ id, message })),
	}
}

/**
 * A run's progress handler that records the ids of the steering messages the run took, then passes every event on.
 * @param {string[]} consumed Filled in as the run goes.
 * @param {import('@restatedev/harness').ProgressHandler<any>} [next]
 */
export function steeringTracker(consumed, next) {
	return (event, context) => {
		if (event?.type === 'steering') {
			const id = event.data && typeof event.data === 'object' ? event.data.id : undefined
			if (typeof id === 'string') consumed.push(id)
		}
		return next ? next(event, context) : emptyOperation()
	}
}

// oxlint-disable-next-line require-yield
function* emptyOperation() {}
