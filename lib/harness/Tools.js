import {
	asyncTool as harnessAsyncTool,
	handlerTool as harnessHandlerTool,
	tool as harnessTool,
	ToolError,
} from '@restatedev/harness'
import { gen } from '@restatedev/restate-sdk-gen'
import { jsonChecker, schema } from './Schema.js'

/**
 * Default size caps for a tool call, in bytes of its JSON form, as in `@empyria/restate/agent`: arguments and results are
 * journaled and replayed, so only small values belong there. Override per tool with `maxInputBytes` / `maxOutputBytes`; a tool
 * that handles bigger data keeps it outside the journal and passes a reference.
 */
export const DEFAULT_TOOL_MAX_INPUT_BYTES = 16 * 1024
export const DEFAULT_TOOL_MAX_OUTPUT_BYTES = 32 * 1024

/** Size of a value's JSON form, in bytes. */
export const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value) ?? '')

/**
 * @typedef {Object} SchemaToolSpec What every tool of this module takes instead of the harness's zod `input`.
 * @property {string} description What the tool does; the model reads it.
 * @property {object} input JSON Schema of the arguments (`defineSchema` or plain). Shown to the model and enforced: arguments
 *   that do not fit never reach `execute`, the model gets `invalid_input` and the reason.
 * @property {object} [output] JSON Schema of the result. Checked before the result is recorded: a result that does not fit is
 *   never journaled, the model gets `invalid_output` and the reason. The harness itself has no output schema.
 * @property {number} [maxInputBytes] Largest accepted arguments (JSON bytes), default {@link DEFAULT_TOOL_MAX_INPUT_BYTES}.
 * @property {number} [maxOutputBytes] Largest result (JSON bytes), default {@link DEFAULT_TOOL_MAX_OUTPUT_BYTES}.
 * @property {import('ata-validator').ValidatorOptions} [validation] Options for both validators.
 *
 * Everything else (`background`, `deferred`, `needsApproval`, `before`, `after`, `describe`, `retry`, …) goes to the harness
 * as it is.
 */

/**
 * The harness's `asyncTool` with our schemas: `execute(args, ctx)` is ordinary async I/O, run as one journaled step (three
 * attempts by default), and its result is checked against `output` and the size cap inside that step, so a wrong or oversized
 * result is never recorded. For writes, use `${ctx.invocationId}:${ctx.name}:${ctx.callId}` as the idempotency key.
 * @param {SchemaToolSpec & {execute: (input: any, context: import('@restatedev/harness').AsyncToolContext<any>) => Promise<any>, retry?: object}} spec
 * @returns {import('@restatedev/harness').Tool<any>}
 */
export function asyncTool(spec) {
	const { execute, ...rest } = spec
	const { definition, checkOutput } = prepare(rest, 'asyncTool')
	if (typeof execute !== 'function') throw new TypeError('asyncTool needs an execute function')
	return harnessAsyncTool({
		...definition,
		async execute(input, context) {
			return checkOutput((await execute(input, context)) ?? null)
		},
	})
}

/**
 * The harness's `tool` with our schemas: `execute` is a generator that composes Restate operations (`run`, `sleep`, calls,
 * `ctx.callTool`, …), each journaled by itself. Its result is checked after it returns (it is not one step, so a wrong result
 * is reported to the model, not kept out of the journal).
 * @param {SchemaToolSpec & {execute: (input: any, context: import('@restatedev/harness').ToolContext<any>) => Generator}} spec
 * @returns {import('@restatedev/harness').Tool<any>}
 */
export function tool(spec) {
	const { execute, ...rest } = spec
	const { definition, checkOutput } = prepare(rest, 'tool')
	if (typeof execute !== 'function') throw new TypeError('tool needs an execute generator')
	return harnessTool({
		...definition,
		*execute(input, context) {
			return checkOutput((yield* execute(input, context)) ?? null)
		},
	})
}

/**
 * The harness's `handlerTool` with our schemas: `call(args, ctx)` returns a typed client call (`client(Service).handler(x)` from
 * `@restatedev/restate-sdk-gen`), awaited as a durable child call that an interrupt cancels. The callee's answer is checked
 * against `output`.
 * @param {SchemaToolSpec & {call: (input: any, context: import('@restatedev/harness').ToolContext<any>) => any}} spec
 * @returns {import('@restatedev/harness').Tool<any>}
 */
export function handlerTool(spec) {
	const { call, ...rest } = spec
	const { definition, checkOutput } = prepare(rest, 'handlerTool')
	if (typeof call !== 'function') throw new TypeError('handlerTool needs a call function')
	const inner = harnessHandlerTool({ ...definition, call })
	return {
		...inner,
		execute: (input, context) =>
			gen(function* () {
				return checkOutput((yield* inner.execute(input, context)) ?? null)
			}),
	}
}

/**
 * Turns our spec into the harness's definition: the zod `input` from our schema, an input size cap in front of the check, and
 * the output check every tool here ends with.
 */
function prepare(spec, kind) {
	const {
		description,
		input,
		output,
		maxInputBytes = DEFAULT_TOOL_MAX_INPUT_BYTES,
		maxOutputBytes = DEFAULT_TOOL_MAX_OUTPUT_BYTES,
		validation,
		...harnessOptions
	} = spec
	if (typeof description !== 'string' || description === '') {
		throw new TypeError(`${kind} needs a description`)
	}
	if (!input || typeof input !== 'object')
		throw new TypeError(`${kind} needs an input JSON Schema`)
	for (const [name, cap] of [
		['maxInputBytes', maxInputBytes],
		['maxOutputBytes', maxOutputBytes],
	]) {
		if (!(Number.isInteger(cap) && cap > 0))
			throw new TypeError(`${kind}: ${name} must be a positive integer`)
	}

	// The size check runs first inside the schema, so an oversized argument is refused without validating it.
	const inputSchema = schema(input, validation, { maxBytes: maxInputBytes })
	const checkResult = output ? jsonChecker(output, validation) : undefined

	const checkOutput = (value) => {
		const bytes = jsonBytes(value)
		if (bytes > maxOutputBytes) {
			throw new ToolError(
				`The result is ${bytes} bytes, over the limit of ${maxOutputBytes}. Ask for less, or a part of it.`,
				'output_too_large',
			)
		}
		if (!checkResult) return value
		const verdict = checkResult(value)
		if (!verdict.valid) {
			throw new ToolError(
				`The tool returned a result that does not fit its output schema: ${verdict.message}`,
				'invalid_output',
			)
		}
		return verdict.data
	}

	return { definition: { description, input: inputSchema, ...harnessOptions }, checkOutput }
}
