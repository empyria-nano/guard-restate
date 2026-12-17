import { describe, expect, test } from 'bun:test'
import {
	AgentSpecSchema,
	checkPatterns,
	defineAgentRunner,
	guardrailHooks,
	guardrailProblems,
	permissionEntries,
	specProblems,
} from '../../harness.js'
import { createValidator } from '@empyria/common'
import { companionsOf } from '../../index.js'

/** Runs an operation that never touches Restate (rules only) and returns its value. */
const settle = (op) => {
	const step = op[Symbol.iterator]().next()
	expect(step.done).toBe(true)
	return step.value
}
const patterns = { iban: /\bCH\d{2}(?:\s?\d{4}){4}\s?\d\b/g, email: /[\w.+-]+@[\w-]+\.[\w.]+/g }
const hooksFor = (entries, extra = {}) =>
	guardrailHooks(entries, { patterns, agent: 'A', ...extra })
const user = (content) => [{ role: 'user', content }]

describe('guardrailProblems', () => {
	test('a valid set has none', () => {
		expect(
			guardrailProblems(
				[
					{ on: 'input', redact: { pattern: 'iban' } },
					{ on: 'tool', tools: 's3_*', field: 'key', deny: { glob: 'private/*' } },
					{ on: 'answer', guard: 'Compliance/check', onReject: 'fail', onError: 'fail' },
				],
				{ patterns, guards: ['Compliance/*'] },
			),
		).toEqual([])
	})

	test('names every problem against the runner', () => {
		const problems = guardrailProblems(
			[
				{ on: 'input', deny: { contains: 'x' }, maxChars: 3 },
				{ on: 'toolResult', deny: true },
				{ on: 'input', redact: { pattern: 'ssn' } },
				{ on: 'answer', guard: 'Other/check' },
				{ on: 'tool', deny: true, onReject: 'fail' },
				{ on: 'input', field: 'x', deny: true },
				{ on: 'input', maxChars: 5, onError: 'fail' },
				{ on: 'tool', deny: { glob: '*a*a*a*a*a*a*a*a*a*' } },
			],
			{ patterns, guards: ['Compliance/*'] },
		)
		expect(problems).toEqual([
			'guardrails[0] (input) needs exactly one of deny, redact, maxChars, guard',
			'guardrails[1] (toolResult): deny does not apply here',
			"guardrails[2] (input): the runner has no pattern 'ssn'",
			'guardrails[3] (answer): the runner does not allow the guard Other/check',
			'guardrails[4] (tool): onReject applies to answer entries only',
			'guardrails[5] (input): field applies to tool only',
			'guardrails[6] (input): onError applies to guard entries only',
			'guardrails[7] (tool): a glob may have at most 8 wildcards',
		])
	})
})

describe('rules at each point', () => {
	test('input: redact names the pattern, deny and maxChars reject, steering is checked too', () => {
		const hooks = hooksFor([
			{ on: 'input', redact: { pattern: 'iban' } },
			{ on: 'input', deny: { contains: 'PASSWORD' }, reason: 'no secrets' },
			{ on: 'input', maxChars: 60 },
		])
		expect(settle(hooks.beforeRun(user('Pay CH93 0076 2011 6238 5295 7 now'), {}))).toEqual({
			message: 'Pay [redacted:iban] now',
		})
		expect(settle(hooks.beforeRun(user('my password is x'), {}))).toBe(
			'Not allowed: no secrets.',
		)
		expect(settle(hooks.beforeRun(user('x'.repeat(61)), {}))).toBe(
			'Not allowed: The message is over 60 characters.',
		)
		expect(settle(hooks.beforeRun(user('hello'), {}))).toBe(true)
		expect(settle(hooks.beforeRun([{ role: 'assistant', content: 'password' }], {}))).toBe(true)
		expect(settle(hooks.beforeSteering({ message: 'password!' }, {}))).toBe(
			'Not allowed: no secrets.',
		)
	})

	test('tool: the last matching rule decides, a field narrows it, unmatched tools pass', () => {
		const hooks = hooksFor([
			{ on: 'tool', tools: 's3_*', allow: true },
			{
				on: 'tool',
				tools: 's3_*',
				field: 'key',
				deny: { glob: 'private/*' },
				reason: 'private',
			},
			{ on: 'tool', tools: 's3_get', field: 'key', allow: { glob: 'private/shared/*' } },
		])
		const call = (name, input) => settle(hooks.beforeTool({ name, input }, {}))
		expect(call('s3_get', { key: 'public/a' })).toBe(true)
		expect(call('s3_put', { key: 'private/a' })).toBe('Not allowed: private.')
		expect(call('s3_get', { key: 'private/shared/a' })).toBe(true)
		expect(call('s3_get', { key: 7 })).toBe(true)
		expect(call('other', { key: 'private/a' })).toBe(true)
	})

	test('toolResult: redaction keeps the shape, maxChars cuts with a note', () => {
		const hooks = hooksFor([
			{ on: 'toolResult', tools: 'crm_*', redact: { pattern: 'email' } },
			{ on: 'toolResult', tools: 'search', maxChars: 10 },
		])
		expect(
			settle(hooks.afterTool({ who: ['a@b.ch', 'none'], n: 1 }, { toolName: 'crm_find' })),
		).toEqual({ who: ['[redacted:email]', 'none'], n: 1 })
		expect(settle(hooks.afterTool('a@b.ch', { toolName: 'other' }))).toBe('a@b.ch')
		expect(settle(hooks.afterTool('0123456789abc', { toolName: 'search' }))).toBe(
			'0123456789\n[cut at 10 characters by a guardrail]',
		)
	})

	test('answer: retry sends the reason back, fail ends the run, a stopped run is only redacted', () => {
		const retry = hooksFor([
			{ on: 'answer', redact: { pattern: 'email' } },
			{ on: 'answer', deny: { contains: 'guaranteed' }, reason: 'no promises' },
		])
		expect(settle(retry.afterRun({ status: 'completed', output: 'write a@b.ch' }, {}))).toEqual(
			{
				output: 'write [redacted:email]',
			},
		)
		expect(settle(retry.afterRun({ status: 'completed', output: 'guaranteed!' }, {}))).toBe(
			'no promises',
		)
		expect(
			settle(retry.afterRun({ status: 'stopped', output: 'guaranteed a@b.ch' }, {})),
		).toEqual({
			output: 'guaranteed [redacted:email]',
		})
		const fail = hooksFor([{ on: 'answer', maxChars: 3, onReject: 'fail' }])
		expect(() => settle(fail.afterRun({ status: 'completed', output: 'long' }, {}))).toThrow(
			'guardrails[0] (answer) rejected the answer: The answer is over 3 characters',
		)
		const runnerDefault = hooksFor([{ on: 'answer', maxChars: 3 }], {
			defaults: { onReject: 'fail' },
		})
		expect(() =>
			settle(runnerDefault.afterRun({ status: 'completed', output: 'long' }, {})),
		).toThrow()
	})

	test('structured answers are matched as JSON and redacted inside', () => {
		const hooks = hooksFor([{ on: 'answer', redact: { pattern: 'email' } }])
		expect(
			settle(hooks.afterRun({ status: 'completed', output: { to: 'a@b.ch' } }, {})),
		).toEqual({ output: { to: '[redacted:email]' } })
	})

	test('points without entries get no hook', () => {
		expect(Object.keys(hooksFor([{ on: 'answer', maxChars: 3 }]))).toEqual(['afterRun'])
	})
})

describe('patterns, permissions and specs', () => {
	test('a pattern catalogue needs names and global RegExps', () => {
		expect(() => checkPatterns({ ok: /a/g })).not.toThrow()
		expect(() => checkPatterns({ ok: /a/ })).toThrow('g flag')
		expect(() => checkPatterns({ 'bad name': /a/g })).toThrow('pattern name')
		expect(() => checkPatterns({ ok: 'a' })).toThrow(TypeError)
	})

	test('permissions become tool entries with the same meaning', () => {
		expect(
			permissionEntries([
				{ tool: '*', effect: 'allow' },
				{ tool: 'shell', field: 'command', pattern: 'rm *', effect: 'deny', reason: 'no' },
				{ tool: 'pay', effect: 'ask' },
			]),
		).toEqual([
			{ on: 'tool', tools: '*', allow: true },
			{ on: 'tool', tools: 'shell', field: 'command', reason: 'no', deny: { glob: 'rm *' } },
			{ on: 'tool', tools: 'pay', ask: 'Allow pay?' },
		])
	})

	const runner = {
		name: 'R',
		llm: { LLM_BASE_URL: 'http://llm.test/v1', MODEL_ID: 'm' },
		models: { small: { id: 'vllm/small', limit: { context: 131072, output: 16384 } } },
		mcp: {
			s3: {
				url: 'http://mcp.test',
				claimsHeader: 'x-claims',
				claims: { type: 'object', required: ['bucket'] },
			},
			plain: { url: 'http://plain.test' },
		},
		adminUrl: 'http://admin.test',
		services: ['Weather/*'],
		guards: ['Compliance/*'],
		patterns,
		readText: async () => undefined,
	}

	test('a spec that fits the runner has no problems', () => {
		const spec = {
			model: 'small',
			skills: ['greeting'],
			skillTools: ['quote'],
			mcp: ['s3'],
			mcpClaims: { s3: { bucket: 'b' } },
			services: ['Weather/get'],
			plan: true,
			codeMode: true,
			allowQuestions: true,
			approveAlways: true,
			permissions: [{ tool: '*', effect: 'allow' }],
			guardrails: [{ on: 'answer', guard: 'Compliance/check' }],
			output: { type: 'object' },
			limits: { maxSteps: 40 },
		}
		expect(createValidator(AgentSpecSchema)(spec)).toBeTruthy()
		expect(specProblems(spec, runner)).toEqual([])
	})

	test('every name the runner does not have is a problem, never skipped', () => {
		expect(
			specProblems(
				{
					model: 'huge',
					context: 'default',
					mcp: ['s3', 'gone'],
					mcpClaims: { plain: {} },
					services: ['Payments/pay'],
					permissions: [{ tool: 'x', field: 'a', effect: 'deny' }],
					limits: { maxSteps: 1000 },
				},
				runner,
			),
		).toEqual([
			"The runner has no model 'huge'",
			'This runner has no context documents',
			"The MCP server 's3' needs mcpClaims",
			"The runner has no MCP server 'gone'",
			"mcpClaims name 'plain', which is not in mcp",
			'The runner does not allow the service Payments/pay',
			'permissions: rule 0: field and pattern go together',
			"limits.maxSteps is over the runner's 100",
		])
		const [claimsProblem, ...rest] = specProblems(
			{ mcp: ['s3'], mcpClaims: { s3: {} } },
			runner,
		)
		expect(claimsProblem).toStartWith("mcpClaims of 's3' do not fit:")
		expect(claimsProblem).toContain('bucket')
		expect(rest).toEqual([])
	})

	test('an mcp function of the runner decides servers and claims itself', () => {
		const perRun = { ...runner, mcp: async () => ({}) }
		expect(
			specProblems({ mcp: ['anything'], mcpClaims: { anything: { role: 'r' } } }, perRun),
		).toEqual([])
		// mcpClaims must still name a server the spec uses.
		expect(specProblems({ mcpClaims: { other: {} } }, perRun)).toEqual([
			"mcpClaims name 'other', which is not in mcp",
		])
		// host is data for the runner's functions, any object.
		expect(createValidator(AgentSpecSchema)({ host: { card: 'c1', owner: 'p' } })).toBeTruthy()
	})

	test('a runner without a catalogue runs its env model only', () => {
		expect(specProblems({ model: 'x' }, { ...runner, models: undefined })).toEqual([
			'This runner has one model; the spec may not name one',
		])
	})
})

describe('defineAgentRunner', () => {
	const llm = { LLM_BASE_URL: 'http://llm.test/v1', MODEL_ID: 'm' }

	test('a session runner has configure and spec besides the session handlers', () => {
		const runner = defineAgentRunner({ name: 'Agents', llm })
		expect(Object.keys(runner.object).sort()).toEqual([
			'answer',
			'ask',
			'configure',
			'enqueue',
			'history',
			'interrupt',
			'reset',
			'spec',
			'status',
			'steer',
			'submit',
			'turnEnded',
		])
		expect(companionsOf(runner).map((definition) => definition.name)).toEqual(['AgentsTurns'])
		expect(
			Object.keys(defineAgentRunner({ name: 'Once', llm, memory: 'none' }).service),
		).toEqual(['ask'])
	})

	test('refuses a runner configuration that cannot be right', () => {
		expect(() => defineAgentRunner({ llm })).toThrow('name')
		expect(() => defineAgentRunner({ name: 'x' })).toThrow('LLM env')
		expect(() => defineAgentRunner({ name: 'x', llm, models: {} })).toThrow('models')
		expect(() =>
			defineAgentRunner({ name: 'x', llm, models: { a: {} }, defaultModel: 'b' }),
		).toThrow('defaultModel')
		expect(() => defineAgentRunner({ name: 'x', llm, patterns: { p: /a/ } })).toThrow('g flag')
		expect(() => defineAgentRunner({ name: 'x', llm, guards: 'Compliance/*' })).toThrow('globs')
		expect(() => defineAgentRunner({ name: 'x', llm, memory: 'forever' })).toThrow('memory')
		expect(() => defineAgentRunner({ name: 'x', llm, mcp: 'servers' })).toThrow('mcp must be')
	})

	test('timing options reach the Restate definition', () => {
		const session = defineAgentRunner({
			name: 'Waits',
			llm,
			mcp: async () => ({}),
			inactivityTimeout: { days: 31 },
			abortTimeout: { minutes: 1 },
			journalRetention: { hours: 1 },
		})
		for (const definition of [session, ...companionsOf(session)])
			expect(definition.options).toMatchObject({
				inactivityTimeout: { days: 31 },
				abortTimeout: { minutes: 1 },
				journalRetention: { hours: 1 },
			})
		const once = defineAgentRunner({ name: 'Once', llm, memory: 'none' })
		expect(once.options.inactivityTimeout).toBeUndefined()
	})
})
