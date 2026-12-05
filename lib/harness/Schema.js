import { z } from 'zod'
import { createChecker } from '@empyria/common'

/** Longest validation message handed to a model or put in an error; the full list stays in the validator. */
const MAX_MESSAGE = 1500

/**
 * Our JSON Schema as the zod schema `@restatedev/harness` asks for, wherever it asks: a tool's `input`, an agent's `output`.
 *
 * The harness touches a zod schema in two ways only: `z.toJSONSchema(schema)` for what the model is shown, and
 * `schema.safeParse(value)` for checking what the model sent. This answers both with ours: the JSON Schema is carried as the
 * schema's metadata, which `toJSONSchema` returns as it is (zod keeps one metadata registry per process, shared by every copy of
 * zod, so the harness's own copy reads it too), and the check is `@empyria/common`'s validator (ata), run as a refinement,
 * which `toJSONSchema` ignores. So the schema the model sees and the schema enforced are the same object, and nobody writes zod.
 *
 * A refinement, not a transform: the harness converts an agent's `output` without `io: 'input'`, and zod refuses to convert a
 * transform there. The validator's defaults (`useDefaults`, on by default) still apply, because ata applies them to the value in
 * place, and that value is what `safeParse` returns.
 *
 * `.meta()` comes last on purpose: every refinement returns a copy, and a copy does not carry the metadata. So nothing may be
 * chained onto the result; pass `maxBytes` instead of adding a size check afterwards.
 * @param {object} jsonSchema A JSON Schema, e.g. from `defineSchema`.
 * @param {import('ata-validator').ValidatorOptions} [options] Validator options (see `createChecker`).
 * @param {{maxBytes?: number}} [limits] `maxBytes`: a value whose JSON is larger is refused before it is validated.
 * @returns {import('zod').ZodType}
 * @throws {TypeError} If `jsonSchema` is not an object.
 */
export function schema(jsonSchema, options, { maxBytes } = {}) {
	if (!jsonSchema || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema)) {
		throw new TypeError('schema() needs a JSON Schema object')
	}
	const check = createChecker(jsonSchema, options)
	return z
		.unknown()
		.superRefine((value, ctx) => {
			const bytes =
				maxBytes === undefined ? 0 : Buffer.byteLength(JSON.stringify(value) ?? '')
			if (bytes > maxBytes) {
				ctx.addIssue({
					code: 'custom',
					message: `the value is ${bytes} bytes, over the limit of ${maxBytes}. Send less.`,
				})
				return
			}
			const result = check(value)
			if (!result.valid)
				ctx.addIssue({ code: 'custom', message: describeErrors(result.errors) })
		})
		.meta(jsonSchema)
}

/** {@link schema} under the name of what it is for: `agent({output: agentOutput(MySchema)})`. */
export const agentOutput = (jsonSchema, options) => schema(jsonSchema, options)

/**
 * A checking function that throws nothing: `{valid, data, message}`, `message` being short, readable text for a model.
 * @param {object} jsonSchema
 * @param {import('ata-validator').ValidatorOptions} [options]
 * @returns {(value: unknown) => {valid: boolean, data?: unknown, message?: string}}
 */
export function jsonChecker(jsonSchema, options) {
	const check = createChecker(jsonSchema, options)
	return (value) => {
		const result = check(value)
		return result.valid
			? { valid: true, data: result.data }
			: { valid: false, message: describeErrors(result.errors) }
	}
}

/**
 * ata's error objects as one short line per error: `/path: message`.
 * @param {Array<{instancePath?: string, message?: string}>} errors
 * @returns {string}
 */
export function describeErrors(errors = []) {
	const lines = errors.map((error) => {
		const at = error?.instancePath ? `${error.instancePath}: ` : ''
		return `${at}${error?.detail ?? error?.message ?? 'is not valid'}`
	})
	const text = lines.join('; ') || 'does not match the schema'
	return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text
}
