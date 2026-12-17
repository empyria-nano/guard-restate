// Live test of `@empyria/restate/harness` against a real Restate server (the `@restatedev/restate-server` devDependency), with
// scripted models and a minimal MCP server, so nothing outside this process is needed. Not part of `bun test` (it starts a server
// and binds ports); run it with `bun run test:live`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import * as restate from '@restatedev/restate-sdk'
import { client, gen, iface, run, state } from '@restatedev/restate-sdk-gen'
import {
	asyncTool,
	defineAgentRunner,
	defineHarnessAgent,
	externalConversation,
	folderSkills,
	genHandler,
	handlerTool,
	instructionsFrom,
	journaledModel,
	localFolderProvider,
	mcpToolSet,
	modelLimits,
	permissions,
	planTool,
	progressTo,
	questionTool,
	serviceTools,
	skillTool,
	textSkills,
} from '../../harness.js'
import {
	defineObject,
	defineService,
	definePubsub,
	withCompanions,
	withValidation,
} from '../../index.js'

const SERVER = path.resolve(import.meta.dir, '../../node_modules/.bin/restate-server')

// ---------------------------------------------------------------- scripted models

/** The tool results of the current turn (after the last user message), in order. */
function turnResults(messages) {
	let start = 0
	messages.forEach((message, index) => {
		if (message.role === 'user') start = index
	})
	return messages.slice(start).filter((message) => message.role === 'tool')
}

/** A model that plays `script(messages, request)` and records every request it got. */
function scripted(script) {
	const requests = []
	const model = journaledModel(
		async (request) => {
			requests.push(request)
			return {
				usage: { inputTokens: 10, outputTokens: 5 },
				...script(request.messages, request),
			}
		},
		{ name: 'scripted-model' },
	)
	return { model, requests }
}
const call = (name, input, id = `${name}-${Math.random().toString(36).slice(2, 8)}`) => ({
	type: 'tool_calls',
	calls: [{ id, name, input }],
})
const final = (text, output) => ({
	type: 'final',
	text,
	...(output !== undefined ? { output } : {}),
})

// ---------------------------------------------------------------- a minimal MCP server

const mcpSeen = { headers: [], calls: [] }
function startMcp(port) {
	const server = http.createServer(async (req, res) => {
		if (req.method !== 'POST') {
			res.writeHead(req.method === 'DELETE' ? 200 : 405).end()
			return
		}
		let body = ''
		for await (const chunk of req) body += chunk
		const message = JSON.parse(body)
		mcpSeen.headers.push(req.headers['x-claims'])
		if (message.id === undefined) {
			res.writeHead(202).end()
			return
		}
		const reply = (result) => {
			res.writeHead(200, { 'content-type': 'application/json' })
			res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
		}
		switch (message.method) {
			case 'initialize':
				return reply({
					protocolVersion: message.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'demo', version: '1.0.0' },
				})
			case 'tools/list':
				return reply({
					tools: [
						{
							name: 'echo',
							description: 'Echoes the text back.',
							inputSchema: {
								type: 'object',
								properties: { text: { type: 'string' } },
								required: ['text'],
							},
						},
						{
							name: 'secret',
							description: 'Not offered.',
							inputSchema: { type: 'object', properties: {} },
						},
					],
				})
			case 'tools/call':
				mcpSeen.calls.push(message.params)
				return reply({
					content: [{ type: 'text', text: `echo: ${message.params.arguments.text}` }],
				})
			default:
				res.writeHead(200, { 'content-type': 'application/json' })
				res.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: message.id,
						error: { code: -32601, message: 'not found' },
					}),
				)
		}
	})
	return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))
}

// ---------------------------------------------------------------- the agents under test

const LookupInput = {
	type: 'object',
	properties: { orderId: { type: 'string', pattern: '^O-[0-9]+$' } },
	required: ['orderId'],
	additionalProperties: false,
}
const LookupOutput = {
	type: 'object',
	properties: {
		orderId: { type: 'string' },
		state: { type: 'string', enum: ['open', 'shipped'] },
	},
	required: ['orderId', 'state'],
	additionalProperties: false,
}
const lookup = asyncTool({
	description: 'Looks up an order.',
	input: LookupInput,
	output: LookupOutput,
	async execute({ orderId }) {
		return orderId === 'O-13' ? { orderId, state: 'lost' } : { orderId, state: 'shipped' }
	},
})

const AnswerSchema = {
	type: 'object',
	properties: { summary: { type: 'string' }, state: { type: 'string' } },
	required: ['summary', 'state'],
	additionalProperties: false,
}

// 1. A session agent that plans, asks a question, uses MCP and a tool, and answers in a schema.
const assistantModel = scripted((messages) => {
	const results = turnResults(messages)
	const turns = messages.filter((m) => m.role === 'user').length
	if (turns > 1)
		return final('second turn', {
			summary: `remembered ${messages.length - 1} messages`,
			state: 'n/a',
		})
	switch (results.length) {
		case 0:
			return call('plan', {
				items: [
					{ content: 'ask which order', status: 'in_progress' },
					{ content: 'look it up', status: 'pending' },
				],
			})
		case 1:
			return call('ask', { question: 'Which order?', choices: ['O-1', 'O-2'] })
		case 2:
			return call('demo_echo', { text: 'hello' })
		case 3: {
			const answer = results[1].result.output.answer
			return call('lookup', { orderId: answer })
		}
		default:
			return final('done', {
				summary: `order ${results[3].result.output.orderId}`,
				state: results[3].result.output.state,
			})
	}
})

let mcpUrl
const Assistant = defineHarnessAgent({
	name: 'Assistant',
	memory: 'session',
	output: AnswerSchema,
	onProgress: progressTo('AgentProgress'),
	*agent() {
		const mcp = yield* mcpToolSet({
			demo: {
				url: mcpUrl,
				headers: { 'x-claims': '{"grants":["temporary"]}' },
				allow: ['echo'],
			},
		})
		return {
			model: assistantModel.model,
			tools: { ...mcp.tools, lookup, plan: planTool(), ask: questionTool() },
			close: mcp.close,
		}
	},
})

// 1b. A question with notices: the host is told when it is asked and when it ends, answered or timed out.
const notices = []
const PersonNotices = defineService({
	name: 'PersonNotices',
	handlers: {
		asked: async (_ctx, request) => void notices.push({ event: 'asked', ...request }),
		settled: async (_ctx, request) => void notices.push({ event: 'settled', ...request }),
	},
})
const askingModel = scripted((messages) => {
	const results = turnResults(messages)
	if (results.length === 0) return call('ask', { question: 'Go on?' })
	return final(JSON.stringify(results[0].result))
})
const Asking = defineHarnessAgent({
	name: 'Asking',
	memory: 'session',
	agent: (input) => ({
		model: askingModel.model,
		tools: {
			ask: questionTool({
				timeout: input.prompt === 'short' ? 300 : 60_000,
				notify: { service: 'PersonNotices', handler: 'asked' },
				settled: { service: 'PersonNotices', handler: 'settled' },
			}),
		},
	}),
})

// 1c. `sameKey`: a per-session object (keyed like the session) is told, at the session's own key.
const inbox = []
const PersonInbox = defineObject({
	name: 'PersonInbox',
	handlers: {
		asked: async (ctx, request) => void inbox.push({ event: 'asked', at: ctx.key, ...request }),
		settled: async (ctx, request) =>
			void inbox.push({ event: 'settled', at: ctx.key, ...request }),
	},
})
const AskingInbox = defineHarnessAgent({
	name: 'AskingInbox',
	memory: 'session',
	agent: {
		model: askingModel.model,
		tools: {
			ask: questionTool({
				timeout: 300,
				notify: { service: 'PersonInbox', handler: 'asked', sameKey: true },
				settled: { service: 'PersonInbox', handler: 'settled', sameKey: true },
			}),
		},
	},
})

// 2. Permissions: an `ask` rule, answered "no"; a `deny` rule.
const guardedModel = scripted((messages) => {
	const results = turnResults(messages)
	if (results.length === 0) return call('lookup', { orderId: 'O-7' })
	if (results.length === 1) return call('lookup', { orderId: 'O-99' })
	return final(results.map((r) => `${r.result.status}:${r.result.message ?? ''}`).join(' | '))
})
const Guarded = defineHarnessAgent({
	name: 'Guarded',
	memory: 'session',
	agent: {
		model: guardedModel.model,
		tools: { lookup },
		...permissions([
			{ tool: '*', effect: 'allow' },
			{
				tool: 'lookup',
				field: 'orderId',
				pattern: 'O-7',
				effect: 'ask',
				reason: 'Order 7 belongs to another team',
			},
			{
				tool: 'lookup',
				field: 'orderId',
				pattern: 'O-9*',
				effect: 'deny',
				reason: 'archived orders are off limits',
			},
		]),
	},
})

// 3. Schemas: bad arguments, then a result that breaks the output schema.
const strictModel = scripted((messages) => {
	const results = turnResults(messages)
	if (results.length === 0) return call('lookup', { orderId: 'nope' })
	if (results.length === 1) return call('lookup', { orderId: 'O-13' })
	return final(results.map((r) => `${r.result.status}:${r.result.code ?? ''}`).join(' | '))
})
const Strict = defineHarnessAgent({
	name: 'Strict',
	agent: { model: strictModel.model, tools: { lookup } },
})

// 4. Restate services as tools (discovered), and skills as text.
const Weather = defineService({
	name: 'Weather',
	handlers: {
		get: withValidation(
			{
				type: 'object',
				properties: { city: { type: 'string' } },
				required: ['city'],
				additionalProperties: false,
			},
			{ type: 'object', properties: { celsius: { type: 'number' } }, required: ['celsius'] },
			async (_ctx, { city }) => ({ celsius: city === 'Zurich' ? 4 : 20 }),
			{ description: 'The temperature in a city.', tool: 'get_weather' },
		),
		hidden: withValidation({}, {}, async () => ({}), { tool: 'not_allowed' }),
	},
})
const skillFiles = {
	'greeting/SKILL.md':
		'---\nname: greeting\ndescription: How to greet a customer.\n---\nAlways greet by first name.',
	'greeting/notes.md': 'Never use the surname.',
}
let adminUrl
const toolsModel = scripted((messages, request) => {
	const results = turnResults(messages)
	if (results.length === 0) return call('get_weather', { input: { city: 'Zurich' } })
	if (results.length === 1) return call('load_skill', { name: 'greeting' })
	if (results.length === 2) return call('read_skill_file', { name: 'greeting', path: 'notes.md' })
	return final(
		JSON.stringify({
			tools: request.tools.map((t) => t.name).sort(),
			results: results.map((r) => r.result),
		}),
	)
})
const Toolbox = defineHarnessAgent({
	name: 'Toolbox',
	*agent() {
		const services = yield* serviceTools({ adminUrl, allow: ['Weather/get'] })
		return {
			model: toolsModel.model,
			tools: services.tools,
			skills: textSkills({
				names: ['greeting', 'missing'],
				readText: async (file) => skillFiles[file],
			}),
		}
	},
})

// 5. Steering and interrupting a running turn.
const steerModel = scripted((messages) => {
	// Steering arrives as a user message of its own, so count every tool result, not those since the last user message.
	if (!messages.some((m) => m.role === 'tool')) return call('ask', { question: 'Go on?' })
	const steering = messages.filter((m) => m.role === 'user').map((m) => m.content)
	return final(`saw: ${steering.join(' / ')}`)
})
const Steered = defineHarnessAgent({
	name: 'Steered',
	memory: 'session',
	agent: { model: steerModel.model, tools: { ask: questionTool({ timeout: 60_000 }) } },
})

// 5b. The controller: a busy session queues, steering a turn that is over opens the next one, an interrupt brings a replacement.
// Turn prompts start with `T `, steering messages with `S `. `T tool:<gate>` waits in a tool until the test opens the gate;
// `T hold:<gate>` answers at once and then holds the turn in its `close`, after the run has stopped reading steering.
const gates = new Map()
const gate = (name) => {
	if (!gates.has(name)) {
		let open
		const opened = new Promise((resolve) => {
			open = resolve
		})
		gates.set(name, { opened, open, reached: false })
	}
	return gates.get(name)
}
const waitAt = async (name) => {
	const g = gate(name)
	g.reached = true
	await g.opened
}
const queuedModel = scripted((messages) => {
	const last = messages[messages.length - 1]
	const before = messages[messages.length - 2]
	// A steering message that no turn took is a turn of its own.
	if (last.role === 'user' && last.content.startsWith('S ') && before?.role === 'assistant')
		return final(`requeued: ${last.content}`)
	let start = 0
	messages.forEach((m, i) => {
		if (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('T '))
			start = i
	})
	const turn = messages.slice(start)
	const prompt = turn[0].content
	const steering = turn
		.slice(1)
		.filter((m) => m.role === 'user')
		.map((m) => m.content)
	const waits = prompt.match(/^T tool:(\S+)/)
	if (waits && !turn.some((m) => m.role === 'tool')) return call('wait', { gate: waits[1] })
	return final(`${prompt} | saw: ${steering.join(' / ')}`)
})
const Queued = defineHarnessAgent({
	name: 'Queued',
	memory: 'session',
	agent: (input) => {
		const hold = input.prompt.match(/^T hold:(\S+)/)
		return {
			model: queuedModel.model,
			tools: {
				wait: asyncTool({
					description: 'Waits at a gate.',
					input: {
						type: 'object',
						properties: { gate: { type: 'string' } },
						required: ['gate'],
					},
					output: { type: 'object' },
					async execute({ gate: name }) {
						await waitAt(name)
						return { opened: name }
					},
				}),
			},
			...(hold
				? {
						close: () =>
							gen(function* () {
								yield* run(() => waitAt(hold[1]), { name: 'hold' })
							}),
					}
				: {}),
		}
	},
})

// 6. A long session: the conversation lives in an external store, not in the object's state.
const kvStore = new Map()
const kv = {
	get: async (key) => (kvStore.has(key) ? structuredClone(kvStore.get(key)) : undefined),
	set: async (key, value) => {
		kvStore.set(key, structuredClone(value))
	},
}
const rememberModel = scripted((messages) => {
	const turns = messages.filter((m) => m.role === 'user').length
	return final(`turn ${turns} saw ${messages.length}`)
})
const Remembering = defineHarnessAgent({
	name: 'Remembering',
	memory: 'session',
	conversation: () => externalConversation(kv),
	agent: { model: rememberModel.model },
})

// 7. A typed skill run as a sub-agent, a handler tool, skills from a folder, loaded instructions, model limits.
const skillDir = mkdtempSync(path.join(os.tmpdir(), 'harness-skills-'))
const writeSkillFile = (relative, content) => {
	mkdirSync(path.dirname(path.join(skillDir, relative)), { recursive: true })
	writeFileSync(
		path.join(skillDir, relative),
		typeof content === 'string' ? content : JSON.stringify(content),
	)
}
writeSkillFile(
	'quote/SKILL.md',
	'---\nname: quote\ndescription: Prices an amount with the house margin.\n---\nAdd 8 percent to the amount.',
)
writeSkillFile('quote/assets/input.schema.json', {
	type: 'object',
	properties: {
		amount: { type: 'number', exclusiveMinimum: 0 },
		currency: { type: 'string', enum: ['CHF', 'EUR'] },
	},
	required: ['amount', 'currency'],
	additionalProperties: false,
})
writeSkillFile('quote/assets/output.schema.json', {
	type: 'object',
	properties: { total: { type: 'number' }, currency: { type: 'string' } },
	required: ['total', 'currency'],
	additionalProperties: false,
})
writeSkillFile(
	'greeting/SKILL.md',
	'---\nname: greeting\ndescription: How to greet.\n---\nGreet by first name.',
)
const readFromSkillDir = async (relative) => {
	try {
		return readFileSync(path.join(skillDir, relative), 'utf8')
	} catch {
		return undefined
	}
}
const quoteModel = scripted((messages, request) => {
	const task = JSON.parse(messages[0].content.slice(messages[0].content.indexOf('{')))
	return final('quoted', {
		total: task.amount * 1.08,
		currency: request.instructions.includes('8 percent') ? task.currency : '??',
	})
})
const WeatherApi = iface.service('Weather', { get: iface.json() })
const specialistModel = scripted((messages, request) => {
	const results = turnResults(messages)
	switch (results.length) {
		case 0:
			return call('quote', { amount: 'lots', currency: 'CHF' })
		case 1:
			return call('quote', { amount: 100, currency: 'CHF' })
		case 2:
			return call('weather', { city: 'Zurich' })
		case 3:
			return call('load_skill', { name: 'greeting' })
		default:
			return final(
				JSON.stringify({
					results: results.map((r) => r.result),
					instructions: request.instructions,
					maxOutputTokens: request.maxOutputTokens,
					tools: request.tools.map((t) => t.name).sort(),
				}),
			)
	}
})
const Specialist = defineHarnessAgent({
	name: 'Specialist',
	*agent() {
		const quote = yield* skillTool({
			skill: 'quote',
			readText: readFromSkillDir,
			agent: { model: quoteModel.model },
		})
		return {
			model: specialistModel.model,
			...modelLimits({ context: 131072, input: 114688, output: 16384 }),
			instructions: instructionsFrom(async () => 'House rules: be brief.', {
				static: 'You are the specialist.',
			}),
			skills: folderSkills(skillDir, { names: ['greeting'] }),
			tools: {
				quote,
				weather: handlerTool({
					description: 'The temperature in a city.',
					input: {
						type: 'object',
						properties: { city: { type: 'string' } },
						required: ['city'],
						additionalProperties: false,
					},
					output: {
						type: 'object',
						properties: { celsius: { type: 'number' } },
						required: ['celsius'],
					},
					call: (input) => client(WeatherApi).get(input),
				}),
			},
		}
	},
})

// 8. A generator handler of our own, through genHandler: sdk-gen state and run, our validation around it.
const GenCounter = defineObject({
	name: 'GenCounter',
	handlers: {
		add: withValidation(
			{
				type: 'object',
				properties: { by: { type: 'integer' } },
				required: ['by'],
				additionalProperties: false,
			},
			{
				type: 'object',
				properties: { n: { type: 'integer' }, doubled: { type: 'integer' } },
				required: ['n', 'doubled'],
			},
			genHandler(function* ({ by }) {
				const counter = state()
				const n = ((yield* counter.get('n')) ?? 0) + by
				counter.set('n', n)
				const doubled = yield* run(async () => n * 2, { name: 'double' })
				return { n, doubled }
			}),
		),
	},
})

// 9. The generic agent runner: agents as data, with guardrails (rules and guard services).
const Compliance = defineService({
	name: 'Compliance',
	handlers: {
		checkAnswer: withValidation(
			{ type: 'object' },
			{ type: 'object' },
			async (_ctx, { subject, agent, context }) =>
				subject.text.includes('promise')
					? { decision: 'reject', reason: `No promises (${agent}, ${context?.tenant}).` }
					: { decision: 'allow' },
			{ guard: true },
		),
		broken: withValidation(
			{ type: 'object' },
			{ type: 'object' },
			async () => {
				throw new restate.TerminalError('policy store down')
			},
			{ guard: true },
		),
		// Allowed by the runner's glob, but not marked: a runner must refuse it as a guard.
		notAGuard: withValidation({ type: 'object' }, { type: 'object' }, async () => ({
			decision: 'allow',
		})),
	},
})

const runnerRequests = []
const runnerModel = journaledModel(
	async (request) => {
		runnerRequests.push(request)
		const { messages, instructions = '' } = request
		const done = (text, output) => ({
			usage: { inputTokens: 10, outputTokens: 5 },
			...final(text, output),
		})
		const go = (reply) => ({ usage: { inputTokens: 10, outputTokens: 5 }, ...reply })
		// The quote skill's sub-agent.
		if (instructions.includes('8 percent')) {
			const task = JSON.parse(messages[0].content.slice(messages[0].content.indexOf('{')))
			return done('quoted', { total: task.amount * 1.08, currency: task.currency })
		}
		const first = messages[0].content
		if (first.startsWith('R2')) return done('a promise, again')
		const results = turnResults(messages)
		// R3: one MCP call through servers the runner's function gave this run, then its result as the answer.
		if (first.startsWith('R3')) {
			if (results.length === 0) return go(call('demo_echo', { text: 'per run' }))
			return done(JSON.stringify(results[0].result))
		}
		// R4: the same service twice; a person approves the first "always", so the second runs without asking.
		if (first.startsWith('R4')) {
			if (results.length < 2) return go(call('get_weather', { input: { city: 'Zurich' } }))
			return done(JSON.stringify(results.map((r) => r.result)))
		}
		// R5: which tools the model is offered (code mode adds run_program).
		if (first.startsWith('R5')) return done(JSON.stringify(request.tools.map((t) => t.name)))
		switch (results.length) {
			case 0:
				return go(call('demo_echo', { text: 'forbidden plan' }))
			case 1:
				return go(call('demo_echo', { text: 'mail a@b.ch' }))
			case 2:
				return go(call('get_weather', { input: { city: 'Zurich' } }))
			case 3:
				return go(call('quote', { amount: 100, currency: 'CHF' }))
			default: {
				const rejectedOnce = messages.some(
					(m) => typeof m.content === 'string' && m.content.includes('No promises'),
				)
				if (!rejectedOnce) return done('we promise returns')
				return done(JSON.stringify({ first, results: results.map((r) => r.result) }))
			}
		}
	},
	{ name: 'runner-model' },
)
const runnerConfig = {
	createModel: () => runnerModel,
	readText: readFromSkillDir,
	skillsPrefix: '',
	patterns: {
		iban: /\bCH\d{2}(?:\s?\d{4}){4}\s?\d\b/g,
		email: /[\w.+-]+@[\w-]+\.[\w.]+/g,
	},
	services: ['Weather/*'],
	guards: ['Compliance/*'],
}
// A runner reads its configuration when it is defined, so these are made once the server's URLs are known (beforeAll).
const defineRunners = () => [
	defineAgentRunner({
		name: 'AgentsBySpec',
		...runnerConfig,
		adminUrl,
		mcp: {
			demo: {
				url: mcpUrl,
				claimsHeader: 'x-claims',
				claims: { type: 'object', required: ['tenant'] },
				allow: ['echo'],
			},
		},
	}),
	defineAgentRunner({ name: 'AgentsOnce', memory: 'none', ...runnerConfig, adminUrl }),
	// A host whose MCP headers depend on the run: the servers come from a function of the spec, journaled per turn.
	defineAgentRunner({
		name: 'AgentsPerRun',
		memory: 'none',
		...runnerConfig,
		adminUrl,
		inactivityTimeout: { days: 31 },
		mcp: async (spec) => {
			if (spec.host?.run === 'refused')
				throw new restate.TerminalError('no MCP servers for this run', { errorCode: 403 })
			return {
				demo: {
					url: mcpUrl,
					headers: { 'x-claims': JSON.stringify({ run: spec.host?.run }) },
					allow: ['echo'],
				},
			}
		},
	}),
]
const agentSpec = {
	name: 'advisor',
	mcp: ['demo'],
	mcpClaims: { demo: { tenant: 't1' } },
	services: ['Weather/get'],
	skills: ['greeting'],
	skillTools: ['quote'],
	guardContext: { tenant: 't1' },
	guardrails: [
		{ on: 'input', redact: { pattern: 'iban' } },
		{
			on: 'tool',
			tools: 'demo_*',
			field: 'text',
			deny: { contains: 'forbidden' },
			reason: 'not that',
		},
		{ on: 'toolResult', tools: 'demo_*', redact: { pattern: 'email' } },
		{ on: 'answer', guard: 'Compliance/checkAnswer' },
	],
}

// 10. A sandbox: the session's persistent workspace, granted by a runner's spec, on the local-folder provider.
const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'harness-sandbox-'))
const sandboxCalls = []
const localSandbox = localFolderProvider({ root: sandboxRoot })
const countedSandbox = {
	...localSandbox,
	...Object.fromEntries(
		['provision', 'suspend', 'resume', 'destroy'].map((operation) => [
			operation,
			async (...args) => {
				sandboxCalls.push(operation)
				return localSandbox[operation](...args)
			},
		]),
	),
}
const sandboxModel = scripted((messages) => {
	const prompt = messages.filter((m) => m.role === 'user').at(-1).content
	const results = turnResults(messages).map((m) => m.result)
	const done = () => final(JSON.stringify(results))
	if (prompt === 'W1') {
		// Two sandbox tools in one batch: they share one acquisition.
		if (results.length === 0)
			return {
				type: 'tool_calls',
				calls: [
					{ id: 'w1', name: 'write_file', input: { path: 'a.txt', content: 'hello' } },
					{ id: 'w2', name: 'list_files', input: { path: '.' } },
				],
			}
		if (results.length === 2)
			return call('run_command', { command: 'cat a.txt; echo " $HOME"' })
		return done()
	}
	if (prompt === 'R1' && results.length === 0) return call('read_file', { path: 'a.txt' })
	if (prompt === 'X1' && results.length === 0)
		return call('read_file', { path: '../../etc/hosts' })
	return done()
})
const SandboxRunner = defineAgentRunner({
	name: 'AgentsWithSandbox',
	createModel: () => sandboxModel.model,
	sandbox: countedSandbox,
})

// ---------------------------------------------------------------- the server around them

const readFileSafe = (file) => {
	try {
		return readFileSync(file, 'utf8')
	} catch {
		return undefined
	}
}

const freePort = () =>
	new Promise((resolve) => {
		const probe = net.createServer().listen(0, '127.0.0.1', () => {
			const { port } = probe.address()
			probe.close(() => resolve(port))
		})
	})

let restateProcess, endpoint, mcpServer, baseDir, ingress

async function waitFor(check, { timeoutMs = 20_000, everyMs = 150 } = {}) {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await check().catch(() => undefined)
		if (value) return value
		if (Date.now() > deadline) throw new Error('timed out waiting')
		await new Promise((r) => setTimeout(r, everyMs))
	}
}

const post = async (target, body) => {
	const res = await fetch(`${ingress}/${target}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body ?? null),
	})
	const text = await res.text()
	if (!res.ok) throw new Error(`${target}: ${res.status} ${text}`)
	return text ? JSON.parse(text) : null
}
const attach = (invocationId) =>
	fetch(`${ingress}/restate/invocation/${invocationId}/attach`).then((r) => r.json())

beforeAll(async () => {
	const [ingressPort, adminPort, fabricPort, endpointPort, mcpPort] = await Promise.all(
		[1, 2, 3, 4, 5].map(freePort),
	)
	baseDir = mkdtempSync(path.join(os.tmpdir(), 'harness-live-'))
	restateProcess = spawn(SERVER, [], {
		env: {
			...process.env,
			RESTATE_BASE_DIR: baseDir,
			RESTATE_BIND_PORT: `${fabricPort}`,
			RESTATE_ADMIN__BIND_PORT: `${adminPort}`,
			RESTATE_INGRESS__BIND_PORT: `${ingressPort}`,
			RESTATE_DISABLE_TELEMETRY: 'true',
		},
		stdio: 'ignore',
	})
	ingress = `http://127.0.0.1:${ingressPort}`
	adminUrl = `http://127.0.0.1:${adminPort}`
	mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
	mcpServer = await startMcp(mcpPort)

	const services = [
		Assistant,
		Guarded,
		Strict,
		Weather,
		Toolbox,
		Steered,
		Queued,
		Remembering,
		Specialist,
		GenCounter,
		Compliance,
		PersonNotices,
		Asking,
		PersonInbox,
		AskingInbox,
		...defineRunners(),
		SandboxRunner,
		definePubsub('AgentProgress'),
	]
	endpoint = http2.createServer(
		restate.createEndpointHandler({ services: withCompanions(services) }),
	)
	await new Promise((resolve) => endpoint.listen(endpointPort, '127.0.0.1', resolve))

	await waitFor(() => fetch(`${adminUrl}/health`).then((r) => r.ok))
	await waitFor(async () => {
		const res = await fetch(`${adminUrl}/deployments`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ uri: `http://127.0.0.1:${endpointPort}` }),
		})
		return res.ok
	})
	await waitFor(() => fetch(`${ingress}/restate/health`).then((r) => r.ok))
}, 60_000)

afterAll(async () => {
	endpoint?.close()
	mcpServer?.close()
	restateProcess?.kill('SIGTERM')
	await new Promise((r) => setTimeout(r, 500))
	if (baseDir) rmSync(baseDir, { recursive: true, force: true })
	rmSync(skillDir, { recursive: true, force: true })
	rmSync(sandboxRoot, { recursive: true, force: true })
})

// ---------------------------------------------------------------- the tests

describe('defineHarnessAgent on a live Restate', () => {
	test('a person is told when a request opens and when it ends: answered, or timed out', async () => {
		const { invocationId } = await post('Asking/q1/ask/send', { prompt: 'long' })
		const asked = await waitFor(async () =>
			notices.find((n) => n.event === 'asked' && n.key === 'q1'),
		)
		// The question comes from the turn, which runs in the session object (not the ask that waits for it).
		expect(asked).toMatchObject({ kind: 'question', question: 'Go on?' })
		expect(asked.invocationId).not.toBe(invocationId)
		expect(await post('Asking/q1/answer', { id: asked.id, answer: 'yes' })).toEqual({
			delivered: true,
		})
		await attach(invocationId)
		expect(notices.find((n) => n.event === 'settled' && n.key === 'q1')).toEqual({
			event: 'settled',
			id: asked.id,
			kind: 'question',
			outcome: 'answered',
			invocationId: asked.invocationId,
			key: 'q1',
		})

		const short = await post('Asking/q2/ask', { prompt: 'short' })
		expect(short.status).toBe('completed')
		expect(notices.find((n) => n.event === 'settled' && n.key === 'q2')).toMatchObject({
			kind: 'question',
			outcome: 'timeout',
		})
	}, 60_000)

	test('sameKey: notices reach a per-session object at the session key', async () => {
		const done = await post('AskingInbox/box7/ask', { prompt: 'short' })
		expect(done.status).toBe('completed')
		expect(inbox.find((n) => n.event === 'asked')).toMatchObject({
			at: 'box7',
			key: 'box7',
			kind: 'question',
		})
		expect(inbox.find((n) => n.event === 'settled')).toMatchObject({
			at: 'box7',
			outcome: 'timeout',
		})
	}, 60_000)

	test('a session turn: plan, question, MCP with headers, a schema tool, a structured answer, memory', async () => {
		const { invocationId } = await post('Assistant/s1/ask/send', {
			prompt: 'Where is my order?',
		})

		const status = await waitFor(async () => {
			const current = await post('Assistant/s1/status')
			return current.requests.length > 0 ? current : undefined
		})
		expect(status.running).toEqual(expect.any(String))
		expect(status.turn).toMatchObject({ message: 'Where is my order?', steering: [] })
		expect(status.queue).toEqual([])
		expect(status.plan).toEqual([
			{ content: 'ask which order', status: 'in_progress' },
			{ content: 'look it up', status: 'pending' },
		])
		expect(status.requests[0]).toMatchObject({
			kind: 'question',
			question: 'Which order?',
			choices: ['O-1', 'O-2'],
		})

		expect(await post('Assistant/s1/answer', { id: 'sign_nope', answer: 'O-1' })).toEqual({
			delivered: false,
			reason: 'no such request is pending',
		})
		expect(
			await post('Assistant/s1/answer', { id: status.requests[0].id, answer: 'O-2' }),
		).toEqual({ delivered: true })

		const result = await attach(invocationId)
		expect(result).toMatchObject({
			status: 'completed',
			output: { summary: 'order O-2', state: 'shipped' },
			steps: 5,
		})

		// MCP: only the allowed tool was offered, the claims header went with every request, the call went through.
		const firstRequest = assistantModel.requests[0]
		const names = firstRequest.tools.map((t) => t.name)
		expect(names).toContain('demo_echo')
		expect(names).not.toContain('demo_secret')
		expect(new Set(mcpSeen.headers)).toEqual(new Set(['{"grants":["temporary"]}']))
		expect(mcpSeen.calls).toEqual([{ name: 'echo', arguments: { text: 'hello' } }])
		// Code mode stays off: no run_program unless asked for.
		expect(names).not.toContain('run_program')

		// After the turn: nothing pending, nothing running; the conversation is there and the next turn sees it.
		expect(await post('Assistant/s1/status')).toMatchObject({
			running: null,
			turn: null,
			queue: [],
			requests: [],
		})
		const history = await post('Assistant/s1/history', { from: 0, limit: 100 })
		expect(history.messages[0]).toEqual({ role: 'user', content: 'Where is my order?' })
		expect(history.messages.length).toBeGreaterThan(8)
		const second = await post('Assistant/s1/ask', { prompt: 'And now?' })
		expect(second.output.summary).toBe(`remembered ${history.messages.length} messages`)

		// Progress went to the pubsub topic of the session.
		const pulled = await post('AgentProgress/s1/pull', { offset: 0 })
		const types = pulled.messages.map((m) => m.type)
		expect(types).toContain('tool-start')
		expect(types).toContain('tool-end')
		expect(pulled.messages.some((m) => m.type === 'tool-progress' && m.value?.plan)).toBe(true)
	}, 60_000)

	test('permissions: a deny rule, and an ask rule answered no', async () => {
		const { invocationId } = await post('Guarded/g1/ask/send', { prompt: 'check orders' })
		const status = await waitFor(async () => {
			const current = await post('Guarded/g1/status')
			return current.requests.length > 0 ? current : undefined
		})
		expect(status.requests[0]).toMatchObject({
			kind: 'approval',
			tool: 'lookup',
			input: { orderId: 'O-7' },
			question: 'Order 7 belongs to another team',
		})
		expect(
			await post('Guarded/g1/answer', { id: status.requests[0].id, answer: 'yes' }),
		).toMatchObject({ delivered: false })
		await post('Guarded/g1/answer', { id: status.requests[0].id, approved: false })
		const result = await attach(invocationId)
		expect(result.status).toBe('completed')
		expect(result.output).toBe(
			'denied:Not approved: Order 7 belongs to another team. | denied:Not allowed: archived orders are off limits.',
		)
	}, 30_000)

	test('schemas: bad arguments and a result outside the output schema reach the model as errors', async () => {
		const result = await post('Strict/ask', { prompt: 'look up' })
		expect(result.output).toBe('error:invalid_input | error:invalid_output')
	}, 30_000)

	test('discovered Restate services and text skills', async () => {
		const result = await post('Toolbox/ask', { prompt: 'weather and greeting' })
		const { tools, results } = JSON.parse(result.output)
		// read_tool_result is the harness's, always listed; no search_tools, since nothing is deferred.
		expect(tools).toEqual(['get_weather', 'load_skill', 'read_skill_file', 'read_tool_result'])
		expect(results[0]).toEqual({ status: 'success', output: { celsius: 4 } })
		expect(JSON.stringify(results[1])).toContain('Always greet by first name.')
		expect(results[2]).toEqual({ status: 'success', output: 'Never use the surname.' })
	}, 30_000)

	test('steer and interrupt a running turn', async () => {
		const { invocationId } = await post('Steered/t1/ask/send', { prompt: 'start' })
		const status = await waitFor(async () => {
			const current = await post('Steered/t1/status')
			return current.requests.length > 0 ? current : undefined
		})
		expect(await post('Steered/t1/steer', { message: 'use Fahrenheit' })).toEqual({
			delivered: true,
			id: expect.any(String),
		})
		await post('Steered/t1/answer', { id: status.requests[0].id, answer: 'yes' })
		const steered = await attach(invocationId)
		expect(steered.status).toBe('completed')
		expect(steered.output).toContain('use Fahrenheit')

		const second = await post('Steered/t2/ask/send', { prompt: 'start again' })
		await waitFor(async () => (await post('Steered/t2/status')).requests.length > 0)
		expect(await post('Steered/t2/interrupt', { reason: 'changed my mind' })).toEqual({
			delivered: true,
		})
		const stopped = await attach(second.invocationId)
		expect(stopped).toMatchObject({ status: 'interrupted', reason: 'changed my mind' })
		expect(await post('Steered/t2/status')).toMatchObject({ running: null, requests: [] })
		// Without a running turn a steering message starts one.
		expect(await post('Steered/t3/steer', { message: 'hello' })).toMatchObject({
			delivered: false,
			reason: 'no turn is running',
			decision: 'start',
		})
		await waitFor(async () => (await post('Steered/t3/status')).requests.length > 0)
		await post('Steered/t3/interrupt', { reason: 'enough' })
	}, 60_000)

	test('controller: steering during a tool reaches the turn', async () => {
		const { invocationId } = await post('Queued/k1/ask/send', { prompt: 'T tool:g1' })
		await waitFor(async () => gate('g1').reached)
		const steered = await post('Queued/k1/steer', { message: 'S use Fahrenheit' })
		expect(steered).toEqual({ delivered: true, id: expect.any(String) })
		const status = await post('Queued/k1/status')
		expect(status.turn.steering).toEqual([{ id: steered.id, message: 'S use Fahrenheit' }])
		gate('g1').open()
		const result = await attach(invocationId)
		// The run records steering as a runtime note the model sees in order.
		expect(result.status).toBe('completed')
		expect(result.output).toStartWith('T tool:g1 | saw: ')
		expect(result.output).toContain('S use Fahrenheit')
		// It took the message: nothing is queued again.
		const after = await waitFor(async () => {
			const current = await post('Queued/k1/status')
			return current.running === null ? current : undefined
		})
		expect(after.queue).toEqual([])
	}, 30_000)

	test('controller: steering that arrives as the turn ends opens the next turn', async () => {
		const { invocationId } = await post('Queued/k2/ask/send', { prompt: 'T hold:h2' })
		// The run is over; the turn is still running (in its close).
		await waitFor(async () => gate('h2').reached)
		expect(await post('Queued/k2/steer', { message: 'S too late' })).toMatchObject({
			delivered: true,
		})
		gate('h2').open()
		expect(await attach(invocationId)).toMatchObject({
			status: 'completed',
			output: 'T hold:h2 | saw: ',
		})
		const history = await waitFor(async () => {
			const page = await post('Queued/k2/history', { from: 0, limit: 50 })
			return page.messages.some((m) => m.content === 'requeued: S too late')
				? page
				: undefined
		})
		expect(history.messages.map((m) => m.content)).toEqual([
			'T hold:h2',
			'T hold:h2 | saw: ',
			'S too late',
			'requeued: S too late',
		])
	}, 30_000)

	test('controller: a busy session queues asks and submits, first in first out', async () => {
		const first = await post('Queued/k3/ask/send', { prompt: 'T tool:g3' })
		await waitFor(async () => gate('g3').reached)
		const second = await post('Queued/k3/ask/send', { prompt: 'T second' })
		await waitFor(async () => (await post('Queued/k3/status')).queue.length === 1)
		expect(await post('Queued/k3/submit', { prompt: 'T third' })).toEqual({
			decision: 'queue',
			position: 2,
		})
		expect((await post('Queued/k3/status')).queue.map((q) => q.message)).toEqual([
			'T second',
			'T third',
		])
		gate('g3').open()
		expect((await attach(first.invocationId)).output).toBe('T tool:g3 | saw: ')
		expect((await attach(second.invocationId)).output).toBe('T second | saw: ')
		const history = await waitFor(async () => {
			const page = await post('Queued/k3/history', { from: 0, limit: 50 })
			return page.messages.some((m) => m.content === 'T third | saw: ') ? page : undefined
		})
		expect(history.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
			'T tool:g3',
			'T second',
			'T third',
		])
	}, 30_000)

	test('controller: an interrupt with a replacement runs it next', async () => {
		const { invocationId } = await post('Queued/k4/ask/send', { prompt: 'T tool:g4' })
		await waitFor(async () => gate('g4').reached)
		expect(
			await post('Queued/k4/interrupt', { reason: 'changed my mind', message: 'T instead' }),
		).toEqual({ delivered: true, queued: true })
		expect((await post('Queued/k4/status')).turn.interrupting).toBe(true)
		gate('g4').open()
		expect(await attach(invocationId)).toMatchObject({
			status: 'interrupted',
			reason: 'changed my mind',
		})
		await waitFor(async () => {
			const page = await post('Queued/k4/history', { from: 0, limit: 50 })
			return page.messages.some((m) => m.content === 'T instead | saw: ')
		})
	}, 30_000)

	test('a sandbox: acquired once by the first tools, suspended after each turn, resumed, destroyed by reset', async () => {
		expect(
			await post('AgentsWithSandbox/b1/configure', {
				sandbox: { files: 'write', commands: true },
			}),
		).toEqual({ configured: true })
		// A turn that uses no sandbox tool does not touch it.
		await post('AgentsWithSandbox/b1/ask', { prompt: 'N1' })
		expect(sandboxCalls).toEqual([])

		const first = JSON.parse((await post('AgentsWithSandbox/b1/ask', { prompt: 'W1' })).output)
		// The batch's two results come in the order they finished.
		expect(first.slice(0, 2)).toContainEqual({
			status: 'success',
			output: 'Wrote 5 bytes to a.txt',
		})
		expect(
			first.slice(0, 2).some((r) => r.status === 'success' && Array.isArray(r.output)),
		).toBe(true)
		const workspace = path.join(sandboxRoot, 'AgentsWithSandbox', 'b1')
		expect(first[2]).toEqual({
			status: 'success',
			output: { exitCode: 0, stdout: `hello ${workspace}\n`, stderr: '' },
		})
		expect(sandboxCalls).toEqual(['provision', 'suspend'])

		// The next turn finds the file: resumed, not provisioned.
		const second = JSON.parse((await post('AgentsWithSandbox/b1/ask', { prompt: 'R1' })).output)
		expect(second).toEqual([{ status: 'success', output: 'hello' }])
		expect(sandboxCalls).toEqual(['provision', 'suspend', 'resume', 'suspend'])

		// A path outside the workspace reaches the model as the call's error.
		const escaped = JSON.parse(
			(await post('AgentsWithSandbox/b1/ask', { prompt: 'X1' })).output,
		)
		expect(escaped[0]).toMatchObject({ status: 'error', code: 'sandbox_error' })
		expect(escaped[0].message).toContain('leaves the sandbox')

		// reset destroys it, after any turn.
		await post('AgentsWithSandbox/b1/reset')
		await waitFor(async () => sandboxCalls.includes('destroy'))
		expect(readFileSafe(path.join(workspace, 'a.txt'))).toBeUndefined()
	}, 60_000)

	test('a long session keeps its conversation in an external store, and history reads it', async () => {
		expect((await post('Remembering/r1/ask', { prompt: 'first' })).output).toBe('turn 1 saw 1')
		expect((await post('Remembering/r1/ask', { prompt: 'second' })).output).toBe('turn 2 saw 3')
		const keys = [...kvStore.keys()]
		expect(keys.length).toBeGreaterThan(0)
		// Scoped by the object that runs the turns.
		expect(keys.every((key) => key.startsWith('RememberingTurns/r1/'))).toBe(true)
		const history = await post('Remembering/r1/history', { from: 0, limit: 10 })
		expect(history.messages.map((m) => m.content)).toEqual([
			'first',
			'turn 1 saw 1',
			'second',
			'turn 2 saw 3',
		])
		// Another session starts empty.
		expect((await post('Remembering/r2/ask', { prompt: 'hello' })).output).toBe('turn 1 saw 1')
	}, 30_000)

	test('a typed skill as a sub-agent, a handler tool, folder skills, loaded instructions, model limits', async () => {
		const result = await post('Specialist/ask', { prompt: 'price it' })
		const { results, instructions, maxOutputTokens, tools } = JSON.parse(result.output)
		expect(results[0]).toMatchObject({ status: 'error', code: 'invalid_input' })
		expect(results[1]).toEqual({ status: 'success', output: { total: 108, currency: 'CHF' } })
		expect(results[2]).toEqual({ status: 'success', output: { celsius: 4 } })
		expect(JSON.stringify(results[3])).toContain('Greet by first name.')
		expect(instructions).toContain('You are the specialist.')
		expect(instructions).toContain('House rules: be brief.')
		expect(maxOutputTokens).toBe(16384)
		expect(tools).toEqual([
			'load_skill',
			'quote',
			'read_skill_file',
			'read_tool_result',
			'weather',
		])
		// The sub-agent ran only for the valid call, with the skill as its instructions and the input as its task.
		expect(quoteModel.requests).toHaveLength(1)
		expect(quoteModel.requests[0].instructions).toContain('Add 8 percent to the amount.')
		expect(quoteModel.requests[0].outputSchema).toMatchObject({
			required: ['total', 'currency'],
		})
	}, 30_000)

	test('genHandler: a generator handler with sdk-gen state and run, validated like any other', async () => {
		expect(await post('GenCounter/c1/add', { by: 2 })).toEqual({ n: 2, doubled: 4 })
		expect(await post('GenCounter/c1/add', { by: 3 })).toEqual({ n: 5, doubled: 10 })
		await expect(post('GenCounter/c1/add', { by: 'x' })).rejects.toThrow('400')
	}, 30_000)

	test('an agent runner: a spec is checked against the runner before it is stored', async () => {
		await expect(post('AgentsBySpec/a0/ask', { prompt: 'hi' })).rejects.toThrow(
			'configure the session',
		)
		await expect(
			post('AgentsBySpec/a0/configure', { mcp: ['nope'], services: ['Payments/pay'] }),
		).rejects.toThrow(
			"The agent spec cannot run: The runner has no MCP server 'nope'; The runner does not allow the service Payments/pay",
		)
		await expect(
			post('AgentsBySpec/a0/configure', {
				guardrails: [{ on: 'answer', guard: 'Compliance/notAGuard' }],
			}),
		).rejects.toThrow('Not a registered guard')
		expect(await post('AgentsBySpec/a0/spec')).toBeNull()
	}, 30_000)

	test('an agent runner: approve always lets a person approve a tool for the rest of the session', async () => {
		const spec = {
			services: ['Weather/get'],
			permissions: [{ tool: '*', effect: 'ask' }],
			approveAlways: true,
		}
		expect(await post('AgentsBySpec/a4/configure', spec)).toEqual({ configured: true })
		const { invocationId } = await post('AgentsBySpec/a4/ask/send', { prompt: 'R4 weather' })
		const status = await waitFor(async () => {
			const current = await post('AgentsBySpec/a4/status')
			return current.requests.length > 0 ? current : undefined
		})
		// The request offers it; the answer takes it.
		expect(status.requests[0]).toMatchObject({
			kind: 'approval',
			tool: 'get_weather',
			always: true,
		})
		expect(status.approvedAlways).toEqual([])
		await post('AgentsBySpec/a4/answer', {
			id: status.requests[0].id,
			approved: true,
			always: true,
		})
		// The second call ran without a request (it would wait for a person otherwise).
		const result = await attach(invocationId)
		expect(result.status).toBe('completed')
		expect(JSON.parse(result.output)).toEqual([
			{ status: 'success', output: { celsius: 4 } },
			{ status: 'success', output: { celsius: 4 } },
		])
		expect((await post('AgentsBySpec/a4/status')).approvedAlways).toEqual(['get_weather'])
		// reset forgets it with the rest of the session.
		await post('AgentsBySpec/a4/reset')
		await waitFor(
			async () => (await post('AgentsBySpec/a4/status')).approvedAlways.length === 0,
		)
	}, 60_000)

	test('an agent runner: without approveAlways, "always" in an answer approves only that call', async () => {
		const spec = { services: ['Weather/get'], permissions: [{ tool: '*', effect: 'ask' }] }
		expect(await post('AgentsBySpec/a4b/configure', spec)).toEqual({ configured: true })
		const { invocationId } = await post('AgentsBySpec/a4b/ask/send', { prompt: 'R4 weather' })
		for (let round = 0; round < 2; round++) {
			const status = await waitFor(async () => {
				const current = await post('AgentsBySpec/a4b/status')
				return current.requests.length > 0 ? current : undefined
			})
			expect(status.requests[0].always).toBeUndefined()
			await post('AgentsBySpec/a4b/answer', {
				id: status.requests[0].id,
				approved: true,
				always: true,
			})
		}
		expect((await attach(invocationId)).status).toBe('completed')
		expect((await post('AgentsBySpec/a4b/status')).approvedAlways).toEqual([])
	}, 60_000)

	test('an agent runner: code mode offers run_program only when the spec asks for it', async () => {
		const tools = async (key, spec) => {
			await post(`AgentsBySpec/${key}/configure`, spec)
			return JSON.parse(
				(await post(`AgentsBySpec/${key}/ask`, { prompt: 'R5 tools' })).output,
			)
		}
		expect(await tools('a5', { services: ['Weather/get'], codeMode: true })).toContain(
			'run_program',
		)
		expect(await tools('a5b', { services: ['Weather/get'] })).not.toContain('run_program')
	}, 60_000)

	test('an agent runner: every guardrail point, claims, services, skills and a guard service', async () => {
		expect(await post('AgentsBySpec/a1/configure', agentSpec)).toEqual({ configured: true })
		expect(await post('AgentsBySpec/a1/spec')).toEqual(agentSpec)
		const headersBefore = mcpSeen.headers.length

		const result = await post('AgentsBySpec/a1/ask', {
			prompt: 'R1 my account is CH93 0076 2011 6238 5295 7',
		})
		expect(result.status).toBe('completed')
		const { first, results } = JSON.parse(result.output)
		// input: the IBAN never reached the model.
		expect(first).toBe('R1 my account is [redacted:iban]')
		// tool: the rule denied the forbidden call; the allowed one ran, its result redacted.
		expect(results[0]).toMatchObject({ status: 'denied' })
		expect(results[0].message).toContain('not that')
		// An MCP result is {content: [...]}: redaction reaches inside it and keeps the shape.
		expect(results[1]).toEqual({
			status: 'success',
			output: { content: [{ type: 'text', text: 'echo: mail [redacted:email]' }] },
		})
		// services and a typed skill as a sub-agent.
		expect(results[2]).toEqual({ status: 'success', output: { celsius: 4 } })
		expect(results[3]).toEqual({ status: 'success', output: { total: 108, currency: 'CHF' } })
		// answer: the guard rejected the first answer, with the agent's name and the guard context; the model tried again.
		expect(
			runnerRequests.some((r) =>
				r.messages.some(
					(m) =>
						typeof m.content === 'string' &&
						m.content.includes('No promises (advisor, t1).'),
				),
			),
		).toBe(true)
		// The MCP server was told the spec's claims, in the runner's header.
		expect(mcpSeen.headers.slice(headersBefore)).toContain('{"tenant":"t1"}')
	}, 60_000)

	test('a stateless runner: a guard that fails rejects the answer, or fails the run, as onError says', async () => {
		const failing = (onError) => ({
			limits: { maxSteps: 3 },
			guardrails: [
				{ on: 'answer', guard: 'Compliance/broken', ...(onError ? { onError } : {}) },
			],
		})
		const rejected = await post('AgentsOnce/ask', { spec: failing(), prompt: 'R2 go' })
		expect(rejected.status).toBe('stopped')
		await expect(
			post('AgentsOnce/ask', { spec: failing('fail'), prompt: 'R2 go' }),
		).rejects.toThrow('the guard Compliance/broken failed: policy store down')
		await expect(
			post('AgentsOnce/ask', {
				spec: {
					guardrails: [
						{ on: 'answer', guard: 'Compliance/checkAnswer', onReject: 'fail' },
					],
				},
				prompt: 'R2 go',
			}),
		).rejects.toThrow('rejected the answer: No promises')
	}, 60_000)

	test('an mcp function: the servers and headers of each run come from the host, a refusal ends the turn', async () => {
		const headersBefore = mcpSeen.headers.length
		const result = await post('AgentsPerRun/ask', {
			spec: { mcp: ['demo'], host: { run: 'r-42' } },
			prompt: 'R3 go',
		})
		expect(result.status).toBe('completed')
		expect(JSON.parse(result.output)).toEqual({
			status: 'success',
			output: { content: [{ type: 'text', text: 'echo: per run' }] },
		})
		expect(mcpSeen.headers.slice(headersBefore)).toContain('{"run":"r-42"}')
		await expect(
			post('AgentsPerRun/ask', {
				spec: { mcp: ['demo'], host: { run: 'refused' } },
				prompt: 'R3 go',
			}),
		).rejects.toThrow('no MCP servers for this run')
	}, 60_000)
})
