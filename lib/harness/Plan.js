import { state } from '@restatedev/restate-sdk-gen'
import { tool } from './Tools.js'
import { requestKey } from './Handler.js'

/** Where a session agent keeps its plan, so the shared `status` handler can show it while the run goes on. */
export const PLAN_KEY = 'plan'

const STATUSES = ['pending', 'in_progress', 'completed', 'cancelled']

export const PlanInput = {
	type: 'object',
	properties: {
		items: {
			type: 'array',
			minItems: 1,
			maxItems: 30,
			description: 'The whole plan, in order. Each call replaces the previous plan.',
			items: {
				type: 'object',
				properties: {
					content: { type: 'string', minLength: 1, maxLength: 300 },
					status: { type: 'string', enum: STATUSES },
				},
				required: ['content', 'status'],
				additionalProperties: false,
			},
		},
	},
	required: ['items'],
	additionalProperties: false,
}

const PlanOutput = {
	type: 'object',
	properties: { steps: { type: 'integer' }, done: { type: 'integer' } },
	required: ['steps', 'done'],
	additionalProperties: false,
}

/**
 * A planning tool, like OpenCode's todo list: the model writes its plan as a list of steps with a status and rewrites it as it goes.
 * Each call replaces the plan; in a virtual object the plan is kept in the session's state (`plan`), where the agent's shared
 * `status` handler reads it during the run, and every change is reported to the run's `onProgress` as a `tool-progress` event
 * `{plan: items}`, so a board or a chat can show it live.
 * @param {{description?: string}} [options]
 * @returns {import('@restatedev/harness').Tool<any>}
 */
export function planTool({ description } = {}) {
	return tool({
		description:
			description ??
			'Write down your plan as a list of steps, then keep it current: mark a step in_progress when you start it and completed when it is done. Send the whole list every time.',
		input: PlanInput,
		output: PlanOutput,
		*execute({ items }, context) {
			if (requestKey() !== undefined) state().set(PLAN_KEY, items)
			yield* context.progress({ plan: items })
			return {
				steps: items.length,
				done: items.filter((item) => item.status === 'completed').length,
			}
		},
	})
}
