import { exec } from 'node:child_process'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TerminalError } from '@restatedev/restate-sdk'
import { channel, gen, run, state } from '@restatedev/restate-sdk-gen'

// A session's sandbox: its tool execution environment and persistent workspace, after the reference architecture of
// `@restatedev/harness` (`sandbox/`, `docs/sandboxes.md`). Files one turn writes are there for the next turns of the session.
//
// The turn owns the durable lifecycle (`openTurnSandbox`); a provider (`SandboxProvider`) owns the vendor operations; tools
// see only a `SandboxClient`. There is no sandbox service: the session object, keyed by session, keeps the provider's ref in
// its state, and its `turn` handler is exclusive, so at most one turn uses the sandbox and no lease is needed.

/** Where the session object keeps the sandbox's ref. */
export const SANDBOX_KEY = 'sandbox'

/**
 * @typedef {{provider: string} & Record<string, unknown>} SandboxRef What it takes to reconnect to a sandbox: small JSON,
 *   the only provider data Restate stores. `provider` names the provider that made it, which keeps serving it.
 * @typedef {{signal: AbortSignal}} SandboxOperationOptions The run's signal: aborted when the invocation is cancelled.
 * @typedef {{command: string, cwd?: string, timeoutMs?: number}} SandboxCommand One foreground command.
 * @typedef {{exitCode: number, stdout: string, stderr: string}} SandboxCommandResult
 *
 * @typedef {Object} SandboxClient What tools use. Paths are relative to the workspace and must not leave it; text is UTF-8.
 * @property {(path: string, options: SandboxOperationOptions) => Promise<string[]>} listFiles Entries, directories with `/`.
 * @property {(path: string, options: SandboxOperationOptions) => Promise<string>} readFile
 * @property {(path: string, content: string, options: SandboxOperationOptions) => Promise<void>} writeFile The whole file.
 * @property {(command: SandboxCommand, options: SandboxOperationOptions) => Promise<SandboxCommandResult>} executeCommand
 *   Returns when the command exits or times out; nothing runs in the background unless the command itself starts it.
 *
 * @typedef {Object} SandboxProvider A vendor's lifecycle, each operation called in its own journaled `run` with its signal.
 *   Operations must be safe to retry: a retry may follow a success whose answer was not recorded yet.
 * @property {string} name What its refs say in `provider`.
 * @property {(options: SandboxOperationOptions & {agent: string, key: string}) => Promise<SandboxRef>} provision A new
 *   sandbox for the session `key` of the agent `agent`.
 * @property {(ref: SandboxRef, options: SandboxOperationOptions) => Promise<SandboxRef>} suspend Keep the files, release the
 *   compute (a container stops); answers the ref to store.
 * @property {(ref: SandboxRef, options: SandboxOperationOptions) => Promise<SandboxRef>} resume Compute again over the same
 *   files (a new container on the same volume); answers the ref to store.
 * @property {(ref: SandboxRef, options: SandboxOperationOptions) => Promise<void>} destroy The sandbox and its files.
 * @property {(ref: SandboxRef) => SandboxClient} connect Synchronous and process-local: only builds a client around the ref.
 */

/**
 * One provider made of several, as `sandbox` of an agent takes it: new sandboxes come from `defaultName`, an existing ref
 * keeps the provider that made it (by its `provider` field), so changing the default migrates nothing.
 * @param {Record<string, SandboxProvider>} providers By name; each provider's `name` must match.
 * @param {string} defaultName
 * @returns {SandboxProvider}
 */
export function sandboxProviders(providers, defaultName) {
	for (const [name, provider] of Object.entries(providers ?? {})) checkProvider(provider, name)
	if (!providers?.[defaultName])
		throw new TypeError(`sandboxProviders: no provider '${defaultName}'`)
	const of = (ref) => {
		const provider = providers[ref?.provider]
		if (!provider)
			throw new TerminalError(`No sandbox provider '${ref?.provider}' for this sandbox`)
		return provider
	}
	return {
		name: defaultName,
		provision: (options) => providers[defaultName].provision(options),
		suspend: (ref, options) => of(ref).suspend(ref, options),
		resume: (ref, options) => of(ref).resume(ref, options),
		destroy: (ref, options) => of(ref).destroy(ref, options),
		connect: (ref) => of(ref).connect(ref),
	}
}

/**
 * Checks that `provider` has the shape of a {@link SandboxProvider}.
 * @param {unknown} provider
 * @param {string} [name] The name it must have.
 * @returns {SandboxProvider}
 * @throws {TypeError}
 */
export function checkProvider(provider, name) {
	if (!provider || typeof provider !== 'object')
		throw new TypeError('A sandbox provider is an object')
	if (typeof provider.name !== 'string' || provider.name === '')
		throw new TypeError('A sandbox provider needs a name')
	if (name !== undefined && provider.name !== name)
		throw new TypeError(`The sandbox provider '${provider.name}' is listed as '${name}'`)
	for (const operation of ['provision', 'suspend', 'resume', 'destroy', 'connect']) {
		if (typeof provider[operation] !== 'function')
			throw new TypeError(`The sandbox provider '${provider.name}' needs ${operation}`)
	}
	return provider
}

/**
 * @typedef {Object} TurnSandbox One turn's sandbox, acquired on first use.
 * @property {() => import('@restatedev/restate-sdk-gen').Operation<SandboxClient>} client Resumes the stored sandbox, or
 *   provisions one, on the first call of the turn; tools running alongside wait for that one acquisition.
 * @property {() => import('@restatedev/restate-sdk-gen').Operation<void>} release Suspends the sandbox if this turn acquired
 *   it and stores the ref; safe to repeat. Called however the turn ends.
 */

/**
 * The turn's sandbox handle, for the session object's `turn` handler (its state holds the ref).
 *
 * Acquisition runs inline in the first tool that needs the sandbox, and tools running alongside wait for it instead of
 * starting their own. It is deliberately not a task spawned by that tool: sdk-gen cascades an interrupt down a task's spawn
 * tree, so a spawned acquisition would die with its tool and every other sandbox tool would inherit the rejection. An
 * interrupted owner gives up and the next waiter acquires again; a failure is not cached either. Replay is deterministic:
 * which fiber owns an attempt follows from fiber scheduling, which the journal drives.
 * @param {SandboxProvider} provider
 * @param {{agent: string, key: string}} who The agent's name and the session key, for `provision`.
 * @returns {TurnSandbox}
 */
export function openTurnSandbox(provider, who) {
	/** @type {SandboxRef | undefined} */
	let ref
	/** @type {import('@restatedev/restate-sdk-gen').Channel<void> | undefined} */
	let attempt
	let released = false

	// One acquisition in the calling tool; wakes every waiter when it ends, however it ends.
	function* ownAttempt() {
		const done = channel()
		attempt = done
		try {
			ref = yield* acquire(provider, who)
		} finally {
			attempt = undefined
			yield* done.send()
		}
	}

	return {
		client: () =>
			gen(function* () {
				// A loop: a waiter whose attempt ended without a ref becomes the next owner.
				for (;;) {
					// A tool still running after the turn released the sandbox must not start compute nobody suspends.
					if (released) throw new TerminalError("The turn's sandbox was already released")
					if (ref) return provider.connect(ref)
					if (attempt) yield* attempt.receive
					else yield* ownAttempt()
				}
			}),
		release: () =>
			gen(function* () {
				if (released) return
				released = true
				// An attempt still in flight (its tool was cancelled with the turn) ends promptly; wait, so what it acquired is
				// suspended.
				while (attempt) yield* attempt.receive
				if (!ref) return
				const acquired = ref
				const suspended = yield* run(
					({ signal }) => provider.suspend(acquired, { signal }),
					{
						name: 'sandbox-suspend',
					},
				)
				state().set(SANDBOX_KEY, suspended)
			}),
	}
}

function acquire(provider, who) {
	return gen(function* () {
		const stored = yield* state().get(SANDBOX_KEY)
		const ref = stored
			? yield* run(({ signal }) => provider.resume(stored, { signal }), {
					name: 'sandbox-resume',
				})
			: yield* run(({ signal }) => provider.provision({ ...who, signal }), {
					name: 'sandbox-provision',
				})
		state().set(SANDBOX_KEY, ref)
		return ref
	})
}

/**
 * Destroys the session's sandbox and its files, and forgets the ref. For the session object's `reset`, which runs after any
 * turn (exclusive), so the sandbox is never in use. Repeating it does nothing.
 * @param {SandboxProvider} provider
 * @returns {import('@restatedev/restate-sdk-gen').Operation<boolean>} Whether there was one.
 */
export function destroySandbox(provider) {
	return gen(function* () {
		const ref = yield* state().get(SANDBOX_KEY)
		if (!ref) return false
		yield* run(({ signal }) => provider.destroy(ref, { signal }), { name: 'sandbox-destroy' })
		state().clear(SANDBOX_KEY)
		return true
	})
}

// ---------------------------------------------------------------- the local-folder provider

/** Where {@link localFolderProvider} keeps workspaces by default. */
export const DEFAULT_SANDBOX_ROOT = path.join(os.tmpdir(), 'empyria-sandboxes')

/** The largest output a local command may print, per stream, before it is cut off. */
const MAX_COMMAND_BUFFER = 1024 * 1024

/**
 * A sandbox provider over a local folder per session: `<root>/<agent>/<key>`, made when first used. Suspending does nothing
 * (there is no compute to release), resuming makes the folder again if it went, destroying removes it.
 *
 * **Not a security boundary.** Commands run as this process's user, see its files, network and CPU. They get a minimal
 * environment (`PATH`, `LANG`, `HOME` set to the workspace, `TERM=dumb`, plus `env`), never the service's (so a model running
 * `env` reads no API key or token into its context and the journal), but they can still read any file the process can. For
 * development and trusted work; a container-per-run provider is the way to isolate.
 * @param {{root?: string, name?: string, env?: Record<string, string>, defaultTimeoutMs?: number}} [options]
 * @returns {SandboxProvider}
 */
export function localFolderProvider({
	root = DEFAULT_SANDBOX_ROOT,
	name = 'local',
	env = {},
	defaultTimeoutMs = 120_000,
} = {}) {
	const base = path.resolve(root)
	const own = (ref) => {
		if (ref?.provider !== name)
			throw new TerminalError(`Expected a '${name}' sandbox, got '${ref?.provider}'`)
		return containedPath(base, ref.root)
	}
	return {
		name,
		async provision({ agent, key, signal }) {
			signal?.throwIfAborted()
			const folder = path.join(base, segment(agent), segment(key))
			await mkdir(folder, { recursive: true })
			return { provider: name, root: folder }
		},
		async suspend(ref, { signal }) {
			signal?.throwIfAborted()
			own(ref)
			return ref
		},
		async resume(ref, { signal }) {
			signal?.throwIfAborted()
			await mkdir(own(ref), { recursive: true })
			return ref
		},
		async destroy(ref, { signal }) {
			signal?.throwIfAborted()
			await rm(own(ref), { recursive: true, force: true })
		},
		connect(ref) {
			const workspace = own(ref)
			return {
				async listFiles(relative, { signal }) {
					signal?.throwIfAborted()
					await mkdir(workspace, { recursive: true })
					const entries = await readdir(containedPath(workspace, relative), {
						withFileTypes: true,
					})
					return entries
						.map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
						.sort()
				},
				async readFile(relative, { signal }) {
					signal?.throwIfAborted()
					return readFile(containedPath(workspace, relative), {
						encoding: 'utf8',
						signal,
					})
				},
				async writeFile(relative, content, { signal }) {
					signal?.throwIfAborted()
					const target = containedPath(workspace, relative)
					await mkdir(path.dirname(target), { recursive: true })
					await writeFile(target, content, { encoding: 'utf8', signal })
				},
				async executeCommand(command, { signal }) {
					signal?.throwIfAborted()
					const cwd = containedPath(workspace, command.cwd ?? '.')
					await mkdir(cwd, { recursive: true })
					return new Promise((resolve, reject) => {
						exec(
							command.command,
							{
								cwd,
								env: {
									PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
									LANG: process.env.LANG ?? 'C.UTF-8',
									HOME: workspace,
									TERM: 'dumb',
									...env,
								},
								signal,
								timeout: command.timeoutMs ?? defaultTimeoutMs,
								maxBuffer: MAX_COMMAND_BUFFER,
							},
							(error, stdout, stderr) => {
								if (!error) return resolve({ exitCode: 0, stdout, stderr })
								if (signal?.aborted || error.name === 'AbortError')
									return reject(error)
								resolve({
									exitCode:
										typeof error.code === 'number'
											? error.code
											: error.killed
												? 124
												: 1,
									stdout,
									stderr: stderr || error.message,
								})
							},
						)
					})
				},
			}
		},
	}
}

/** A path segment from a name: nothing that could climb out or hide (`.`, `/`, `%` are encoded). */
function segment(value) {
	const text = String(value ?? '')
	if (text === '') throw new TerminalError('A sandbox needs an agent name and a session key')
	return encodeURIComponent(text).replaceAll('.', '%2E')
}

/**
 * `relative` resolved inside `root`, or a `TerminalError` if it would leave it.
 * @param {string} root An absolute path.
 * @param {string} relative
 * @returns {string}
 */
export function containedPath(root, relative) {
	const target = path.resolve(root, String(relative ?? '.'))
	if (target !== root && !target.startsWith(`${root}${path.sep}`))
		throw new TerminalError(`The path leaves the sandbox: ${relative}`)
	return target
}
