import { gen } from '@restatedev/restate-sdk-gen'

const EFFECTS = new Set(['allow', 'deny', 'ask'])

/**
 * @typedef {Object} PermissionRule
 * @property {string} tool Tool name pattern: `*` matches any run of characters, `?` one (`s3_*`, `*`).
 * @property {string} [field] A string argument of the call to match too, by name (`command`, `path`). A call without it, or
 *   with a value that is not a string, does not match the rule.
 * @property {string} [pattern] Pattern for `field`, same syntax (`git *`, `/tmp/*`). Required with `field`.
 * @property {'allow'|'deny'|'ask'} effect `ask` asks a person through the agent's approval handler (see `approvals`).
 * @property {string} [reason] Told to the model when the rule denies a call, or shown to the person when it asks.
 */

/**
 * Declarative tool permissions, as OpenCode has them: a list of rules, **the last one that matches a call decides**, and calls
 * that match none get `fallback`. Rules are data, so they can come from a card or a template unchanged.
 *
 * Returns the agent's `beforeTool` hook. A denied call never runs: the model gets the reason as the call's result and can adapt.
 * An `ask` waits for a person through the run's approval mechanism (`context.approve`, so `approvals()` decides who and how long);
 * a "no" is a denial.
 * @param {PermissionRule[]} rules
 * @param {{fallback?: 'allow'|'deny'|'ask'}} [options] Default `allow`.
 * @returns {{beforeTool: (call: import('@restatedev/harness').ToolCall, context: import('@restatedev/harness').ToolContext<any>) => import('@restatedev/restate-sdk-gen').Operation<import('@restatedev/harness').ToolDecision>}}
 * @throws {TypeError} If a rule is malformed.
 */
export function permissions(rules, { fallback = 'allow' } = {}) {
	if (!Array.isArray(rules)) throw new TypeError('permissions needs an array of rules')
	if (!EFFECTS.has(fallback))
		throw new TypeError(`permissions: fallback must be one of ${[...EFFECTS].join(', ')}`)
	const compiled = rules.map((rule, index) => compileRule(rule, index))
	return {
		beforeTool(call, context) {
			return gen(function* () {
				const decision = decide(compiled, call, fallback)
				if (decision.effect === 'allow') return true
				const why = decision.reason ?? `the permission rules do not allow ${call.name} here`
				if (decision.effect === 'deny') return `Not allowed: ${why}.`
				const approved = yield* context.approve(call.input, {
					question: decision.reason ?? `Allow ${call.name}?`,
					details: decision.rule === undefined ? { fallback } : { rule: decision.rule },
				})
				return approved ? true : `Not approved: ${why}.`
			})
		},
	}
}

/**
 * Which rule decides a call (the last match), without asking anyone: `{effect, reason?, rule?}` (`rule` is the index).
 * Exported for tests and for showing a person what a call would meet.
 * @param {ReturnType<typeof compileRule>[]} compiled
 * @param {{name: string, input: unknown}} call
 * @param {'allow'|'deny'|'ask'} fallback
 */
export function decide(compiled, call, fallback = 'allow') {
	for (let i = compiled.length - 1; i >= 0; i--) {
		const rule = compiled[i]
		if (!rule.tool.test(call.name)) continue
		if (rule.field) {
			const value =
				call.input && typeof call.input === 'object' ? call.input[rule.field] : undefined
			if (typeof value !== 'string' || !rule.pattern.test(value)) continue
		}
		return { effect: rule.effect, ...(rule.reason ? { reason: rule.reason } : {}), rule: i }
	}
	return { effect: fallback }
}

/** Checks one rule and turns its patterns into anchored regular expressions. */
export function compileRule(rule, index = 0) {
	const where = `permissions: rule ${index}`
	if (!rule || typeof rule !== 'object') throw new TypeError(`${where} must be an object`)
	if (typeof rule.tool !== 'string' || rule.tool === '')
		throw new TypeError(`${where} needs a tool pattern`)
	if (!EFFECTS.has(rule.effect))
		throw new TypeError(`${where}: effect must be one of ${[...EFFECTS].join(', ')}`)
	if ((rule.field === undefined) !== (rule.pattern === undefined)) {
		throw new TypeError(`${where}: field and pattern go together`)
	}
	if (
		rule.field !== undefined &&
		(typeof rule.field !== 'string' || typeof rule.pattern !== 'string')
	) {
		throw new TypeError(`${where}: field and pattern must be strings`)
	}
	return {
		tool: globToRegExp(rule.tool),
		...(rule.field ? { field: rule.field, pattern: globToRegExp(rule.pattern) } : {}),
		effect: rule.effect,
		...(typeof rule.reason === 'string' && rule.reason ? { reason: rule.reason } : {}),
	}
}

/** `*` any run of characters, `?` one character, everything else literal; the whole string must match. */
export function globToRegExp(glob) {
	const body = glob
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.')
	return new RegExp(`^${body}$`, 's')
}
