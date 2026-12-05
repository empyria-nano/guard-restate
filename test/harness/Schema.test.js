import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { agentOutput, describeErrors, jsonChecker, schema } from '../../harness.js'

const Order = {
	type: 'object',
	properties: {
		orderId: { type: 'string', pattern: '^O-[0-9]+$' },
		priority: { type: 'string', enum: ['low', 'high'], default: 'low' },
	},
	required: ['orderId'],
	additionalProperties: false,
}

describe('schema', () => {
	test('the harness sees our JSON Schema, unchanged, in both conversion modes', () => {
		const s = schema(Order)
		const { $schema, ...asInput } = z.toJSONSchema(s, { io: 'input' })
		expect(asInput).toEqual(Order)
		const { $schema: _, ...asOutput } = z.toJSONSchema(s)
		expect(asOutput).toEqual(Order)
		expect($schema).toContain('json-schema.org')
	})

	test('our validator decides, and its defaults apply', () => {
		const s = schema(Order)
		expect(s.safeParse({ orderId: 'O-1' })).toEqual({
			success: true,
			data: { orderId: 'O-1', priority: 'low' },
		})
		const bad = s.safeParse({ orderId: 'nope', extra: 1 })
		expect(bad.success).toBe(false)
		expect(bad.error.issues[0].message).toContain('/orderId')
	})

	test('maxBytes refuses a large value before validating it', () => {
		const s = schema({ type: 'object' }, undefined, { maxBytes: 20 })
		expect(s.safeParse({ a: 'short' }).success).toBe(true)
		const big = s.safeParse({ a: 'x'.repeat(50) })
		expect(big.success).toBe(false)
		expect(big.error.issues[0].message).toContain('over the limit of 20')
	})

	test('agentOutput is the same adapter', () => {
		expect(agentOutput(Order).safeParse({ orderId: 'O-2' }).success).toBe(true)
	})

	test('refuses what is not a schema object', () => {
		expect(() => schema(null)).toThrow(TypeError)
		expect(() => schema([])).toThrow(TypeError)
	})
})

describe('jsonChecker and describeErrors', () => {
	test('checks without throwing', () => {
		const check = jsonChecker(Order)
		expect(check({ orderId: 'O-3' })).toEqual({
			valid: true,
			data: { orderId: 'O-3', priority: 'low' },
		})
		const verdict = check({})
		expect(verdict.valid).toBe(false)
		expect(typeof verdict.message).toBe('string')
	})

	test('one short line per error, cut when long', () => {
		expect(describeErrors([{ instancePath: '/a', message: 'bad' }, { message: 'worse' }])).toBe(
			'/a: bad; worse',
		)
		expect(describeErrors([])).toBe('does not match the schema')
		expect(describeErrors([{ message: 'x'.repeat(3000) }]).length).toBeLessThan(1600)
	})
})
