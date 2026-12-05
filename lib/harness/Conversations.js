import { serde } from '@restatedev/restate-sdk'
import { Conversation } from '@restatedev/harness'
import { gen, handlerRequest, run, send } from '@restatedev/restate-sdk-gen'
import { requestKey } from './Handler.js'

/**
 * A harness `Conversation` whose chunks live outside Restate's state: in MongoDB, a bucket, any key-value store. Use it when
 * sessions grow long enough that their history should not sit in the virtual object's state. The harness's own `Conversation`
 * keeps doing the work (chunks of 8 messages, a summary that replaces older messages after compaction, conflict detection), and
 * only its `get`/`set` go to `kv`, each as one journaled step.
 *
 * Keys are the session's own (`<agent>/<session key>/conversation/0`, …): `kv` needs no namespacing of its own. What a run reads
 * is journaled either way (that is how a replay sees the same history), so this saves state, not journal.
 * @param {{get: (key: string, options: {signal: AbortSignal}) => Promise<unknown>, set: (key: string, value: unknown, options: {signal: AbortSignal}) => Promise<void>}} kv
 *   `get` answers `undefined` (or `null`) for a key it does not have. Values are JSON.
 * @param {{stateKey?: string, metaKey?: string}} [options] Passed on to `Conversation`.
 * @returns {import('@restatedev/harness').Conversation}
 */
export function externalConversation(kv, options = {}) {
	if (typeof kv?.get !== 'function' || typeof kv?.set !== 'function') {
		throw new TypeError('externalConversation needs a store with get and set')
	}
	const scoped = (key) => {
		const request = handlerRequest()
		return `${request.target?.service ?? 'agent'}/${requestKey() ?? request.id}/${key}`
	}
	return new Conversation({
		...options,
		store: {
			get: (key) =>
				gen(function* () {
					const full = scoped(key)
					return (
						(yield* run(
							async ({ signal }) => (await kv.get(full, { signal })) ?? null,
							{ name: `conversation-get ${key}` },
						)) ?? undefined
					)
				}),
			set: (key, value) =>
				gen(function* () {
					const full = scoped(key)
					yield* run(
						async ({ signal }) => {
							await kv.set(full, value, { signal })
							return null
						},
						{ name: `conversation-set ${key}` },
					)
				}),
		},
	})
}

/** Which progress events {@link progressTo} forwards when no filter is given: what a board or a chat shows. */
export const DEFAULT_PROGRESS_EVENTS = [
	'step',
	'tool-start',
	'tool-progress',
	'tool-end',
	'steering',
	'handoff',
	'compaction',
]

/**
 * The run's `onProgress` handler that publishes each event to a pubsub object (`definePubsub`), one-way and journaled, so a relay
 * can stream it to a browser (SSE through `pubsubClient`). The topic defaults to the session key (or, for a service, the
 * invocation id): one stream per session.
 *
 * Events carry tool inputs and results as the model sees them; pass `map` to cut them down (or return `undefined` to drop one).
 * @param {string} pubsub The pubsub object's name.
 * @param {{topic?: string | ((context: any) => string), events?: string[], map?: (event: import('@restatedev/harness').ProgressEvent) => unknown}} [options]
 * @returns {import('@restatedev/harness').ProgressHandler<any>}
 */
export function progressTo(pubsub, { topic, events = DEFAULT_PROGRESS_EVENTS, map } = {}) {
	if (typeof pubsub !== 'string' || pubsub === '')
		throw new TypeError('progressTo needs the pubsub object name')
	const wanted = new Set(events)
	return (event, context) =>
		gen(function* () {
			if (!wanted.has(event.type)) return
			const message = map ? map(event) : event
			if (message === undefined) return
			const request = handlerRequest()
			const key =
				typeof topic === 'function' ? topic(context) : (topic ?? requestKey() ?? request.id)
			yield* send({
				service: pubsub,
				method: 'publish',
				key,
				parameter: message,
				inputSerde: serde.json,
			})
		})
}
