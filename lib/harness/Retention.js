// How long Restate keeps a finished invocation's journal and its idempotency key, per handler of an agent, after the
// reference architecture of `@restatedev/harness` (`retention.ts`). It concerns completed invocations only: a running turn's
// journal and the objects' state are not affected. Short by default: a session's controller sees many small calls, and a
// journal kept for days is storage nobody reads.

/** Nothing kept: reads and internal calls that change nothing worth looking up. */
export const NO_RETENTION = Object.freeze({ journalRetention: 0, idempotencyRetention: 0 })

/** Coordination: no journal, but an idempotency key holds for an hour, so a retried call is not applied twice. */
export const COORDINATION_RETENTION = Object.freeze({
	journalRetention: 0,
	idempotencyRetention: { hours: 1 },
})

/** A turn: its journal (every model and tool call) kept for an hour to look at, and its idempotency key as long. */
export const EXECUTION_RETENTION = Object.freeze({
	journalRetention: { hours: 1 },
	idempotencyRetention: { hours: 1 },
})

/** A caller's request for a turn: ten minutes, so a caller that retries with its key gets the same answer. */
export const ASK_RETENTION = Object.freeze({
	journalRetention: { minutes: 10 },
	idempotencyRetention: { minutes: 10 },
})

/** Steering and interrupting: no journal, a key for ten minutes. */
export const INTERACTION_RETENTION = Object.freeze({
	journalRetention: 0,
	idempotencyRetention: { minutes: 10 },
})

/**
 * The defaults of a session agent, by object and handler: `controller` (the agent's own name, a runner's `configure` and
 * `spec` included) and `turns` (`<name>Turns`).
 */
export const SESSION_RETENTION = Object.freeze({
	controller: Object.freeze({
		ask: ASK_RETENTION,
		submit: ASK_RETENTION,
		steer: INTERACTION_RETENTION,
		interrupt: INTERACTION_RETENTION,
		answer: COORDINATION_RETENTION,
		reset: COORDINATION_RETENTION,
		configure: COORDINATION_RETENTION,
		enqueue: COORDINATION_RETENTION,
		turnEnded: COORDINATION_RETENTION,
		status: NO_RETENTION,
		history: NO_RETENTION,
		spec: NO_RETENTION,
	}),
	turns: Object.freeze({
		turn: EXECUTION_RETENTION,
		reset: COORDINATION_RETENTION,
		answer: COORDINATION_RETENTION,
		state: NO_RETENTION,
		history: NO_RETENTION,
	}),
})

/** The default of a stateless agent: its `ask` runs the whole turn. */
export const SERVICE_RETENTION = Object.freeze({
	service: Object.freeze({ ask: EXECUTION_RETENTION }),
})

/**
 * @typedef {{journalRetention?: number | object, idempotencyRetention?: number | object}} HandlerRetention
 * @typedef {Record<string, Record<string, HandlerRetention>>} RetentionOverrides By object (`controller`, `turns`, or
 *   `service` for a stateless agent), then handler.
 */

/**
 * A function that answers a handler's retention options: the default (`defaults[object][handler]`), then the agent's
 * `journalRetention` on the handler that runs the turn (it has always meant how long a finished turn's journal stays), then
 * the caller's `overrides[object][handler]`, each field over the one before. `overrides === false` drops the defaults.
 * @param {typeof SESSION_RETENTION | typeof SERVICE_RETENTION} defaults
 * @param {RetentionOverrides | false | undefined} overrides
 * @param {{turnHandler: [string, string], journalRetention?: number | object}} turn Where the turn runs (`['turns', 'turn']`).
 * @returns {(object: string, handler: string) => HandlerRetention}
 * @throws {TypeError} If `overrides` is not an object of objects.
 */
export function retentionResolver(defaults, overrides, { turnHandler, journalRetention }) {
	if (overrides !== undefined && overrides !== false) {
		if (!overrides || typeof overrides !== 'object')
			throw new TypeError('retention must be an object by object and handler, or false')
		for (const [object, handlers] of Object.entries(overrides)) {
			if (!handlers || typeof handlers !== 'object')
				throw new TypeError(`retention.${object} must be an object by handler`)
		}
	}
	return (object, handler) => ({
		...(overrides === false ? {} : defaults[object]?.[handler]),
		...(journalRetention !== undefined &&
		object === turnHandler[0] &&
		handler === turnHandler[1]
			? { journalRetention }
			: {}),
		...(overrides ? overrides[object]?.[handler] : {}),
	})
}
