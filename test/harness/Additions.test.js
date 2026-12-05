import { describe, expect, test } from 'bun:test'
import {
	genHandler,
	HARNESS_AGENT_DEFAULTS,
	harnessModelOptions,
	modelLimits,
	readModelLimits,
	SKILL_TASK_INPUT,
	skillTool,
	textSkills,
} from '../../harness.js'
import { defineService, withValidation } from '../../index.js'

const env = { LLM_BASE_URL: 'http://llm.test/v1', MODEL_ID: 'm' }

describe('model limits', () => {
	test('a model record becomes the harness options', () => {
		expect(modelLimits({ context: 262144, input: 229376, output: 32768 })).toEqual({
			contextWindow: 262144,
			maxOutputTokens: 32768,
		})
		expect(modelLimits({ context: 131072 })).toEqual({ contextWindow: 131072 })
		expect(modelLimits(undefined)).toEqual({})
	})

	test('refuses limits that cannot be right', () => {
		expect(() => modelLimits({ context: 0 })).toThrow(TypeError)
		expect(() => modelLimits({ context: 1.5 })).toThrow(TypeError)
		expect(() => modelLimits({ context: 1000, output: 1000 })).toThrow('smaller than context')
		expect(() => modelLimits('big')).toThrow(TypeError)
	})

	test('env gives them for a service with one model', () => {
		expect(
			readModelLimits({ MODEL_CONTEXT_WINDOW: '131072', MODEL_OUTPUT_TOKENS: '16384' }),
		).toEqual({
			context: 131072,
			output: 16384,
		})
		expect(readModelLimits({ MODEL_CONTEXT_WINDOW: '' })).toEqual({})
		expect(() => readModelLimits({ MODEL_OUTPUT_TOKENS: 'lots' })).toThrow(
			'MODEL_OUTPUT_TOKENS',
		)
	})

	test('harnessModelOptions: the model, and limits from the record over env', () => {
		const fromRecord = harnessModelOptions(
			{ ...env, MODEL_CONTEXT_WINDOW: '999999' },
			{ limit: { context: 131072, output: 16384 } },
		)
		expect(typeof fromRecord.model).toBe('function')
		expect(fromRecord).toMatchObject({ contextWindow: 131072, maxOutputTokens: 16384 })
		expect(harnessModelOptions({ ...env, MODEL_CONTEXT_WINDOW: '200000' })).toMatchObject({
			contextWindow: 200000,
		})
	})
})

describe('agent defaults', () => {
	test('code mode off and a step budget for agents that plan and ask', () => {
		expect(HARNESS_AGENT_DEFAULTS).toEqual({ codeMode: false, maxSteps: 30 })
		expect(Object.isFrozen(HARNESS_AGENT_DEFAULTS)).toBe(true)
	})
})

describe('skillTool', () => {
	const readText = async () => undefined
	const model = () => undefined

	test('checks its spec when called', () => {
		expect(() => skillTool({ readText, agent: { model } })).toThrow('skill folder')
		expect(() => skillTool({ skill: '../x', readText, agent: { model } })).toThrow(
			'skill folder',
		)
		expect(() => skillTool({ skill: 'quote', agent: { model } })).toThrow('readText')
		expect(() => skillTool({ skill: 'quote', readText, agent: {} })).toThrow('model')
		expect(() =>
			skillTool({ skill: 'quote', readText, agent: { model, instructions: () => 'x' } }),
		).toThrow('instructions')
	})

	test('is an operation, and a skill without schemas takes a task', () => {
		const op = skillTool({ skill: 'quote', readText, agent: { model } })
		expect(typeof op[Symbol.iterator]).toBe('function')
		expect(SKILL_TASK_INPUT.required).toEqual(['task'])
	})
})

describe('genHandler and generator handlers', () => {
	test('takes only a generator function', () => {
		expect(typeof genHandler(function* () {})).toBe('function')
		expect(() => genHandler(async () => {})).toThrow(TypeError)
	})

	test('a raw generator handler is refused, with the fix in the message', () => {
		expect(() => withValidation({}, {}, function* () {})).toThrow('genHandler')
		expect(() => defineService({ name: 'G', handlers: { run: function* () {} } })).toThrow(
			'G/run: a generator handler needs genHandler',
		)
	})
})

describe('textSkills over an S3-like reader', () => {
	test('getObject answering null is a missing file', async () => {
		const objects = { 'a/SKILL.md': '---\nname: a\ndescription: A.\n---\nBody.' }
		const s3 = { getObject: async (key) => objects[key] ?? null }
		const source = textSkills({ names: ['a', 'b'], readText: (key) => s3.getObject(key) })
		const signal = new AbortController().signal
		expect(await source.list({ signal })).toEqual([
			{ name: 'a', description: 'A.', location: 'a' },
		])
	})
})
