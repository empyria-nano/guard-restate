import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
	checkProvider,
	clipped,
	containedPath,
	defineAgentRunner,
	defineHarnessAgent,
	localFolderProvider,
	MAX_SANDBOX_TEXT_BYTES,
	sandboxProviders,
	sandboxTools,
	specProblems,
} from '../../harness.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'sandbox-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const signal = new AbortController().signal

describe('localFolderProvider', () => {
	const provider = localFolderProvider({ root })

	test('a folder per agent and session, files and commands inside it, destroyed with its files', async () => {
		const ref = await provider.provision({ agent: 'Helper', key: 'a/../b.c', signal })
		expect(ref).toEqual({
			provider: 'local',
			root: path.join(root, 'Helper', 'a%2F%2E%2E%2Fb%2Ec'),
		})
		const client = provider.connect(ref)
		await client.writeFile('notes/a.txt', 'hello', { signal })
		expect(await client.listFiles('.', { signal })).toEqual(['notes/'])
		expect(await client.listFiles('notes', { signal })).toEqual(['a.txt'])
		expect(await client.readFile('notes/a.txt', { signal })).toBe('hello')

		const ran = await client.executeCommand(
			{ command: 'cat a.txt; echo "home=$HOME"; echo "secret=$LEAK"', cwd: 'notes' },
			{ signal },
		)
		expect(ran.exitCode).toBe(0)
		expect(ran.stdout).toBe(`hellohome=${ref.root}\nsecret=\n`)
		const failed = await client.executeCommand({ command: 'exit 3' }, { signal })
		expect(failed.exitCode).toBe(3)

		// Suspend keeps the files, resume makes the folder again if it went.
		expect(await provider.suspend(ref, { signal })).toEqual(ref)
		expect(await provider.resume(ref, { signal })).toEqual(ref)
		await provider.destroy(ref, { signal })
		expect(existsSync(ref.root)).toBe(false)
		await provider.resume(ref, { signal })
		expect(existsSync(ref.root)).toBe(true)
	})

	test('paths cannot leave the workspace, nor a ref the root', async () => {
		const ref = await provider.provision({ agent: 'Helper', key: 'k2', signal })
		const client = provider.connect(ref)
		await expect(client.readFile('../../x', { signal })).rejects.toThrow('leaves the sandbox')
		await expect(client.writeFile('/etc/x', 'no', { signal })).rejects.toThrow(
			'leaves the sandbox',
		)
		await expect(
			client.executeCommand({ command: 'pwd', cwd: '..' }, { signal }),
		).rejects.toThrow('leaves the sandbox')
		expect(() => provider.connect({ provider: 'local', root: '/etc' })).toThrow(
			'leaves the sandbox',
		)
		expect(() => provider.connect({ provider: 'docker', root })).toThrow("Expected a 'local'")
		expect(containedPath('/a/b', '.')).toBe('/a/b')
	})

	test('a command times out with exit code 124', async () => {
		const ref = await provider.provision({ agent: 'Helper', key: 'k3', signal })
		const result = await provider
			.connect(ref)
			.executeCommand({ command: 'sleep 5', timeoutMs: 100 }, { signal })
		expect(result.exitCode).toBe(124)
	})

	test('a cancelled command rejects', async () => {
		const ref = await provider.provision({ agent: 'Helper', key: 'k4', signal })
		const controller = new AbortController()
		const running = provider
			.connect(ref)
			.executeCommand({ command: 'sleep 5' }, { signal: controller.signal })
		controller.abort()
		await expect(running).rejects.toThrow()
	})
})

describe('providers', () => {
	const fake = (name, calls) => ({
		name,
		provision: async () => {
			calls.push(`${name}:provision`)
			return { provider: name }
		},
		suspend: async (ref) => {
			calls.push(`${name}:suspend`)
			return ref
		},
		resume: async (ref) => ref,
		destroy: async () => calls.push(`${name}:destroy`),
		connect: () => ({}),
	})

	test('sandboxProviders: new sandboxes from the default, a ref keeps its provider', async () => {
		const calls = []
		const both = sandboxProviders({ a: fake('a', calls), b: fake('b', calls) }, 'b')
		expect(await both.provision({ agent: 'x', key: 'y', signal })).toEqual({ provider: 'b' })
		await both.suspend({ provider: 'a' }, { signal })
		await both.destroy({ provider: 'a' }, { signal })
		expect(calls).toEqual(['b:provision', 'a:suspend', 'a:destroy'])
		expect(() => both.connect({ provider: 'c' })).toThrow("No sandbox provider 'c'")
		expect(() => sandboxProviders({ a: fake('a', calls) }, 'b')).toThrow("no provider 'b'")
		expect(() => sandboxProviders({ a: fake('z', calls) }, 'a')).toThrow("listed as 'a'")
	})

	test('checkProvider wants a name and every operation', () => {
		expect(() => checkProvider({ name: 'x' })).toThrow('needs provision')
		expect(() => checkProvider({})).toThrow('name')
		expect(() => defineHarnessAgent({ name: 'S', agent: {}, sandbox: { name: 'x' } })).toThrow(
			'memory',
		)
		expect(() =>
			defineHarnessAgent({ name: 'S', memory: 'session', agent: {}, sandbox: { name: 'x' } }),
		).toThrow('needs provision')
	})
})

describe('sandboxTools', () => {
	const sandbox = { client: () => undefined, release: () => undefined }

	test('a grant gives exactly its tools', () => {
		expect(Object.keys(sandboxTools(sandbox))).toEqual([])
		expect(Object.keys(sandboxTools(sandbox, { files: 'read' }))).toEqual([
			'list_files',
			'read_file',
		])
		expect(Object.keys(sandboxTools(sandbox, { files: 'write', commands: true }))).toEqual([
			'list_files',
			'read_file',
			'write_file',
			'run_command',
		])
		expect(Object.keys(sandboxTools(sandbox, { commands: true }))).toEqual(['run_command'])
		expect(() => sandboxTools({})).toThrow('turn sandbox')
		expect(() => sandboxTools(sandbox, { files: true })).toThrow('files')
	})

	test('clipped cuts long text before it is journaled, with a note', () => {
		expect(clipped('short', 'file')).toBe('short')
		const long = clipped('x'.repeat(MAX_SANDBOX_TEXT_BYTES + 10), 'stdout')
		expect(long.endsWith('[stdout cut off: 10 more bytes]')).toBe(true)
	})
})

describe('a runner with a sandbox', () => {
	const llm = { LLM_BASE_URL: 'http://llm.test/v1' }

	test('a spec may grant the sandbox only when the runner has one', () => {
		expect(specProblems({ sandbox: { files: 'read' } }, { name: 'r', llm })).toEqual([
			'This runner has no sandbox',
		])
		expect(
			specProblems(
				{ sandbox: { files: 'write', commands: true } },
				{ name: 'r', llm, sandbox: localFolderProvider({ root }) },
			),
		).toEqual([])
		expect(specProblems({ sandbox: { files: false } }, { name: 'r', llm })).toEqual([])
	})

	test('a stateless runner refuses a sandbox', () => {
		expect(() =>
			defineAgentRunner({
				name: 'Once',
				llm,
				memory: 'none',
				sandbox: localFolderProvider({ root }),
			}),
		).toThrow('memory')
		expect(() =>
			defineAgentRunner({ name: 'Ok', llm, sandbox: localFolderProvider({ root }) }),
		).not.toThrow()
	})
})
