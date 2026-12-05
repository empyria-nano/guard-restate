import { TerminalError } from '@restatedev/restate-sdk'
import { createValidator } from '@empyria/common'
import { addSpanEvent } from './Telemetry.js'

/**
 * withValidation — higher-order function that wraps a Restate workflow handler
 * with AJV schema validation on both the input and the output.
 *
 * Why validate at this layer?
 * Restate deserialises the workflow payload from JSON and passes it directly to
 * the handler. Without explicit validation there is no guarantee the shape
 * matches what the handler expects — especially across service versions. By
 * validating here we get a clear, early error rather than a confusing runtime
 * failure deep inside business logic.
 *
 * The output schema acts as a contract check: if the handler returns something
 * that doesn't match the declared output type, the error is caught before
 * Restate records the result.
 *
 * Validation failures are thrown as `TerminalError`, never as the plain
 * `ValidationError` `@empyria/common` raises: Restate retries any non-terminal
 * error indefinitely, and a payload that failed validation once fails it on
 * every retry. Input failures carry errorCode 400 (the caller's fault), output
 * failures 500 (the handler's fault) — Restate propagates the code to an
 * ingress caller as the HTTP status. Errors thrown by `handler` itself are left
 * untouched, so transient failures there are still retried.
 *
 * The schemas are also the handler's published contract: `defineWorkflow`, `defineService` and `defineObject` hand them
 * to Restate (see {@link handlerContract}), so whoever reads the Admin API gets the same schemas that are enforced here.
 *
 * Usage:
 *   handlers: {
 *     run: withValidation(InputSchema, OutputSchema, async (ctx, input) => { ... })
 *   }
 *
 * @param {object} inputSchema
 * @param {object} outputSchema
 * @param {(ctx: *, input: *) => *} handler
 * @param {{description?: string, tool?: string}} [options] `description`: what the handler does, published with it. `tool`:
 *   publish the handler as an agent tool under this name (handler metadata `restate.dev/agent`), so `serviceTools` of
 *   `@empyria/restate/harness` finds it; its input schema is what the model is shown. 1–64 of `[A-Za-z0-9_-]`. `guard: true`
 *   marks it as a guard service (handler metadata `restate.dev/guard`), the only kind of handler an agent runner's guardrails may
 *   call (`defineAgentRunner`).
 */
export function withValidation(
	inputSchema,
	outputSchema,
	handler,
	{ description, tool, guard } = {},
) {
	if (tool !== undefined && !(typeof tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(tool))) {
		throw new TypeError('withValidation: tool must be 1-64 of [A-Za-z0-9_-]')
	}
	if (guard !== undefined && typeof guard !== 'boolean') {
		throw new TypeError('withValidation: guard must be true or false')
	}
	if (isGenerator(handler)) {
		throw new TypeError(
			'withValidation: a generator handler needs genHandler(...) from @empyria/restate/harness',
		)
	}
	const validateInput = createValidator(inputSchema)
	const validateOutput = createValidator(outputSchema)

	const validated = async (ctx, input) => {
		const validatedInput = asTerminal(validateInput, input, 'input', 400)

		// Execute the actual workflow logic.
		const result = await handler(ctx, validatedInput)

		return asTerminal(validateOutput, result, 'output', 500)
	}
	Object.defineProperty(validated, CONTRACT, {
		value: {
			input: inputSchema,
			output: outputSchema,
			...(description ? { description } : {}),
			...(tool ? { tool } : {}),
			...(guard ? { guard: true } : {}),
		},
	})
	return validated
}

/** A `function*`: Restate would record the iterator it returns as the handler's answer. */
export const isGenerator = (fn) =>
	typeof fn === 'function' && Object.prototype.toString.call(fn) === '[object GeneratorFunction]'

// `Symbol.for`: a consumer can end up with two copies of this package, and the contract must survive that.
const CONTRACT = Symbol.for('@empyria/restate.handler-contract')

/**
 * What a handler made by {@link withValidation} declares: its schemas and description. Undefined for any other function,
 * including one the author wrapped with `restate.handlers.*`, because the SDK wraps a copy of the function.
 * @param {unknown} handler
 * @returns {{input: object, output: object, description?: string, tool?: string} | undefined}
 */
export const handlerContract = (handler) => handler?.[CONTRACT]

/**
 * Runs `validator(value)`, rethrowing any failure as a `TerminalError`.
 * @param {(value: *) => *} validator
 * @param {*} value
 * @param {'input'|'output'} side
 * @param {number} errorCode
 */
function asTerminal(validator, value, side, errorCode) {
	try {
		return validator(value)
	} catch (e) {
		// On the handler's span, when tracing is on: which side failed, never the payload.
		addSpanEvent('validation.failed', {
			'validation.side': side,
			'error.type': String(e.errorName ?? e.name),
		})
		throw new TerminalError(e.message, {
			errorCode,
			metadata: { validation: side, errorName: String(e.errorName ?? e.name) },
		})
	}
}
