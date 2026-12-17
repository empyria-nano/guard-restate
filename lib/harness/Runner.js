import { TerminalError } from '@restatedev/restate-sdk'
import { execute } from '@restatedev/restate-sdk-gen'
import { withValidation } from '../Validation.js'
import { defineHarnessAgent, HarnessAskInput, shared } from './Agent.js'
import { AgentSpecSchema, agentOptionsFor, assertRunnable } from './AgentSpec.js'
import { checkPatterns, guardsOf, verifyGuards } from './Guardrails.js'
import { retentionResolver, SESSION_RETENTION } from './Retention.js'

/** Where a session runner keeps its spec. */
export const SPEC_KEY = 'spec'

/** What a stateless runner's `ask` takes: the spec and the prompt, together. */
export const AgentRunInput = {
	type: 'object',
	properties: {
		spec: AgentSpecSchema,
		prompt: { type: 'string', minLength: 1 },
	},
	required: ['spec', 'prompt'],
	additionalProperties: false,
}

const Configured = {
	type: 'object',
	properties: { configured: { const: true } },
	required: ['configured'],
	additionalProperties: false,
}
const StoredSpec = { anyOf: [AgentSpecSchema, { type: 'null' }] }

/**
 * @typedef {import('./AgentSpec.js').RunnerConfig & {
 *   memory?: 'session'|'none',
 *   conversation?: (input: any) => import('@restatedev/harness').ConversationBackend,
 *   onProgress?: import('@restatedev/harness').ProgressHandler<any>,
 *   description?: string,
 *   retryPolicy?: import('@restatedev/restate-sdk').RetryPolicy,
 *   tracing?: boolean,
 *   private?: boolean,
 *   inactivityTimeout?: number | object,
 *   abortTimeout?: number | object,
 *   journalRetention?: number | object,
 *   retention?: import('./Retention.js').RetentionOverrides | false,
 * }} AgentRunnerSpec
 */

/**
 * A generic agent: one Restate building block whose agents are described by data (an `AgentSpec`), as a cron object's jobs
 * are, instead of written as code. The spec says which model, skills, MCP servers, services, permissions and guardrails an
 * agent has; the runner decides what each name means and what may be named at all (models, skill store, MCP servers, service
 * and guard allowlists, patterns), so a spec picks from what the endpoint allows and gets exactly that, or does not run.
 *
 * - `memory: 'session'` (default): a session agent of `defineHarnessAgent` (a controller and `<name>Turns`). `configure(spec)`
 *   checks and stores the spec in the controller (it applies from the next turn: each turn gets the spec of its start in its
 *   request); `spec` returns it; `ask({prompt})` runs a turn with it; and every session handler (`submit`, `status`, `steer`,
 *   `interrupt`, `answer`, `history`, `reset`; `reset` also forgets the spec).
 * - `memory: 'none'`: a service whose `ask({spec, prompt})` runs one turn with the spec it is given.
 *
 * A spec with problems is refused with one 400 that lists them all, before anything connects. Shell and files need the
 * runner's `sandbox` provider (session memory), granted per spec with `sandbox: {files, commands}`.
 * @param {AgentRunnerSpec} spec
 * @returns {ReturnType<typeof defineHarnessAgent>}
 * @throws {TypeError} If the runner's own configuration is invalid.
 */
export function defineAgentRunner(spec) {
	const {
		name,
		memory = 'session',
		conversation,
		onProgress,
		description,
		retryPolicy,
		tracing,
		private: isPrivate,
		inactivityTimeout,
		abortTimeout,
		journalRetention,
		retention,
		steering,
		...runnerConfig
	} = spec ?? {}
	const runner = { name, ...runnerConfig }
	if (typeof name !== 'string' || name === '')
		throw new TypeError('defineAgentRunner needs a name')
	if (!runner.llm?.LLM_BASE_URL && typeof runner.createModel !== 'function')
		throw new TypeError(`Agent runner '${name}' needs an LLM env (readLlmEnv()) or createModel`)
	if (runner.models !== undefined) {
		if (
			!runner.models ||
			typeof runner.models !== 'object' ||
			Object.keys(runner.models).length === 0
		)
			throw new TypeError(`Agent runner '${name}': models must name at least one model`)
		if (runner.defaultModel !== undefined && !Object.hasOwn(runner.models, runner.defaultModel))
			throw new TypeError(`Agent runner '${name}': defaultModel is not in models`)
	}
	if (runner.patterns !== undefined) checkPatterns(runner.patterns)
	for (const [option, value] of [
		['services', runner.services],
		['guards', runner.guards],
	]) {
		if (
			value !== undefined &&
			!(Array.isArray(value) && value.every((v) => typeof v === 'string'))
		)
			throw new TypeError(`Agent runner '${name}': ${option} must be an array of globs`)
	}
	if (
		runner.mcp !== undefined &&
		typeof runner.mcp !== 'function' &&
		(!runner.mcp || typeof runner.mcp !== 'object')
	)
		throw new TypeError(
			`Agent runner '${name}': mcp must be a registry object or a function of the spec`,
		)
	for (const [option, value] of [
		['readText', runner.readText],
		['readContext', runner.readContext],
	]) {
		if (value !== undefined && typeof value !== 'function')
			throw new TypeError(`Agent runner '${name}': ${option} must be a function`)
	}
	const common = {
		name,
		description,
		retryPolicy,
		tracing,
		private: isPrivate,
		onProgress,
		inactivityTimeout,
		abortTimeout,
		journalRetention,
		retention,
	}

	if (memory === 'none') {
		if (runner.sandbox !== undefined)
			throw new TypeError(`Agent runner '${name}': a sandbox needs memory: 'session'`)
		return defineHarnessAgent({
			...common,
			memory: 'none',
			input: AgentRunInput,
			agent: (input) => agentOptionsFor(input.spec, runner),
		})
	}
	if (memory !== 'session')
		throw new TypeError(`Agent runner '${name}': memory must be 'session' or 'none'`)

	return defineHarnessAgent({
		...common,
		memory: 'session',
		conversation,
		...(steering !== undefined ? { steering } : {}),
		...(runner.sandbox !== undefined ? { sandbox: runner.sandbox } : {}),
		input: HarnessAskInput,
		// The spec at the turn's start goes into the turn's request (recorded, so rules decide the same on replay); a spec
		// configured while a turn runs applies from the next one.
		turnInput: async (ctx, input) => {
			const stored = await ctx.get(SPEC_KEY)
			return stored ? { ...input, spec: stored } : input
		},
		agent: (input, turn) => {
			if (!input?.spec) {
				throw new TerminalError(
					`Agent '${name}': configure the session with a spec first`,
					{
						errorCode: 409,
					},
				)
			}
			return agentOptionsFor(input.spec, runner, turn)
		},
		handlers: {
			configure: withValidation(
				AgentSpecSchema,
				Configured,
				async (ctx, agentSpec) => {
					assertRunnable(agentSpec, runner)
					await execute(
						ctx,
						verifyGuards(runner.adminUrl, guardsOf(agentSpec.guardrails ?? [])),
					)
					ctx.set(SPEC_KEY, agentSpec)
					return { configured: true }
				},
				{
					description:
						"Checks and stores the session's agent spec; it applies from the next turn.",
				},
			),
			spec: shared(
				{ type: ['object', 'null'] },
				StoredSpec,
				async (ctx) => (await ctx.get(SPEC_KEY)) ?? null,
				"The session's agent spec, or null.",
				retentionResolver(SESSION_RETENTION, retention, {
					turnHandler: ['turns', 'turn'],
				})('controller', 'spec'),
			),
		},
	})
}
