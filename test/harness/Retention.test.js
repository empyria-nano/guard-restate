import { describe, expect, test } from 'bun:test'
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import {
	defineAgentRunner,
	defineHarnessAgent,
	EXECUTION_RETENTION,
	retentionResolver,
	SESSION_RETENTION,
} from '../../harness.js'
import { withCompanions } from '../../index.js'

/** What Restate receives: the SDK's real discovery answer, by service and handler. */
const discovered = async (definition) => {
	const endpoint = createEndpointHandler({
		services: withCompanions([definition]),
		bidirectional: false,
	})
	const answer = await endpoint(
		new Request('http://endpoint/discover', {
			headers: { accept: 'application/vnd.restate.endpointmanifest.v4+json' },
		}),
	)
	const byService = {}
	for (const service of (await answer.json()).services)
		byService[service.name] = Object.fromEntries(
			service.handlers.map((handler) => [handler.name, handler]),
		)
	return byService
}
const HOUR = 3_600_000
const TEN_MINUTES = 600_000
const agent = { model: () => undefined }

describe('retention defaults per handler', () => {
	test('a session agent: turns an hour, ask ten minutes, coordination no journal, reads nothing', async () => {
		const handlers = await discovered(
			defineHarnessAgent({ name: 'R1', memory: 'session', agent }),
		)
		const { R1: controller, R1Turns: turns } = handlers
		expect(turns.turn).toMatchObject({ journalRetention: HOUR, idempotencyRetention: HOUR })
		expect(controller.ask).toMatchObject({
			journalRetention: TEN_MINUTES,
			idempotencyRetention: TEN_MINUTES,
		})
		expect(controller.submit).toMatchObject({ journalRetention: TEN_MINUTES })
		expect(controller.steer).toMatchObject({
			journalRetention: 0,
			idempotencyRetention: TEN_MINUTES,
		})
		expect(controller.turnEnded).toMatchObject({
			journalRetention: 0,
			idempotencyRetention: HOUR,
			ingressPrivate: true,
		})
		for (const read of [controller.status, controller.history, turns.state, turns.history])
			expect(read).toMatchObject({ journalRetention: 0, idempotencyRetention: 0 })
	})

	test('a stateless agent: its ask runs the turn and keeps it an hour', async () => {
		const { R2 } = await discovered(defineHarnessAgent({ name: 'R2', agent }))
		expect(R2.ask).toMatchObject({ journalRetention: HOUR, idempotencyRetention: HOUR })
		expect(R2.ask.input.jsonSchema).toMatchObject({ required: ['prompt'] })
	})

	test('journalRetention sets the turn; retention overrides any handler; false drops the defaults', async () => {
		const { R3: controller, R3Turns: turns } = await discovered(
			defineHarnessAgent({
				name: 'R3',
				memory: 'session',
				agent,
				journalRetention: { days: 2 },
				retention: { controller: { status: { idempotencyRetention: { minutes: 1 } } } },
			}),
		)
		expect(turns.turn.journalRetention).toBe(2 * 24 * HOUR)
		expect(controller.status).toMatchObject({
			journalRetention: 0,
			idempotencyRetention: 60_000,
		})

		const { R4: plain } = await discovered(
			defineHarnessAgent({ name: 'R4', memory: 'session', agent, retention: false }),
		)
		expect(plain.ask.journalRetention).toBeUndefined()
		expect(() => defineHarnessAgent({ name: 'R5', agent, retention: 'short' })).toThrow(
			'retention',
		)
	})

	test("a runner's configure and spec get theirs too", async () => {
		const { Agents } = await discovered(
			defineAgentRunner({ name: 'Agents', llm: { LLM_BASE_URL: 'http://llm.test/v1' } }),
		)
		expect(Agents.configure).toMatchObject({ journalRetention: 0, idempotencyRetention: HOUR })
		expect(Agents.configure.input.jsonSchema).toMatchObject({ type: 'object' })
		expect(Agents.spec).toMatchObject({ journalRetention: 0, idempotencyRetention: 0 })
	})

	test('retentionResolver merges default, journalRetention and override, field by field', () => {
		const resolve = retentionResolver(
			SESSION_RETENTION,
			{ turns: { turn: { idempotencyRetention: 5 } } },
			{ turnHandler: ['turns', 'turn'], journalRetention: 7 },
		)
		expect(resolve('turns', 'turn')).toEqual({ journalRetention: 7, idempotencyRetention: 5 })
		expect(resolve('turns', 'unknown')).toEqual({})
		expect(SESSION_RETENTION.turns.turn).toBe(EXECUTION_RETENTION)
	})
})
