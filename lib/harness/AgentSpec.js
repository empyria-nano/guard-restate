import { TerminalError } from '@restatedev/restate-sdk'
import { gen, run } from '@restatedev/restate-sdk-gen'
import { createValidator } from '@empyria/common'
import { instructionsFrom, mcpToolSet, serviceTools } from './Connect.js'
import {
	GuardrailSchema,
	guardrailHooks,
	guardrailProblems,
	guardsOf,
	verifyGuards,
} from './Guardrails.js'
import { harnessModelOptions, modelLimits } from './Model.js'
import { compileRule, globToRegExp } from './Permissions.js'
import { approvals, questionTool } from './Person.js'
import { planTool } from './Plan.js'
import { sandboxTools } from './SandboxTools.js'
import { agentOutput, jsonChecker } from './Schema.js'
import { skillTool } from './SkillTool.js'
import { textSkills } from './Skills.js'

/** Upper bounds a spec's `limits` may ask for, unless the runner sets its own. */
export const DEFAULT_MAX_SPEC_LIMITS = Object.freeze({ maxSteps: 100, maxToolCalls: 512 })

const names = {
	type: 'array',
	items: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
	maxItems: 64,
	uniqueItems: true,
}

/**
 * An agent described by data: what a caller may say, the runner deciding what each name means. Field names follow the fluamus
 * card where they mean the same (`model`, `context`, `skills`, `mcp`, `mcpClaims`, `allowQuestions`, `answerTimeoutMinutes`).
 */
export const AgentSpecSchema = {
	type: 'object',
	properties: {
		// What guards and logs call the agent; the runner's name if absent.
		name: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
		// A model of the runner's catalogue; the runner's default if absent.
		model: { type: 'string', minLength: 1, maxLength: 128 },
		// A context document the runner loads (`readContext`), put before `instructions`.
		context: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,128}$' },
		instructions: { type: 'string', maxLength: 50_000 },
		// Skills the model reads and follows itself (`textSkills`).
		skills: names,
		// Skills with schema files, each a typed tool run by a sub-agent (`skillTool`).
		skillTools: names,
		// MCP servers of the runner's registry, and what each is told about the run.
		mcp: names,
		mcpClaims: { type: 'object', additionalProperties: { type: 'object' } },
		// Restate handlers as tools, `Service/handler`, within the runner's allowlist.
		services: {
			type: 'array',
			items: { type: 'string', pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' },
			maxItems: 64,
			uniqueItems: true,
		},
		plan: { type: 'boolean' },
		// The session's persistent workspace, from the runner's sandbox provider: reading files, writing them, running commands.
		sandbox: {
			type: 'object',
			properties: {
				files: { enum: [false, 'read', 'write'] },
				commands: { type: 'boolean' },
			},
			additionalProperties: false,
		},
		// Code mode: the model may write one JavaScript program (QuickJS: no files, no network) that calls its tools and returns
		// a compact result. Each tool call in it is journaled and passes the same permissions, guardrails and approvals.
		codeMode: { type: 'boolean' },
		allowQuestions: { type: 'boolean' },
		// A person who approves a call may approve that tool for the rest of the session (`always: true` in the answer).
		approveAlways: { type: 'boolean' },
		answerTimeoutMinutes: { type: 'integer', minimum: 1, maximum: 10_080 },
		permissions: {
			type: 'array',
			maxItems: 64,
			items: {
				type: 'object',
				properties: {
					tool: { type: 'string', minLength: 1, maxLength: 128 },
					field: { type: 'string', minLength: 1, maxLength: 64 },
					pattern: { type: 'string', minLength: 1, maxLength: 256 },
					effect: { type: 'string', enum: ['allow', 'deny', 'ask'] },
					reason: { type: 'string', minLength: 1, maxLength: 500 },
				},
				required: ['tool', 'effect'],
				additionalProperties: false,
			},
		},
		guardrails: { type: 'array', items: GuardrailSchema, maxItems: 64 },
		// Small data every guard receives (a tenant, a policy id); never shown to the model.
		guardContext: {},
		// What the host knows about the run (a card, its owner): only the runner's own functions see it (an `mcp` function),
		// never the model and never a guard.
		host: { type: 'object' },
		// JSON Schema of the structured answer.
		output: { type: 'object' },
		limits: {
			type: 'object',
			properties: {
				maxSteps: { type: 'integer', minimum: 1 },
				maxToolCalls: { type: 'integer', minimum: 1 },
			},
			additionalProperties: false,
		},
	},
	additionalProperties: false,
}

/**
 * @typedef {{url: string, headers?: Record<string, string>, claimsHeader?: string, claims?: object, allow?: string[], protocol?: string, timeoutMs?: number}} McpDefinition
 *
 * @typedef {Object} RunnerConfig What the endpoint decides, never the spec (see `defineAgentRunner`).
 * @property {string} name
 * @property {object} [llm] The LLM env (`readLlmEnv()`); models are `harnessModel`s over it.
 * @property {(modelId: string | undefined) => import('@restatedev/harness').Model} [createModel] Instead of `llm`: how a model
 *   ID becomes a harness model (another provider, a scripted model in tests). `undefined` when the runner has no catalogue.
 * @property {Record<string, {id?: string, limit?: {context?: number, input?: number, output?: number}}>} [models] The model
 *   catalogue by the name a spec uses; `id` is the endpoint's model ID (the name itself if absent). Without a catalogue only
 *   the env's model runs and a spec may not name one.
 * @property {string} [defaultModel] A catalogue name; the first one if absent.
 * @property {(path: string, options: {signal: AbortSignal}) => Promise<string | undefined | null>} [readText] The skill store.
 * @property {string} [skillsPrefix] Before every skill path; default `skills/`.
 * @property {(name: string, options: {signal: AbortSignal}) => Promise<string | undefined>} [readContext]
 * @property {Record<string, McpDefinition> | ((spec: object) => Promise<Record<string, {url: string, headers?: Record<string, string>, allow?: string[], protocol?: string, timeoutMs?: number}>>)} [mcp]
 *   The MCP servers a spec may name. `claims`: JSON Schema of what a spec must tell the server (`mcpClaims`), sent as JSON in
 *   `claimsHeader`. Or a function of the spec that answers the servers of this run, address and headers each (a host whose
 *   headers depend on the run: a signed token, claims it builds from `spec.host`). It is called once per turn as a journaled
 *   step, only for a spec that names MCP servers, and decides what may be named: it must answer every server the spec names, and
 *   throw a `TerminalError` for one it refuses. `specProblems` then leaves `mcp` and `mcpClaims` to it.
 * @property {string} [adminUrl] The Restate admin API, for `services` and guards.
 * @property {string[]} [services] Globs over `Service/handler` a spec may name.
 * @property {string[]} [guards] Globs over `Service/handler` a spec's guardrails may call.
 * @property {Record<string, RegExp>} [patterns] Named patterns for guardrails (each runner brings its own).
 * @property {{onError?: 'reject'|'fail', onReject?: 'retry'|'fail'}} [guardDefaults]
 * @property {{maxSteps?: number, maxToolCalls?: number}} [maxLimits] Over {@link DEFAULT_MAX_SPEC_LIMITS}.
 * @property {import('./Person.js').PersonOptions} [person] How approvals and questions reach a person.
 * @property {import('./Sandbox.js').SandboxProvider} [sandbox] The provider of each session's workspace (session memory
 *   only); a spec grants its tools with `sandbox: {files, commands}`.
 */

/**
 * Everything wrong with a spec for this runner, as readable lines; empty when it can run. Names the runner does not have are
 * problems, never skipped: an agent gets exactly what its spec says or does not run.
 * @param {object} spec Already valid against {@link AgentSpecSchema}.
 * @param {RunnerConfig} runner
 * @returns {string[]}
 */
export function specProblems(spec, runner) {
	const problems = []
	const { models, services = [], maxLimits = {} } = runner
	// A function of the spec decides for itself which servers and claims it takes (when it is called, per turn).
	const mcp = typeof runner.mcp === 'function' ? null : (runner.mcp ?? {})
	if (spec.model !== undefined) {
		if (!models) problems.push('This runner has one model; the spec may not name one')
		else if (!Object.hasOwn(models, spec.model))
			problems.push(`The runner has no model '${spec.model}'`)
	}
	if (spec.sandbox && (spec.sandbox.files || spec.sandbox.commands) && !runner.sandbox)
		problems.push('This runner has no sandbox')
	if (spec.context !== undefined && typeof runner.readContext !== 'function')
		problems.push('This runner has no context documents')
	if ((spec.skills?.length || spec.skillTools?.length) && typeof runner.readText !== 'function')
		problems.push('This runner has no skill store')
	for (const server of mcp ? (spec.mcp ?? []) : []) {
		const definition = mcp[server]
		if (!definition) {
			problems.push(`The runner has no MCP server '${server}'`)
			continue
		}
		if (definition.claims) {
			const claims = spec.mcpClaims?.[server]
			const verdict =
				claims === undefined ? undefined : jsonChecker(definition.claims)(claims)
			if (!verdict) problems.push(`The MCP server '${server}' needs mcpClaims`)
			else if (!verdict.valid)
				problems.push(`mcpClaims of '${server}' do not fit: ${verdict.message}`)
		}
	}
	for (const server of Object.keys(spec.mcpClaims ?? {})) {
		if (!(spec.mcp ?? []).includes(server))
			problems.push(`mcpClaims name '${server}', which is not in mcp`)
		else if (mcp?.[server] && !mcp[server].claims)
			problems.push(`The MCP server '${server}' takes no claims`)
	}
	if (spec.services?.length) {
		if (!runner.adminUrl) problems.push('This runner offers no services')
		const allowed = services.map((glob) => globToRegExp(glob))
		for (const target of spec.services) {
			if (!allowed.some((glob) => glob.test(target)))
				problems.push(`The runner does not allow the service ${target}`)
		}
	}
	;(spec.permissions ?? []).forEach((rule, index) => {
		try {
			compileRule(rule, index)
		} catch (error) {
			problems.push(error.message)
		}
	})
	problems.push(
		...guardrailProblems(spec.guardrails ?? [], {
			patterns: runner.patterns,
			guards: runner.guards,
		}),
	)
	if (guardsOf(spec.guardrails ?? []).length > 0 && !runner.adminUrl)
		problems.push('This runner cannot check guards (no adminUrl)')
	const caps = { ...DEFAULT_MAX_SPEC_LIMITS, ...maxLimits }
	for (const [limit, value] of Object.entries(spec.limits ?? {})) {
		if (value > caps[limit])
			problems.push(`limits.${limit} is over the runner's ${caps[limit]}`)
	}
	if (spec.output !== undefined) {
		try {
			createValidator(spec.output)
		} catch (error) {
			problems.push(`output is not a usable JSON Schema: ${error.message}`)
		}
	}
	return problems
}

/** Throws the spec's problems as one 400, or does nothing. */
export function assertRunnable(spec, runner) {
	const problems = specProblems(spec, runner)
	if (problems.length > 0) {
		throw new TerminalError(`The agent spec cannot run: ${problems.join('; ')}`, {
			errorCode: 400,
		})
	}
}

/** The model a spec runs on: `{id, limit?}` from the catalogue, or the env's own model. */
function modelOf(spec, runner) {
	if (!runner.models) return { id: undefined }
	const name = spec.model ?? runner.defaultModel ?? Object.keys(runner.models)[0]
	const entry = runner.models[name] ?? {}
	return { id: entry.id ?? name, limit: entry.limit }
}

/** A spec's `permissions` as `tool` guardrails, so they share one chain and keep "the last match decides" (5, point 4). */
export function permissionEntries(rules = []) {
	return rules.map(({ tool, field, pattern, effect, reason }) => {
		const matcher = pattern === undefined ? true : { glob: pattern }
		const base = {
			on: 'tool',
			tools: tool,
			...(field ? { field } : {}),
			...(reason ? { reason } : {}),
		}
		if (effect === 'ask')
			return {
				...base,
				ask: reason ?? `Allow ${tool}?`,
				...(matcher === true ? {} : { match: matcher }),
			}
		return { ...base, [effect]: matcher }
	})
}

/** A tool name from a skill's folder name: the characters a tool name may have. */
const toolNameOf = (skill) => skill.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)

/**
 * The harness agent's options for a spec: an operation (it connects MCP servers, discovers services, reads skill files and
 * checks guards, each as journaled steps). Refuses a spec with problems (400) before connecting to anything.
 * @param {object} spec Valid against {@link AgentSpecSchema}.
 * @param {RunnerConfig} runner
 * @param {{sandbox?: import('./Sandbox.js').TurnSandbox}} [turn] What the turn brings: its sandbox handle.
 * @returns {import('@restatedev/restate-sdk-gen').Operation<object>} Agent options, with `close`.
 */
export function agentOptionsFor(spec, runner, turn = {}) {
	return gen(function* () {
		assertRunnable(spec, runner)
		const guardrails = [...permissionEntries(spec.permissions), ...(spec.guardrails ?? [])]
		yield* verifyGuards(runner.adminUrl, guardsOf(guardrails))

		const { id, limit } = modelOf(spec, runner)
		const model = runner.createModel
			? { model: runner.createModel(id), ...modelLimits(limit) }
			: harnessModelOptions(runner.llm, { ...(id ? { model: id } : {}), limit })
		const person = {
			...runner.person,
			...(spec.answerTimeoutMinutes ? { timeout: spec.answerTimeoutMinutes * 60_000 } : {}),
		}
		const tools = {}
		const closers = []

		if (spec.mcp?.length && typeof runner.mcp === 'function') {
			const answered = yield* run(() => runner.mcp(spec), { name: 'mcp-servers' })
			const missing = spec.mcp.filter((server) => !answered?.[server]?.url)
			if (missing.length)
				throw new TerminalError(
					`The runner did not give the MCP server${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`,
					{ errorCode: 400 },
				)
			const set = yield* mcpToolSet(
				Object.fromEntries(spec.mcp.map((server) => [server, answered[server]])),
			)
			Object.assign(tools, set.tools)
			closers.push(set.close)
		} else if (spec.mcp?.length) {
			const servers = Object.fromEntries(
				spec.mcp.map((server) => {
					const {
						claims: _claims,
						claimsHeader,
						headers,
						...definition
					} = runner.mcp[server]
					const told = spec.mcpClaims?.[server]
					return [
						server,
						{
							...definition,
							headers: {
								...headers,
								...(told !== undefined && claimsHeader
									? { [claimsHeader]: JSON.stringify(told) }
									: {}),
							},
						},
					]
				}),
			)
			const set = yield* mcpToolSet(servers)
			Object.assign(tools, set.tools)
			closers.push(set.close)
		}
		if (spec.services?.length) {
			const found = yield* serviceTools({ adminUrl: runner.adminUrl, allow: spec.services })
			Object.assign(tools, found.tools)
		}
		const prefix = runner.skillsPrefix ?? 'skills/'
		for (const skill of spec.skillTools ?? []) {
			tools[toolNameOf(skill)] = yield* skillTool({
				skill,
				readText: runner.readText,
				prefix,
				agent: { ...model },
			})
		}
		if (spec.sandbox && (spec.sandbox.files || spec.sandbox.commands)) {
			if (!turn.sandbox)
				throw new TerminalError('This turn has no sandbox (a stateless runner has none)', {
					errorCode: 400,
				})
			Object.assign(tools, sandboxTools(turn.sandbox, spec.sandbox))
		}
		if (spec.plan) tools.plan = planTool()
		if (spec.allowQuestions) tools.ask = questionTool(person)

		const instructions = spec.context
			? instructionsFrom(
					(_context, { signal }) => runner.readContext(spec.context, { signal }),
					{
						static: spec.instructions,
					},
				)
			: spec.instructions

		return {
			...model,
			name: spec.name ?? runner.name,
			tools,
			...(instructions ? { instructions } : {}),
			...(spec.skills?.length
				? { skills: textSkills({ names: spec.skills, readText: runner.readText, prefix }) }
				: {}),
			...approvals({ ...person, always: spec.approveAlways === true }),
			// Explicit either way: the harness's own default is on, ours (HARNESS_AGENT_DEFAULTS) off.
			codeMode: spec.codeMode === true,
			...guardrailHooks(guardrails, {
				patterns: runner.patterns,
				defaults: runner.guardDefaults,
				agent: spec.name ?? runner.name,
				guardContext: spec.guardContext,
				outputSchema: spec.output,
			}),
			...(spec.output ? { output: agentOutput(spec.output) } : {}),
			...spec.limits,
			close: () =>
				gen(function* () {
					for (const close of closers) yield* close()
				}),
		}
	})
}
