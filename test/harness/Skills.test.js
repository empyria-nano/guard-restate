import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { folderSkills, parseSkill, textSkills } from '../../harness.js'

const signal = new AbortController().signal
const files = {
	'greeting/SKILL.md':
		'---\nname: greeting\ndescription: "How to greet."\n---\nGreet by first name.',
	'greeting/notes.md': 'No surnames.',
	'bare/SKILL.md': 'No front matter here.',
}
const readText = async (file) => files[file]

describe('parseSkill', () => {
	test('front matter and body', () => {
		expect(parseSkill(files['greeting/SKILL.md'])).toEqual({
			meta: { name: 'greeting', description: 'How to greet.' },
			body: 'Greet by first name.',
		})
		expect(parseSkill('plain')).toEqual({ meta: {}, body: 'plain' })
	})
})

describe('textSkills', () => {
	const source = textSkills({ names: ['greeting', 'bare', 'missing'], readText })

	test('lists only the named skills that exist', async () => {
		expect(await source.list({ signal })).toEqual([
			{ name: 'greeting', description: 'How to greet.', location: 'greeting' },
			{ name: 'bare', description: '', location: 'bare' },
		])
	})

	test('loads a body and reads files inside the skill only', async () => {
		const [greeting] = await source.list({ signal })
		expect(await source.load(greeting, { signal })).toBe('Greet by first name.')
		expect(await source.read(greeting, './notes.md', { signal })).toBe('No surnames.')
		await expect(source.read(greeting, '../bare/SKILL.md', { signal })).rejects.toThrow(
			'outside the skill',
		)
		await expect(source.read(greeting, '/etc/passwd', { signal })).rejects.toThrow(
			'outside the skill',
		)
		await expect(source.read(greeting, 'gone.md', { signal })).rejects.toThrow('No file')
	})

	test('a prefix goes before every path', async () => {
		const seen = []
		await textSkills({
			names: ['a'],
			prefix: 'skills/',
			readText: async (file) => (seen.push(file), undefined),
		}).list({ signal })
		expect(seen).toEqual(['skills/a/SKILL.md'])
	})

	test('needs names and a reader', () => {
		expect(() => textSkills({ readText })).toThrow(TypeError)
		expect(() => textSkills({ names: [] })).toThrow(TypeError)
	})
})

describe('folderSkills', () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), 'skills-'))
	afterAll(() => rmSync(dir, { recursive: true, force: true }))
	mkdirSync(path.join(dir, 'greeting'))
	writeFileSync(path.join(dir, 'greeting', 'SKILL.md'), files['greeting/SKILL.md'])
	mkdirSync(path.join(dir, 'empty'))

	test('offers every subfolder with a SKILL.md, or only the named ones', async () => {
		expect((await folderSkills(dir).list({ signal })).map((s) => s.name)).toEqual(['greeting'])
		expect(await folderSkills(dir, { names: ['empty'] }).list({ signal })).toEqual([])
	})
})
