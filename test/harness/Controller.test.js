import { describe, expect, test } from 'bun:test'
import {
	activity,
	interrupt,
	MAX_QUEUED,
	MAX_STEERING,
	QUEUE_KEY,
	route,
	steer,
	steeringTracker,
	stopAll,
	TURN_KEY,
	turnEnded,
} from '../../harness.js'

/** A controller's context: state, one-way sends with invocation ids, signals and awakeables, all recorded. */
function controllerCtx(key = 's1') {
	const state = {}
	const sends = []
	const signals = []
	const resolved = []
	const rejected = []
	let ids = 0
	let invocations = 0
	return {
		key,
		state,
		sends,
		signals,
		resolved,
		rejected,
		rand: { uuidv4: () => `id${++ids}`.padEnd(8, '-') + '-0000' },
		date: { now: async () => 1000 },
		get: async (name) => (name in state ? structuredClone(state[name]) : null),
		set: (name, value) => {
			state[name] = structuredClone(value)
		},
		clear: (name) => {
			delete state[name]
		},
		genericSend: (send) => {
			sends.push(send)
			return { invocationId: Promise.resolve(`inv_${++invocations}`) }
		},
		invocation: (id) => ({
			signal: (name) => ({
				resolve: (value) => signals.push({ id, name, value }),
			}),
		}),
		resolveAwakeable: (id, value) => resolved.push({ id, value }),
		rejectAwakeable: (id, reason) => rejected.push({ id, reason }),
	}
}

const config = { session: 'AgentTurns' }
const ask = (message) => ({ message, input: { prompt: message } })

describe('the controller', () => {
	test('a message starts a turn when idle and queues when busy, first in first out', async () => {
		const ctx = controllerCtx()
		expect(await route(ctx, config, ask('one'))).toEqual({ decision: 'start', turnId: 'inv_1' })
		expect(ctx.sends[0]).toMatchObject({
			service: 'AgentTurns',
			method: 'turn',
			key: 's1',
			parameter: { message: 'one', input: { prompt: 'one' } },
		})
		expect(await route(ctx, config, ask('two'))).toEqual({ decision: 'queue', position: 1 })
		expect(await route(ctx, config, ask('three'))).toEqual({ decision: 'queue', position: 2 })
		expect(ctx.sends).toHaveLength(1)

		expect(
			await turnEnded(ctx, config, {
				turnId: 'inv_1',
				status: 'completed',
				consumedSteering: [],
			}),
		).toEqual({ accepted: true, next: 'inv_2' })
		expect(ctx.sends[1].parameter.message).toBe('two')
		expect((await activity(ctx)).queue.map((q) => q.message)).toEqual(['three'])
	})

	test('turnInput shapes the turn when it starts, not when it is queued', async () => {
		const ctx = controllerCtx()
		let spec = 'v1'
		const withSpec = { ...config, turnInput: async (_ctx, input) => ({ ...input, spec }) }
		await route(ctx, withSpec, ask('one'))
		await route(ctx, withSpec, ask('two'))
		spec = 'v2'
		await turnEnded(ctx, withSpec, {
			turnId: 'inv_1',
			status: 'completed',
			consumedSteering: [],
		})
		expect(ctx.sends.map((s) => s.parameter.input.spec)).toEqual(['v1', 'v2'])
		// What the controller keeps is the request; the spec is only in the turn's own request.
		expect(ctx.state[TURN_KEY].input).toEqual({ prompt: 'two' })
	})

	test('the end of another turn is ignored', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, ask('one'))
		expect(
			await turnEnded(ctx, config, {
				turnId: 'inv_9',
				status: 'completed',
				consumedSteering: [],
			}),
		).toEqual({ accepted: false })
		expect((await activity(ctx)).running).toBe('inv_1')
	})

	test('steering gets an id and the signal shape; what the turn did not take opens the next turns', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, { message: 'one', input: { prompt: 'one', extra: 1 } })
		await route(ctx, config, ask('queued'))
		const first = await steer(ctx, config, 'use Fahrenheit')
		const second = await steer(ctx, config, 'and be brief')
		expect(first).toEqual({ delivered: true, id: 'id3-----' })
		expect(ctx.signals).toEqual([
			{
				id: 'inv_1',
				name: 'steer',
				value: { message: 'use Fahrenheit', data: { id: 'id3-----' } },
			},
			{
				id: 'inv_1',
				name: 'steer',
				value: { message: 'and be brief', data: { id: 'id4-----' } },
			},
		])
		expect((await activity(ctx)).turn.steering).toEqual([
			{ id: 'id3-----', message: 'use Fahrenheit' },
			{ id: 'id4-----', message: 'and be brief' },
		])
		// The turn took the first; the second arrived as it ended.
		await turnEnded(ctx, config, {
			turnId: 'inv_1',
			status: 'completed',
			consumedSteering: [first.id],
		})
		expect(ctx.sends[1].parameter).toEqual({
			message: 'and be brief',
			input: { prompt: 'and be brief', extra: 1 },
		})
		expect((await activity(ctx)).queue.map((q) => q.message)).toEqual(['queued'])
		expect(second.id).toBe('id4-----')
	})

	test('steering without a running turn starts one', async () => {
		const ctx = controllerCtx()
		expect(await steer(ctx, config, 'hello')).toEqual({
			delivered: false,
			reason: 'no turn is running',
			decision: 'start',
			turnId: 'inv_1',
		})
	})

	test('steering policy refuse: no turn is started by steering', async () => {
		const ctx = controllerCtx()
		const refuse = { ...config, steering: { whenIdle: 'refuse' } }
		expect(await steer(ctx, refuse, 'hello')).toEqual({
			delivered: false,
			reason: 'no turn is running',
		})
		expect(ctx.sends).toEqual([])
		expect(ctx.state[QUEUE_KEY] ?? []).toEqual([])
		await route(ctx, refuse, ask('one'))
		await interrupt(ctx, refuse, { reason: 'stop' })
		expect(await steer(ctx, refuse, 'late')).toEqual({
			delivered: false,
			reason: 'the running turn is being interrupted',
		})
		expect(ctx.sends.length).toBe(1)
	})

	test('steering policy report: missed steering goes to whoever waits, no turn starts', async () => {
		const ctx = controllerCtx()
		const report = { ...config, steering: { missed: 'report' } }
		await route(ctx, report, { ...ask('one'), replyTo: 'awk_1' })
		const taken = await steer(ctx, report, 'taken')
		const late = await steer(ctx, report, 'too late')
		const end = { turnId: 'inv_1', status: 'completed', consumedSteering: [taken.id] }
		await turnEnded(ctx, report, end)
		expect(ctx.resolved).toEqual([
			{
				id: 'awk_1',
				value: { ...end, missedSteering: [{ id: late.id, message: 'too late' }] },
			},
		])
		expect(ctx.sends.length).toBe(1)
		expect(ctx.state[TURN_KEY]).toBeUndefined()
	})

	test('steering an interrupted turn queues the message instead', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, ask('one'))
		await interrupt(ctx, config, { reason: 'stop' })
		expect(await steer(ctx, config, 'late')).toMatchObject({
			delivered: false,
			reason: 'the running turn is being interrupted',
			decision: 'queue',
			position: 1,
		})
	})

	test('interrupt signals once; a replacement is the next turn', async () => {
		const ctx = controllerCtx()
		expect(await interrupt(ctx, config, { reason: 'nothing' })).toEqual({
			delivered: false,
			reason: 'no turn is running',
		})
		await route(ctx, config, ask('one'))
		await route(ctx, config, ask('two'))
		expect(
			await interrupt(ctx, config, { reason: 'changed my mind', message: 'instead' }),
		).toEqual({ delivered: true, queued: true })
		expect(ctx.signals).toEqual([{ id: 'inv_1', name: 'interrupt', value: 'changed my mind' }])
		expect(await interrupt(ctx, config, { reason: 'again' })).toEqual({
			delivered: false,
			reason: 'already interrupting',
		})
		expect(ctx.signals).toHaveLength(1)
		expect((await activity(ctx)).turn.interrupting).toBe(true)
		await turnEnded(ctx, config, {
			turnId: 'inv_1',
			status: 'interrupted',
			consumedSteering: [],
		})
		expect(ctx.sends[1].parameter.message).toBe('instead')
	})

	test('interrupt with a replacement and no running turn starts it', async () => {
		const ctx = controllerCtx()
		expect(await interrupt(ctx, config, { reason: 'x', message: 'go' })).toMatchObject({
			delivered: false,
			decision: 'start',
		})
	})

	test('whoever waits for a turn gets its end', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, { ...ask('one'), replyTo: 'awk_1' })
		await route(ctx, config, { ...ask('two'), replyTo: 'awk_2' })
		const end = {
			turnId: 'inv_1',
			status: 'completed',
			response: { ok: 1 },
			consumedSteering: [],
		}
		await turnEnded(ctx, config, end)
		expect(ctx.resolved).toEqual([{ id: 'awk_1', value: end }])
		expect(ctx.state[TURN_KEY].replyTo).toBe('awk_2')
	})

	test('limits: 32 queued messages, 32 steering messages per turn', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, ask('running'))
		for (let i = 0; i < MAX_QUEUED; i++) await route(ctx, config, ask(`q${i}`))
		await expect(route(ctx, config, ask('one too many'))).rejects.toMatchObject({ code: 429 })
		for (let i = 0; i < MAX_STEERING; i++) await steer(ctx, config, `s${i}`)
		await expect(steer(ctx, config, 'one too many')).rejects.toMatchObject({ code: 429 })
	})

	test('stopAll interrupts, fails whoever waits and forgets the queue', async () => {
		const ctx = controllerCtx()
		await route(ctx, config, { ...ask('one'), replyTo: 'awk_1' })
		await route(ctx, config, { ...ask('two'), replyTo: 'awk_2' })
		await stopAll(ctx, 'reset')
		expect(ctx.signals).toEqual([{ id: 'inv_1', name: 'interrupt', value: 'reset' }])
		expect(ctx.rejected.map((r) => r.id)).toEqual(['awk_1', 'awk_2'])
		expect(ctx.state[TURN_KEY]).toBeUndefined()
		expect(ctx.state[QUEUE_KEY]).toBeUndefined()
	})

	test('steeringTracker records the ids the run took and passes every event on', async () => {
		const consumed = []
		const seen = []
		const tracker = steeringTracker(consumed, (event) => {
			seen.push(event.type)
			return [][Symbol.iterator]()
		})
		for (const event of [
			{ type: 'step', step: 1 },
			{ type: 'steering', message: 'a', data: { id: 'x1' } },
			{ type: 'steering', message: 'b' },
		])
			for (const _ of tracker(event)) void _
		expect(consumed).toEqual(['x1'])
		expect(seen).toEqual(['step', 'steering', 'steering'])
		// Without a handler of its own it is still an operation.
		expect([...steeringTracker([])({ type: 'step' })]).toEqual([])
	})
})
