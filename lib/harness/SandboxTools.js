import { TerminalError } from '@restatedev/restate-sdk'
import { ToolError } from '@restatedev/harness'
import { gen, run } from '@restatedev/restate-sdk-gen'
import { isCancellation } from './Agent.js'
import { tool } from './Tools.js'

// Tools that act in the session's persistent sandbox (Sandbox.js). The first one a turn calls provisions or resumes the
// sandbox; the turn suspends it when it ends. Each operation is one journaled step, with the step's AbortSignal.

/** Largest text a tool returns (a file, a stream of a command), in UTF-8 bytes: what is longer is cut off, with a note. */
export const MAX_SANDBOX_TEXT_BYTES = 12 * 1024

/** Largest file `write_file` takes, in JSON bytes of its arguments. */
export const MAX_SANDBOX_WRITE_BYTES = 64 * 1024

/** Reads, listings and whole-file writes are safe to repeat, a few times. */
const IDEMPOTENT = { maxAttempts: 3, initialInterval: 500, maxInterval: 2000 }

const PathInput = (what) => ({
	type: 'object',
	properties: { path: { type: 'string', minLength: 1, maxLength: 1024, description: what } },
	required: ['path'],
	additionalProperties: false,
})

/**
 * @typedef {{files?: false|'read'|'write', commands?: boolean}} SandboxGrant What a turn may do in its sandbox: `files: 'read'`
 *   lists and reads, `'write'` writes too; `commands` runs shell commands (which can do anything files can).
 */

/**
 * The sandbox tools a grant allows, over the turn's sandbox: `list_files`, `read_file` (`files: 'read'`), `write_file`
 * (`files: 'write'`), `run_command` (`commands: true`). A provider's failure, a path outside the workspace or a sandbox that
 * cannot be acquired reaches the model as the call's error (`sandbox_error`); cancellation propagates.
 * @param {import('./Sandbox.js').TurnSandbox} sandbox The turn's handle (`openTurnSandbox`).
 * @param {SandboxGrant} [grant]
 * @returns {Record<string, import('@restatedev/harness').Tool<any>>}
 */
export function sandboxTools(sandbox, { files = false, commands = false } = {}) {
	if (typeof sandbox?.client !== 'function')
		throw new TypeError('sandboxTools needs the turn sandbox (openTurnSandbox)')
	if (![false, 'read', 'write'].includes(files))
		throw new TypeError("sandboxTools: files is false, 'read' or 'write'")
	const tools = {}
	if (files) {
		tools.list_files = tool({
			description:
				"List the entries at one path of your persistent workspace (directories end with '/'). Use '.' for the top.",
			input: PathInput('The directory to list.'),
			describe: ({ path }) => ({ name: 'List files', details: { path } }),
			execute: ({ path }) =>
				inSandbox(sandbox, 'list_files', IDEMPOTENT, (client, signal) =>
					client.listFiles(path, { signal }),
				),
		})
		tools.read_file = tool({
			description: 'Read one UTF-8 text file of your persistent workspace.',
			input: PathInput('The file to read.'),
			describe: ({ path }) => ({ name: 'Read file', details: { path } }),
			execute: ({ path }) =>
				inSandbox(sandbox, 'read_file', IDEMPOTENT, async (client, signal) =>
					clipped(await client.readFile(path, { signal }), 'file'),
				),
		})
	}
	if (files === 'write') {
		tools.write_file = tool({
			description:
				'Write one complete UTF-8 text file in your persistent workspace, replacing what it held. Folders are made as needed.',
			input: {
				type: 'object',
				properties: {
					path: {
						type: 'string',
						minLength: 1,
						maxLength: 1024,
						description: 'The file.',
					},
					content: { type: 'string', description: 'The whole new content.' },
				},
				required: ['path', 'content'],
				additionalProperties: false,
			},
			maxInputBytes: MAX_SANDBOX_WRITE_BYTES,
			describe: ({ path }) => ({ name: 'Write file', details: { path } }),
			// Writing the whole content again ends in the same file.
			execute: ({ path, content }) =>
				inSandbox(sandbox, 'write_file', IDEMPOTENT, async (client, signal) => {
					await client.writeFile(path, content, { signal })
					return `Wrote ${Buffer.byteLength(content)} bytes to ${path}`
				}),
		})
	}
	if (commands) {
		tools.run_command = tool({
			description:
				'Run one shell command in your persistent workspace and wait for it to exit. To leave work running, start it in the background from the command itself.',
			input: {
				type: 'object',
				properties: {
					command: { type: 'string', minLength: 1, maxLength: 8000 },
					cwd: {
						type: 'string',
						minLength: 1,
						maxLength: 1024,
						description: 'Working directory in the workspace; the top if left out.',
					},
					timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
				},
				required: ['command'],
				additionalProperties: false,
			},
			describe: ({ command }) => ({ name: 'Run command', details: { command } }),
			// A command is not idempotent, and a transport error can come after it ran: report the failure instead of running it
			// again; the model can look at the workspace.
			execute: ({ command, cwd, timeoutSeconds }) =>
				inSandbox(sandbox, 'run_command', { maxAttempts: 1 }, async (client, signal) => {
					const result = await client.executeCommand(
						{
							command,
							...(cwd ? { cwd } : {}),
							...(timeoutSeconds ? { timeoutMs: timeoutSeconds * 1000 } : {}),
						},
						{ signal },
					)
					return {
						exitCode: result.exitCode,
						stdout: clipped(result.stdout ?? '', 'stdout'),
						stderr: clipped(result.stderr ?? '', 'stderr'),
					}
				}),
		})
	}
	return tools
}

/** `text` cut to {@link MAX_SANDBOX_TEXT_BYTES}, with a note saying how much is missing, before it is journaled. */
export function clipped(text, what) {
	const bytes = Buffer.from(String(text), 'utf8')
	if (bytes.length <= MAX_SANDBOX_TEXT_BYTES) return String(text)
	return `${bytes.subarray(0, MAX_SANDBOX_TEXT_BYTES).toString('utf8')}\n[${what} cut off: ${bytes.length - MAX_SANDBOX_TEXT_BYTES} more bytes]`
}

/** The sandbox client (acquired on first use), then one journaled step with its signal; failures as the call's error. */
function inSandbox(sandbox, name, retry, operation) {
	return gen(function* () {
		try {
			const client = yield* sandbox.client()
			return yield* run(({ signal }) => operation(client, signal), {
				name: `sandbox ${name}`,
				retry,
			})
		} catch (error) {
			if (isCancellation(error) || !(error instanceof TerminalError)) throw error
			throw new ToolError(error.message, 'sandbox_error')
		}
	})
}
