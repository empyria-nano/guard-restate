import { serde } from '@restatedev/restate-sdk'
import { ToolError } from '@restatedev/harness'
import {
	awakeable,
	gen,
	handlerRequest,
	select,
	send,
	sleep,
	state,
} from '@restatedev/restate-sdk-gen'
import { tool } from './Tools.js'
import { requestKey } from './Handler.js'

/** Where a session agent keeps the requests waiting for a person, so `status` can list them and `answer` can check them. */
export const REQUESTS_KEY = 'requests'

/** Where a session agent keeps the tools a person approved for the rest of the session (`approvals({always: true})`). */
export const APPROVED_KEY = 'approved'

/** How long a run waits for a person when nothing else is set: a day. A timeout counts as a "no". */
export const DEFAULT_PERSON_TIMEOUT_MS = 24 * 60 * 60 * 1000

/**
 * @typedef {Object} NotifyTarget A handler told about each request, e.g. one that moves a card to "Needs input" or pings a channel.
 *   It is sent (one-way, journaled) `{id, kind, invocationId, agent, key?, tool?, input?, question?, choices?, details?}`, where `id`
 *   is the awakeable to resolve. The answer comes back through the agent's `answer` handler, or straight through Restate's ingress
 *   (`POST /restate/awakeables/<id>/resolve`).
 * @property {string|{name: string}} service
 * @property {string} handler
 * @property {string} [key] For a virtual object or workflow.
 * @property {boolean} [sameKey] For a virtual object: send to the asking session's own key (e.g. a per-session object that
 *   tracks what the session waits for). Ignored when `key` is set, or when the agent is not keyed.
 *
 * @typedef {Object} PersonOptions
 * @property {NotifyTarget} [notify]
 * @property {NotifyTarget} [settled] A handler told when a request ends, answered or timed out (one-way, journaled):
 *   `{id, kind, outcome: 'answered'|'timeout', invocationId, key?}`. A board moves its card back from "Needs input" there,
 *   whoever answered (the `answer` handler or the ingress), and can decide what an unanswered request means for the run. Not sent
 *   when the turn is cancelled or interrupted while it waits.
 * @property {number} [timeout] Milliseconds; default {@link DEFAULT_PERSON_TIMEOUT_MS}.
 */

/**
 * Asks a person and waits durably: an awakeable, the request recorded in the session's state (in a virtual object only) and sent
 * to `notify`, then the answer or the timeout, whichever comes first. The run suspends while it waits; no process holds it.
 * @param {'approval'|'question'} kind
 * @param {object} request What the person is shown (small JSON).
 * @param {PersonOptions} options
 * @returns {import('@restatedev/restate-sdk-gen').Operation<{answered: true, value: any} | {answered: false}>}
 */
export function askPerson(
	kind,
	request,
	{ notify, settled, timeout = DEFAULT_PERSON_TIMEOUT_MS } = {},
) {
	if (!(Number.isFinite(timeout) && timeout > 0))
		throw new TypeError('timeout must be a positive number of milliseconds')
	return gen(function* () {
		const { id, promise } = awakeable()
		const { id: invocationId } = handlerRequest()
		const key = requestKey()
		const entry = { id, kind, ...request }
		const keyed = typeof key === 'string'
		if (keyed) {
			const pending = (yield* state().get(REQUESTS_KEY)) ?? {}
			state().set(REQUESTS_KEY, { ...pending, [id]: entry })
		}
		const targetKey = (target) => target.key ?? (target.sameKey && keyed ? key : undefined)
		if (notify) {
			const notifyKey = targetKey(notify)
			yield* send({
				service: typeof notify.service === 'string' ? notify.service : notify.service.name,
				method: notify.handler,
				...(notifyKey ? { key: notifyKey } : {}),
				parameter: { ...entry, invocationId, ...(keyed ? { key } : {}) },
				inputSerde: serde.json,
			})
		}
		const tell = (outcome) =>
			settled
				? send({
						service:
							typeof settled.service === 'string'
								? settled.service
								: settled.service.name,
						method: settled.handler,
						...(targetKey(settled) ? { key: targetKey(settled) } : {}),
						parameter: {
							id,
							kind,
							outcome,
							invocationId,
							...(keyed ? { key } : {}),
						},
						inputSerde: serde.json,
					})
				: undefined
		try {
			const winner = yield* select({ answer: promise, timeout: sleep(timeout) })
			if (winner.tag === 'timeout') {
				if (settled) yield* tell('timeout')
				return { answered: false }
			}
			const value = yield* winner.future
			if (settled) yield* tell('answered')
			return { answered: true, value }
		} finally {
			if (keyed) {
				const pending = (yield* state().get(REQUESTS_KEY)) ?? {}
				const { [id]: _done, ...rest } = pending
				if (Object.keys(rest).length === 0) state().clear(REQUESTS_KEY)
				else state().set(REQUESTS_KEY, rest)
			}
		}
	})
}

/**
 * The agent's `onHumanApproval`: every tool call that needs approval (`needsApproval`, a `permissions` rule that says `ask`) asks a
 * person through {@link askPerson}. Approved only on `{approved: true}`; a timeout or anything else is a "no", and the model gets the
 * denial as the call's result. Unlike the harness's default (a bare signal), there is a timeout, and the session's `answer` handler
 * only resolves a request that is still pending.
 *
 * With `always`, the request says `always: true` (the person may approve the tool for good), and an answer
 * `{approved: true, always: true}` approves every later call of that tool without asking: for the rest of the session in a
 * virtual object (kept in its state under {@link APPROVED_KEY}, shown by `status`, forgotten by `reset`), for the rest of the run
 * in a service. Remembered by tool name, as the model calls it. Without `always`, `always` in an answer is ignored.
 * @param {PersonOptions & {always?: boolean}} [options]
 * @returns {{onHumanApproval: (request: import('@restatedev/harness').ApprovalRequest) => import('@restatedev/restate-sdk-gen').Operation<boolean>}}
 */
export function approvals({ always = false, ...options } = {}) {
	// A service has no state: the tools approved for good live as long as this run. Rebuilt the same way on a replay, since it
	// follows only journaled answers.
	const forRun = new Set()
	return {
		onHumanApproval(request) {
			return gen(function* () {
				const tool = request.call.name
				const keyed = requestKey() !== undefined
				if (always) {
					const approved = keyed
						? ((yield* state().get(APPROVED_KEY)) ?? [])
						: [...forRun]
					if (approved.includes(tool)) return true
				}
				const reply = yield* askPerson(
					'approval',
					{
						tool,
						input: request.call.input,
						...(request.question ? { question: request.question } : {}),
						...(request.details !== undefined ? { details: request.details } : {}),
						...(always ? { always: true } : {}),
					},
					options,
				)
				const approved = reply.answered && reply.value?.approved === true
				if (approved && always && reply.value?.always === true) {
					if (keyed) {
						const before = (yield* state().get(APPROVED_KEY)) ?? []
						if (!before.includes(tool)) state().set(APPROVED_KEY, [...before, tool])
					} else forRun.add(tool)
				}
				return approved
			})
		},
	}
}

const QuestionInput = {
	type: 'object',
	properties: {
		question: {
			type: 'string',
			minLength: 1,
			maxLength: 2000,
			description: 'What to ask, in plain words.',
		},
		choices: {
			type: 'array',
			items: { type: 'string', minLength: 1, maxLength: 200 },
			maxItems: 10,
			description: 'Answers to pick from, when there are a few. Leave out for a free answer.',
		},
	},
	required: ['question'],
	additionalProperties: false,
}

const QuestionOutput = {
	type: 'object',
	properties: { answer: { type: 'string' } },
	required: ['answer'],
	additionalProperties: false,
}

/**
 * A tool the model uses to ask a person a question and wait for the answer (OpenCode's question tool): free text, or one of a few
 * `choices`. The person answers with `{answer: '...'}`. A timeout reaches the model as a `timeout` error, so it can go on without.
 * @param {PersonOptions & {description?: string}} [options]
 * @returns {import('@restatedev/harness').Tool<any>}
 */
export function questionTool({ description, ...options } = {}) {
	return tool({
		description:
			description ??
			'Ask a person a question and wait for the answer. Use it only when you cannot go on without their decision or information.',
		input: QuestionInput,
		output: QuestionOutput,
		*execute({ question, choices }) {
			const reply = yield* askPerson(
				'question',
				{ question, ...(choices?.length ? { choices } : {}) },
				options,
			)
			if (!reply.answered)
				throw new ToolError(
					'Nobody answered in time. Go on without the answer, or stop.',
					'timeout',
				)
			const answer = reply.value?.answer
			if (typeof answer !== 'string' || answer === '')
				throw new ToolError('The answer was empty.', 'no_answer')
			return { answer }
		},
	})
}
