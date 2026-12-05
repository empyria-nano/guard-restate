import { trace } from '@opentelemetry/api'
import { aiModel } from '@restatedev/harness/provider'
import { createModel } from '../agent/Model.js'
import { TRACER_NAME } from '../Telemetry.js'

/**
 * The harness's model for our LLM connection: `aiModel` over `createModel` (an OpenAI-compatible endpoint, Bifrost by default),
 * traced with this package's tracer, so its model steps land in the same traces as everything else (the tracer does nothing when
 * tracing is off).
 *
 * `aiModel` journals each call as one step and owns its retries (three attempts by default, honouring `retry-after`); pass
 * `retry` to change them. Prompt caching marks only apply to Anthropic and Bedrock models, so they change nothing here.
 * @param {{LLM_BASE_URL: string, LLM_API_KEY?: string, MODEL_ID: string}} env From `readLlmEnv`.
 * @param {{model?: string, retry?: import('@restatedev/restate-sdk-gen').RetryOptions, providerOptions?: object}} [options]
 *   `model`: another model ID on the same endpoint (e.g. the one a card names) instead of `env.MODEL_ID`.
 * @returns {import('@restatedev/harness').Model}
 */
export function harnessModel(env, { model, retry, providerOptions } = {}) {
	if (!env?.LLM_BASE_URL) throw new TypeError('harnessModel needs an LLM env (see readLlmEnv)')
	const modelId = model ?? env.MODEL_ID
	if (typeof modelId !== 'string' || modelId === '')
		throw new TypeError('harnessModel needs a model ID')
	return aiModel({
		model: createModel({ ...env, MODEL_ID: modelId }),
		tracer: trace.getTracer(TRACER_NAME),
		...(retry ? { retry } : {}),
		...(providerOptions ? { providerOptions } : {}),
	})
}

/**
 * A model's token limits as the harness takes them, from the record OpenCode and the fluamus runner keep per model
 * (`llm-endpoints.json`: `limit: {context, input, output}`). The harness cannot read a model's window: without `contextWindow` it
 * compacts as if the window were 200,000 tokens, too late for a smaller model and too early for a larger one.
 * @param {{context?: number, input?: number, output?: number} | undefined} limit
 * @returns {{contextWindow?: number, maxOutputTokens?: number}} Only what the record states. `input` is implied: the harness
 *   keeps the input under the window less the reply.
 * @throws {TypeError} If a stated limit is not a positive integer, or the reply leaves no room for input.
 */
export function modelLimits(limit) {
	if (limit === undefined || limit === null) return {}
	if (typeof limit !== 'object') throw new TypeError('modelLimits needs {context, output}')
	const { context, output } = limit
	for (const [name, value] of [
		['context', context],
		['output', output],
	]) {
		if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
			throw new TypeError(`modelLimits: ${name} must be a positive integer`)
		}
	}
	if (context !== undefined && output !== undefined && output >= context) {
		throw new TypeError('modelLimits: output must be smaller than context')
	}
	return {
		...(context !== undefined ? { contextWindow: context } : {}),
		...(output !== undefined ? { maxOutputTokens: output } : {}),
	}
}

/**
 * The model limits from env, for a service that runs one model: `MODEL_CONTEXT_WINDOW` and `MODEL_OUTPUT_TOKENS`, both optional.
 * @param {Record<string, string | undefined>} [source]
 * @returns {{context?: number, output?: number}}
 * @throws {TypeError} If a value is set and is not a positive integer.
 */
export function readModelLimits(source = process.env) {
	const read = (key) => {
		const raw = source[key]
		if (raw === undefined || raw === '') return undefined
		const value = Number(raw)
		if (!(Number.isInteger(value) && value > 0))
			throw new TypeError(`${key} must be a positive integer`)
		return value
	}
	const context = read('MODEL_CONTEXT_WINDOW')
	const output = read('MODEL_OUTPUT_TOKENS')
	return {
		...(context !== undefined ? { context } : {}),
		...(output !== undefined ? { output } : {}),
	}
}

/**
 * The model part of a harness agent's options: `{model, contextWindow?, maxOutputTokens?}`, to spread into the agent. The limits
 * come from `limit` (the model's record, e.g. the one a card's model has in `llm-endpoints.json`), else from env
 * ({@link readModelLimits}: `env`, then `process.env`, since `readLlmEnv` keeps only the LLM connection); with neither, the
 * harness's defaults apply.
 * @param {{LLM_BASE_URL: string, LLM_API_KEY?: string, MODEL_ID: string, MODEL_CONTEXT_WINDOW?: string, MODEL_OUTPUT_TOKENS?: string}} env
 * @param {{model?: string, limit?: {context?: number, input?: number, output?: number}, retry?: import('@restatedev/restate-sdk-gen').RetryOptions, providerOptions?: object}} [options]
 * @returns {{model: import('@restatedev/harness').Model, contextWindow?: number, maxOutputTokens?: number}}
 */
export function harnessModelOptions(env, { limit, ...options } = {}) {
	const model = harnessModel(env, options)
	return { model, ...modelLimits(limit ?? readModelLimits({ ...process.env, ...env })) }
}
