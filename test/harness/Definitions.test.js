import { describe, expect, mock, test } from 'bun:test'
import {
	asyncTool,
	defineHarnessAgent,
	handlerTool,
	harnessModel,
	instructionsFrom,
	mcpToolSet,
	planTool,
	progressTo,
	questionTool,
	serviceTools,
	tool,
	withHeaders,
} from '../../harness.js'
import { companionsOf, handlerContract, withCompanions, withValidation } from '../../index.js'

const Input = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }

describe('tools', () => {
	test('take our schemas and show them to the model', () => {
		const t = asyncTool({
			description: 'Asks.',
			input: Input,
			output: { type: 'object' },
			async execute() {},
		})
		expect(t.description).toBe('Asks.')
		expect(t.inputSchema).toMatchObject({
			type: 'object',
			properties: { q: { type: 'string' } },
			required: ['q'],
		})
	})

	test('refuse a spec without description, input, execute, or with a bad cap', () => {
		const execute = async () => {}
		expect(() => asyncTool({ input: Input, execute })).toThrow('description')
		expect(() => asyncTool({ description: 'x', execute })).toThrow('input')
		expect(() => asyncTool({ description: 'x', input: Input })).toThrow('execute')
		expect(() => tool({ description: 'x', input: Input })).toThrow('execute')
		expect(() => handlerTool({ description: 'x', input: Input })).toThrow('call')
		expect(() =>
			asyncTool({ description: 'x', input: Input, execute, maxOutputBytes: 0 }),
		).toThrow('maxOutputBytes')
	})

	test('plan and question tools are ready-made', () => {
		expect(planTool().inputSchema.properties.items.type).toBe('array')
		expect(questionTool().inputSchema.required).toEqual(['question'])
	})
})

describe('defineHarnessAgent', () => {
	const agent = { model: () => undefined }

	test('a stateless agent is a service with ask; a session agent an object with the session handlers', () => {
		const service = defineHarnessAgent({ name: 'A1', agent })
		expect(Object.keys(service.service)).toEqual(['ask'])
		const object = defineHarnessAgent({ name: 'A2', memory: 'session', agent })
		expect(Object.keys(object.object).sort()).toEqual([
			'answer',
			'ask',
			'enqueue',
			'history',
			'interrupt',
			'reset',
			'status',
			'steer',
			'submit',
			'turnEnded',
		])
		// The turns run in a second, private object, served with the controller.
		const [turns] = companionsOf(object)
		expect(turns.name).toBe('A2Turns')
		expect(turns.options.ingressPrivate).toBe(true)
		expect(Object.keys(turns.object).sort()).toEqual([
			'answer',
			'history',
			'reset',
			'state',
			'turn',
		])
		expect(withCompanions([object, service])).toEqual([object, turns, service])
	})

	test('refuses an invalid spec', () => {
		expect(() => defineHarnessAgent({ agent })).toThrow('name')
		expect(() => defineHarnessAgent({ name: 'x', memory: 'forever', agent })).toThrow('memory')
		expect(() => defineHarnessAgent({ name: 'x' })).toThrow('agent options')
		expect(() => defineHarnessAgent({ name: 'x', agent, conversation: () => ({}) })).toThrow(
			'session',
		)
		expect(() => defineHarnessAgent({ name: 'x', agent, respond: 'no' })).toThrow('respond')
	})
})

describe('connectors', () => {
	test('check their arguments', () => {
		expect(() => mcpToolSet()).toThrow(TypeError)
		expect(() => serviceTools({})).toThrow(TypeError)
		expect(() => instructionsFrom('text')).toThrow(TypeError)
		expect(() => progressTo('')).toThrow(TypeError)
		expect(() => harnessModel({})).toThrow(TypeError)
	})

	test('harnessModel builds a model from the LLM env', () => {
		expect(typeof harnessModel({ LLM_BASE_URL: 'http://llm.test/v1', MODEL_ID: 'm' })).toBe(
			'function',
		)
		expect(
			typeof harnessModel(
				{ LLM_BASE_URL: 'http://llm.test/v1', MODEL_ID: 'm' },
				{ model: 'other' },
			),
		).toBe('function')
	})

	test('withHeaders sets its headers on every request', async () => {
		const seen = mock(async () => new Response('ok'))
		await withHeaders({ 'x-claims': 'c' }, seen)('http://mcp.test', {
			headers: { 'x-claims': 'old', accept: 'a' },
		})
		const headers = seen.mock.calls[0][1].headers
		expect(headers.get('x-claims')).toBe('c')
		expect(headers.get('accept')).toBe('a')
	})
})

describe('withValidation tool option', () => {
	test('is kept in the contract and checked', () => {
		const handler = withValidation({}, {}, async () => ({}), { tool: 'get_weather' })
		expect(handlerContract(handler).tool).toBe('get_weather')
		expect(() => withValidation({}, {}, async () => ({}), { tool: 'bad name' })).toThrow(
			TypeError,
		)
	})
})
