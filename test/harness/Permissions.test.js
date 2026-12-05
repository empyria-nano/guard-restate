import { describe, expect, test } from 'bun:test'
import { compileRule, decide, globToRegExp, permissions } from '../../harness.js'

const compile = (rules) => rules.map((rule, index) => compileRule(rule, index))

describe('decide', () => {
	const rules = compile([
		{ tool: '*', effect: 'allow' },
		{ tool: 'shell', field: 'command', pattern: 'rm *', effect: 'deny', reason: 'no deleting' },
		{ tool: 'shell', field: 'command', pattern: 'git push*', effect: 'ask' },
		{ tool: 's3_*', effect: 'deny' },
	])

	test('the last matching rule wins', () => {
		expect(decide(rules, { name: 'read', input: {} })).toEqual({ effect: 'allow', rule: 0 })
		expect(decide(rules, { name: 'shell', input: { command: 'rm -rf /' } })).toEqual({
			effect: 'deny',
			reason: 'no deleting',
			rule: 1,
		})
		expect(decide(rules, { name: 'shell', input: { command: 'git push origin' } })).toEqual({
			effect: 'ask',
			rule: 2,
		})
		expect(decide(rules, { name: 's3_list', input: {} })).toEqual({ effect: 'deny', rule: 3 })
	})

	test('a field rule does not match a call without that string argument', () => {
		expect(decide(rules, { name: 'shell', input: { command: 7 } })).toEqual({
			effect: 'allow',
			rule: 0,
		})
		expect(decide(rules, { name: 'shell', input: null })).toEqual({ effect: 'allow', rule: 0 })
	})

	test('no match falls back', () => {
		expect(
			decide(compile([{ tool: 'x', effect: 'allow' }]), { name: 'y', input: {} }, 'deny'),
		).toEqual({ effect: 'deny' })
	})
})

describe('compileRule and permissions', () => {
	test('refuses malformed rules and fallbacks', () => {
		expect(() => compileRule({ tool: 'x', effect: 'maybe' })).toThrow(TypeError)
		expect(() => compileRule({ effect: 'allow' })).toThrow(TypeError)
		expect(() => compileRule({ tool: 'x', effect: 'allow', field: 'a' })).toThrow(TypeError)
		expect(() => permissions('nope')).toThrow(TypeError)
		expect(() => permissions([], { fallback: 'perhaps' })).toThrow(TypeError)
	})

	test('returns a beforeTool hook', () => {
		expect(typeof permissions([{ tool: '*', effect: 'allow' }]).beforeTool).toBe('function')
	})

	test('globs are anchored, literal apart from * and ?', () => {
		expect(globToRegExp('s3_*').test('s3_list')).toBe(true)
		expect(globToRegExp('s3_*').test('xs3_list')).toBe(false)
		expect(globToRegExp('a.b').test('axb')).toBe(false)
		expect(globToRegExp('v?').test('v1')).toBe(true)
	})
})
