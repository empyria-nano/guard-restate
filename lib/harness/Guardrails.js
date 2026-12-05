import { TerminalError } from '@restatedev/restate-sdk'
import { AgentTerminalError } from '@restatedev/harness'
import { client, gen, iface, run } from '@restatedev/restate-sdk-gen'
import { requestKey } from './Handler.js'
import { listServices } from '../Admin.js'
import { globToRegExp } from './Permissions.js'
import { jsonChecker } from './Schema.js'

// Agent guardrails as data: docs/agent-guardrails.md is the design, section numbers below refer to it.

/** Handler metadata that marks a guard service (`withValidation(..., {guard: true})`). */
export const GUARD_METADATA = 'restate.dev/guard'

/** What a guard failure and a rejected answer do when neither the entry nor the runner says (5.1). */
export const GUARD_DEFAULTS = Object.freeze({ onError: 'reject', onReject: 'retry' })

/** The points of a run a guardrail can stand at, and the rule kinds each takes (4.1). */
export const GUARDRAIL_KINDS = Object.freeze({
	input: ['deny', 'redact', 'maxChars', 'guard'],
	tool: ['deny', 'allow', 'ask', 'guard'],
	toolResult: ['redact', 'maxChars', 'guard'],
	answer: ['deny', 'redact', 'maxChars', 'guard'],
})
const ALL_KINDS = ['deny', 'allow', 'ask', 'redact', 'maxChars', 'guard']

const NAME = '^[A-Za-z0-9_-]{1,64}$'
const MAX_GLOB_WILDCARDS = 8

const Matcher = {
	oneOf: [
		{
			type: 'object',
			properties: { glob: { type: 'string', minLength: 1, maxLength: 256 } },
			required: ['glob'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: { contains: { type: 'string', minLength: 1, maxLength: 1000 } },
			required: ['contains'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: { pattern: { type: 'string', pattern: NAME } },
			required: ['pattern'],
			additionalProperties: false,
		},
	],
}

/** JSON Schema of one guardrail entry (3). Which kinds fit which point is checked by {@link guardrailProblems}. */
export const GuardrailSchema = {
	type: 'object',
	properties: {
		on: { type: 'string', enum: Object.keys(GUARDRAIL_KINDS) },
		tools: { type: 'string', minLength: 1, maxLength: 128 },
		field: { type: 'string', minLength: 1, maxLength: 64 },
		deny: { anyOf: [{ const: true }, Matcher] },
		allow: { anyOf: [{ const: true }, Matcher] },
		ask: { type: 'string', minLength: 1, maxLength: 500 },
		match: Matcher,
		redact: {
			type: 'object',
			properties: { pattern: { type: 'string', pattern: NAME } },
			required: ['pattern'],
			additionalProperties: false,
		},
		maxChars: { type: 'integer', minimum: 1, maximum: 1_000_000 },
		guard: { type: 'string', pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', maxLength: 200 },
		reason: { type: 'string', minLength: 1, maxLength: 500 },
		onError: { type: 'string', enum: ['reject', 'fail'] },
		onReject: { type: 'string', enum: ['retry', 'fail'] },
	},
	required: ['on'],
	additionalProperties: false,
}

/** What a guard service receives (6.1). */
export const GuardInput = {
	type: 'object',
	properties: {
		on: { type: 'string', enum: Object.keys(GUARDRAIL_KINDS) },
		agent: { type: 'string' },
		session: { type: 'string' },
		invocationId: { type: 'string' },
		subject: {
			type: 'object',
			properties: {
				text: { type: 'string' },
				tool: { type: 'string' },
				input: {},
				output: {},
			},
		},
		context: {},
	},
	required: ['on', 'agent', 'invocationId', 'subject'],
}

/** What a guard service answers (6.1). */
export const GuardDecision = {
	oneOf: [
		{
			type: 'object',
			properties: { decision: { const: 'allow' } },
			required: ['decision'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: {
				decision: { const: 'reject' },
				reason: { type: 'string', minLength: 1, maxLength: 2000 },
			},
			required: ['decision', 'reason'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: { decision: { const: 'replace' }, value: {} },
			required: ['decision', 'value'],
			additionalProperties: false,
		},
	],
}
const checkDecision = jsonChecker(GuardDecision)

/**
 * Checks a runner's pattern catalogue once, when the runner is defined (4.2): names usable in a marker, each a `RegExp` with the
 * `g` flag (redaction replaces every match).
 * @param {Record<string, RegExp>} patterns
 * @throws {TypeError}
 */
export function checkPatterns(patterns) {
	if (!patterns || typeof patterns !== 'object' || Array.isArray(patterns)) {
		throw new TypeError('patterns must be an object of named regular expressions')
	}
	for (const [name, re] of Object.entries(patterns)) {
		if (!new RegExp(NAME).test(name))
			throw new TypeError(`pattern name '${name}' must be 1-64 of [A-Za-z0-9_-]`)
		if (!(re instanceof RegExp) || !re.flags.includes('g')) {
			throw new TypeError(`pattern '${name}' must be a RegExp with the g flag`)
		}
	}
}

/**
 * What is wrong with a spec's guardrails against what the runner allows, as readable lines; empty when nothing is. Checked
 * before a run starts, so a spec never runs with fewer guardrails than it states (7).
 * @param {object[]} entries Already valid against {@link GuardrailSchema}.
 * @param {{patterns?: Record<string, RegExp>, guards?: string[]}} allowed `guards`: globs over `Service/handler`.
 * @returns {string[]}
 */
export function guardrailProblems(entries, { patterns = {}, guards = [] } = {}) {
	const problems = []
	const guardGlobs = guards.map((glob) => globToRegExp(glob))
	entries.forEach((entry, index) => {
		const where = `guardrails[${index}] (${entry.on})`
		const kinds = ALL_KINDS.filter((kind) => entry[kind] !== undefined)
		if (kinds.length !== 1) {
			problems.push(`${where} needs exactly one of ${GUARDRAIL_KINDS[entry.on].join(', ')}`)
			return
		}
		const [kind] = kinds
		if (!GUARDRAIL_KINDS[entry.on].includes(kind))
			problems.push(`${where}: ${kind} does not apply here`)
		if (entry.tools !== undefined && entry.on !== 'tool' && entry.on !== 'toolResult')
			problems.push(`${where}: tools applies to tool and toolResult only`)
		if (entry.field !== undefined && entry.on !== 'tool')
			problems.push(`${where}: field applies to tool only`)
		if (entry.match !== undefined && kind !== 'ask')
			problems.push(`${where}: match goes with ask (deny and allow carry their own matcher)`)
		if (entry.onError !== undefined && kind !== 'guard')
			problems.push(`${where}: onError applies to guard entries only`)
		if (entry.onReject !== undefined && entry.on !== 'answer')
			problems.push(`${where}: onReject applies to answer entries only`)
		for (const matcher of [entry.deny, entry.allow, entry.match, entry.redact]) {
			if (!matcher || matcher === true) continue
			if (matcher.pattern !== undefined && !Object.hasOwn(patterns, matcher.pattern))
				problems.push(`${where}: the runner has no pattern '${matcher.pattern}'`)
			if (matcher.glob !== undefined && countWildcards(matcher.glob) > MAX_GLOB_WILDCARDS)
				problems.push(`${where}: a glob may have at most ${MAX_GLOB_WILDCARDS} wildcards`)
		}
		if (kind === 'guard' && !guardGlobs.some((glob) => glob.test(entry.guard)))
			problems.push(`${where}: the runner does not allow the guard ${entry.guard}`)
	})
	return problems
}

/** The guards a spec's guardrails name, once each. */
export const guardsOf = (entries) => [
	...new Set(entries.filter((e) => e.guard !== undefined).map((e) => e.guard)),
]

/**
 * Checks that every named guard is registered and carries the guard mark (6.3), through the Admin API, as one journaled step.
 * @param {string | undefined} adminUrl
 * @param {string[]} names `Service/handler`
 * @returns {import('@restatedev/restate-sdk-gen').Operation<void>}
 */
export function verifyGuards(adminUrl, names) {
	return gen(function* () {
		if (names.length === 0) return
		if (!adminUrl)
			throw new TerminalError('Guards need the runner to know the admin URL', {
				errorCode: 500,
			})
		const marked = yield* run(
			async () => {
				const services = await listServices({ restateAdminURL: adminUrl })
				return services.flatMap((service) =>
					(service.handlers ?? [])
						.filter((handler) => handler.metadata?.[GUARD_METADATA] === 'true')
						.map((handler) => `${service.name}/${handler.name}`),
				)
			},
			{ name: 'verify-guards' },
		)
		const missing = names.filter((name) => !marked.includes(name))
		if (missing.length > 0) {
			throw new TerminalError(
				`Not a registered guard (withValidation(..., {guard: true})): ${missing.join(', ')}`,
				{ errorCode: 400 },
			)
		}
	})
}

/**
 * @typedef {Object} GuardrailOptions
 * @property {Record<string, RegExp>} [patterns] The runner's catalogue (4.2).
 * @property {{onError?: 'reject'|'fail', onReject?: 'retry'|'fail'}} [defaults] The runner's defaults, over {@link GUARD_DEFAULTS}.
 * @property {string} agent The agent's name, as guards see it.
 * @property {unknown} [guardContext] The spec's `guardContext`, passed to every guard.
 * @property {object} [outputSchema] The agent's answer schema: a guard replacing a structured answer must fit it.
 */

/**
 * The harness hooks for a spec's guardrails: one chain per point of the run (5), `beforeRun` and `beforeSteering` for `input`,
 * `beforeTool`, `afterTool`, `afterRun`. Only points with entries get a hook. The entries must have passed
 * {@link guardrailProblems}.
 * @param {object[]} entries
 * @param {GuardrailOptions} options
 * @returns {object} Hooks to spread into the agent's options.
 */
export function guardrailHooks(entries, options) {
	const { patterns = {}, defaults = {}, agent, guardContext, outputSchema } = options
	const settings = { ...GUARD_DEFAULTS, ...defaults }
	const compiled = entries.map((entry, index) => compileEntry(entry, index, patterns))
	const at = (point) => compiled.filter((entry) => entry.on === point)
	const guardCall = (entry, on, subject, context) =>
		callGuard(entry, on, subject, context, { agent, guardContext, settings })
	const checkOutput = outputSchema ? jsonChecker(outputSchema) : undefined
	const hooks = {}

	const input = at('input')
	if (input.length > 0) {
		const chain = (text, context) =>
			gen(function* () {
				if (text === null) return true
				let value = text
				for (const entry of input) {
					if (entry.kind === 'deny' && entry.matches(value)) return rejected(entry)
					if (entry.kind === 'redact') value = entry.redact(value)
					if (entry.kind === 'maxChars' && value.length > entry.maxChars) {
						return rejected(entry, `The message is over ${entry.maxChars} characters`)
					}
					if (entry.kind === 'guard') {
						const decision = yield* guardCall(entry, 'input', { text: value }, context)
						if (decision.decision === 'reject') return rejected(entry, decision.reason)
						if (decision.decision === 'replace') {
							if (typeof decision.value !== 'string') {
								const failure = guardFailed(
									entry,
									settings,
									'replaced a message with no text',
								)
								return rejected(entry, failure.reason)
							}
							value = decision.value
						}
					}
				}
				return value === text ? true : { message: value }
			})
		hooks.beforeRun = (messages, context) => {
			const last = messages.at(-1)
			// Only a user's text is checked; anything else passes (`null`).
			return chain(
				last?.role === 'user' && typeof last.content === 'string' ? last.content : null,
				context,
			)
		}
		hooks.beforeSteering = (steering, context) => chain(steering.message, context)
	}

	const tool = at('tool')
	if (tool.length > 0) {
		const rules = tool.filter((entry) => entry.kind !== 'guard')
		const guards = tool.filter((entry) => entry.kind === 'guard')
		hooks.beforeTool = (call, context) =>
			gen(function* () {
				// Among allow, deny and ask the last matching entry decides, as in `permissions` (5, point 4).
				let decider
				for (const entry of rules)
					if (entry.tools(call.name) && entry.callMatches(call)) decider = entry
				if (decider?.kind === 'deny') return `Not allowed: ${decider.reason}.`
				if (decider?.kind === 'ask') {
					const approved = yield* context.approve(call.input, {
						question: decider.ask,
						details: { guardrail: decider.index },
					})
					if (!approved) return `Not approved: ${decider.ask}`
				}
				let input = call.input
				for (const entry of guards) {
					if (!entry.tools(call.name)) continue
					const decision = yield* guardCall(
						entry,
						'tool',
						{ tool: call.name, input },
						context,
					)
					if (decision.decision === 'reject') return `Not allowed: ${decision.reason}`
					if (decision.decision === 'replace') input = decision.value
				}
				return input === call.input ? true : { input }
			})
	}

	const toolResult = at('toolResult')
	if (toolResult.length > 0) {
		hooks.afterTool = (output, context) =>
			gen(function* () {
				let value = output
				for (const entry of toolResult) {
					if (!entry.tools(context.toolName)) continue
					if (entry.kind === 'redact') value = entry.redact(value)
					if (entry.kind === 'maxChars') value = cut(value, entry.maxChars)
					if (entry.kind === 'guard') {
						let decision = yield* guardCall(
							entry,
							'toolResult',
							{ tool: context.toolName, output: value },
							context,
						)
						// A result cannot be rejected, only replaced: a guard that tries is treated as one that failed.
						if (decision.decision === 'reject') {
							decision = guardFailed(entry, settings, 'tried to reject a tool result')
						}
						if (decision.decision === 'reject')
							value = '[withheld: the guard is unavailable]'
						if (decision.decision === 'replace') value = decision.value
					}
				}
				return value
			})
	}

	const answer = at('answer')
	if (answer.length > 0) {
		hooks.afterRun = (candidate, context) =>
			gen(function* () {
				const completed = candidate.status === 'completed'
				let value = candidate.output
				const refuse = (entry, reason) => {
					const onReject = entry.onReject ?? settings.onReject
					if (onReject === 'fail') {
						throw new AgentTerminalError(
							`guardrails[${entry.index}] (answer) rejected the answer: ${reason}`,
							{ errorCode: 422 },
						)
					}
					return reason
				}
				for (const entry of answer) {
					// A stopped or interrupted run has no answer to send back; only redaction still applies to its summary.
					if (!completed && entry.kind !== 'redact') continue
					if (entry.kind === 'deny' && entry.matches(textOf(value)))
						return refuse(entry, entry.reason)
					if (entry.kind === 'redact') value = entry.redact(value)
					if (entry.kind === 'maxChars' && textOf(value).length > entry.maxChars) {
						return refuse(entry, `The answer is over ${entry.maxChars} characters`)
					}
					if (entry.kind === 'guard') {
						const decision = yield* guardCall(
							entry,
							'answer',
							{ text: textOf(value) },
							context,
						)
						if (decision.decision === 'reject') return refuse(entry, decision.reason)
						if (decision.decision === 'replace') {
							const fits = checkOutput
								? checkOutput(decision.value).valid
								: typeof decision.value === 'string'
							if (!fits) {
								const failure = guardFailed(
									entry,
									settings,
									'replaced the answer with one that does not fit',
								)
								return refuse(entry, failure.reason)
							}
							value = decision.value
						}
					}
				}
				return value === candidate.output ? true : { output: value }
			})
	}

	return hooks
}

/** One entry made ready to run: its kind, matcher and redaction. */
function compileEntry(entry, index, patterns) {
	const kind = ALL_KINDS.find((k) => entry[k] !== undefined)
	const tools = entry.tools ? globToRegExp(entry.tools) : undefined
	const matcherSpec = { deny: entry.deny, allow: entry.allow, ask: entry.match }[kind]
	const matcher = matcherSpec === undefined ? undefined : compileMatcher(matcherSpec, patterns)
	const compiled = {
		...entry,
		index,
		kind,
		reason: entry.reason ?? `a ${entry.on} rule (guardrails[${index}]) does not allow it`,
		tools: (name) => !tools || tools.test(name),
		matches: (text) => (matcher ? matcher(text) : true),
		// For tool rules: a field narrows the matcher to one string argument; without one it sees the arguments' JSON.
		callMatches: (call) => {
			if (!matcher) return true
			if (entry.field === undefined) return matcher(textOf(call.input))
			const value =
				call.input && typeof call.input === 'object' ? call.input[entry.field] : undefined
			return typeof value === 'string' && matcher(value)
		},
	}
	if (kind === 'redact') {
		const re = patterns[entry.redact.pattern]
		const marker = `[redacted:${entry.redact.pattern}]`
		compiled.redact = (value) => mapStrings(value, (text) => text.replace(re, marker))
	}
	return compiled
}

/** A matcher as a test over text (4.2): an anchored glob, a literal substring (case-insensitive), or a named pattern. */
function compileMatcher(spec, patterns) {
	if (spec === true) return () => true
	if (spec.glob !== undefined) {
		const re = globToRegExp(spec.glob)
		return (text) => re.test(text)
	}
	if (spec.contains !== undefined) {
		const needle = spec.contains.toLowerCase()
		return (text) => text.toLowerCase().includes(needle)
	}
	const re = patterns[spec.pattern]
	// `search` ignores `lastIndex` and the g flag, so the shared RegExp keeps no state between calls.
	return (text) => text.search(re) !== -1
}

/** Calls a guard service as a durable child call and checks its answer; a failure goes by `onError` (5.1, 6.2). */
function callGuard(entry, on, subject, context, { agent, guardContext, settings }) {
	return gen(function* () {
		const [service, handler] = entry.guard.split('/')
		const api = iface.service(service, { [handler]: iface.json() })
		const key = requestKey()
		let answer
		try {
			answer = yield* client(api)[handler]({
				on,
				agent,
				...(key ? { session: key } : {}),
				invocationId: context.invocationId,
				subject,
				...(guardContext !== undefined ? { context: guardContext } : {}),
			})
		} catch (error) {
			if (!(error instanceof TerminalError)) throw error
			return guardFailed(entry, settings, error.message)
		}
		const verdict = checkDecision(answer)
		if (!verdict.valid) return guardFailed(entry, settings, `answered ${verdict.message}`)
		return verdict.data
	})
}

/** A guard that failed: rejected ("the guard is unavailable"), or the run fails, as `onError` says. Never allowed. */
function guardFailed(entry, settings, detail) {
	const onError = entry.onError ?? settings.onError
	if (onError === 'fail') {
		throw new AgentTerminalError(
			`guardrails[${entry.index}] (${entry.on}): the guard ${entry.guard} failed: ${detail}`,
			{ errorCode: 503 },
		)
	}
	return { decision: 'reject', reason: 'the guard is unavailable' }
}

const rejected = (entry, reason = entry.reason) => `Not allowed: ${reason}.`

const textOf = (value) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))

/** Every string inside a value changed by `fn`; the shape stays. */
function mapStrings(value, fn) {
	if (typeof value === 'string') return fn(value)
	if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn))
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn)]),
		)
	}
	return value
}

/** A tool result cut to `max` characters of its text, with a note saying so. */
function cut(value, max) {
	const text = textOf(value)
	if (text.length <= max) return value
	return `${text.slice(0, max)}\n[cut at ${max} characters by a guardrail]`
}

const countWildcards = (glob) => (glob.match(/[*?]/g) ?? []).length
