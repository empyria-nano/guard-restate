import { execute, gen, handlerRequest } from '@restatedev/restate-sdk-gen'
import { isGenerator } from '../Validation.js'

/**
 * The key of the virtual object (or workflow) whose handler is running, or `undefined` in a service: sdk-gen's
 * `handlerRequest().key` throws there ("this handler type doesn't support key()"), and inside a harness hook that error would
 * reach the model as a note instead of failing. Use it inside an operation.
 * @returns {string | undefined}
 */
export function requestKey() {
	const request = handlerRequest()
	try {
		return typeof request.key === 'string' ? request.key : undefined
	} catch {
		return undefined
	}
}

/**
 * Makes a generator handler of `@restatedev/restate-sdk-gen` (`function* (input) { ... yield* run(...) ... }`) into the async
 * `(ctx, input)` handler that `withValidation`, `defineService`, `defineObject` and `defineWorkflow` take, so a service can use
 * harness operations (an agent's `run`, `state()`, `select`, `awakeable`) with our validation, contracts and tracing unchanged:
 *
 * ```js
 * handlers: { summarize: withValidation(In, Out, genHandler(function* (input) { ... })) }
 * ```
 *
 * The generator gets the validated input; the rest comes from the sdk-gen primitives (`handlerRequest()` for the key and the
 * invocation id, `state()`, `run`, …). It runs through `execute(ctx, gen(...))`, the same bridge `defineHarnessAgent` uses. Do
 * not touch `ctx` inside it: sdk-gen schedules the journal, and a `ctx` call beside it would race it.
 * @param {(input: any) => Generator} handler
 * @returns {(ctx: import('@restatedev/restate-sdk').Context, input: any) => Promise<any>}
 * @throws {TypeError} If `handler` is not a generator function.
 */
export function genHandler(handler) {
	if (!isGenerator(handler)) {
		throw new TypeError('genHandler needs a generator function (function* (input) { ... })')
	}
	return (ctx, input) =>
		execute(
			ctx,
			gen(function* () {
				return yield* handler(input)
			}),
		)
}
