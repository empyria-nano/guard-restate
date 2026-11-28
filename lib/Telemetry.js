import { context, metrics, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { defaultResource, detectResources, envDetector } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { openTelemetryHook } from '@restatedev/restate-sdk-opentelemetry'

/**
 * Transparent OpenTelemetry tracing for every service built with this package.
 *
 * Nothing changes for a service author. `defineService`/`defineWorkflow`/`defineObject` add {@link TRACING_HOOK} (Restate's
 * own `openTelemetryHook`): a span per handler attempt, a child span per `ctx.run` that executes, both under the trace
 * Restate passes in its attempt headers. `serveEndpoint`/`setupRestate` call {@link startTelemetry}, which exports those
 * spans over OTLP/HTTP when the standard OpenTelemetry environment asks for it, and does nothing otherwise:
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT          e.g. http://collector:4318 (traces go to <endpoint>/v1/traces)
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT   the full traces URL instead; wins over the one above
 *   OTEL_EXPORTER_OTLP_METRICS_ENDPOINT  the full metrics URL (default <endpoint>/v1/metrics)
 *   OTEL_METRIC_EXPORT_INTERVAL          how often metrics are sent, in ms (default 15000)
 *   OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES   who is reporting (whoever deploys the service sets them)
 *   OTEL_SDK_DISABLED=true               off, whatever else is set
 *
 * Optional, and off unless asked for. Without an endpoint (or with OTEL_SDK_DISABLED=true) the definitions get no hook,
 * no provider or context manager is registered, and nothing is traced: a service behaves exactly as before. A service
 * can also stay out while the rest is traced: `defineService({ name, handlers, tracing: false })`. When on, the hook
 * only observes: it rethrows every error unchanged.
 *
 * Metrics go the same way, to the same collector: with an endpoint, a meter provider is registered and what this package
 * measures (the endpoint's readiness, see `observeHealth` in Health.js) is sent every OTEL_METRIC_EXPORT_INTERVAL.
 */

/** The instrumentation scope of the spans this package creates. */
export const TRACER_NAME = '@empyria/restate'

/**
 * The tracing hook every definition gets. One instance, so {@link withTracing} can tell it is already there. The tracer
 * is looked up per attempt, so a provider registered after the services were defined (at import time) is used.
 */
export const TRACING_HOOK = openTelemetryHook({ tracer: () => trace.getTracer(TRACER_NAME) })

/**
 * The definition with {@link TRACING_HOOK} first among its service-level hooks, keeping the hooks it has, when tracing is
 * on (the environment has an endpoint, see {@link tracesEndpoint}) and the definition does not say `tracing: false`.
 * Otherwise the definition as it was, without its `tracing` flag. A new object: the definition passed in is not changed.
 * Adding the hook twice has no effect.
 * @template {{options?: {hooks?: Array<unknown>}, tracing?: boolean}} D
 * @param {D} def
 * @param {Record<string, string | undefined>} [env] read when the definition is made, as a service defines its handlers
 * @returns {D}
 */
export function withTracing(def, env = process.env) {
	const { tracing, ...rest } = def
	const plain = tracing === undefined ? def : rest
	if (tracing === false || !tracesEndpoint(env)) return plain
	const hooks = plain.options?.hooks ?? []
	if (hooks.includes(TRACING_HOOK)) return plain
	return { ...plain, options: { ...plain.options, hooks: [TRACING_HOOK, ...hooks] } }
}

/**
 * The OTLP traces URL the environment asks for, or undefined when tracing is off.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | undefined}
 */
export function tracesEndpoint(env = process.env) {
	if (String(env.OTEL_SDK_DISABLED ?? '').toLowerCase() === 'true') return undefined
	if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
	if (env.OTEL_EXPORTER_OTLP_ENDPOINT)
		return `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '')}/v1/traces`
	return undefined
}

/**
 * The OTLP metrics URL the environment asks for, or undefined when telemetry is off.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | undefined}
 */
export function metricsEndpoint(env = process.env) {
	if (String(env.OTEL_SDK_DISABLED ?? '').toLowerCase() === 'true') return undefined
	if (env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT) return env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
	if (env.OTEL_EXPORTER_OTLP_ENDPOINT)
		return `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '')}/v1/metrics`
	return undefined
}

const exportInterval = (env) => {
	const ms = Number(env.OTEL_METRIC_EXPORT_INTERVAL)
	return Number.isFinite(ms) && ms > 0 ? ms : 15_000
}

let started

/**
 * Starts exporting traces and metrics when the environment asks for it (see the module comment). Idempotent: the first
 * call decides, later calls return the same result. `processor` replaces the OTLP span exporter and `metricReader` the
 * OTLP metric one (tests pass in-memory ones); with only one of them given, only that one is started.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   processor?: import('@opentelemetry/sdk-trace').SpanProcessor,
 *   metricReader?: import('@opentelemetry/sdk-metrics').MetricReader,
 * }} [options]
 * @returns {{enabled: boolean, endpoint?: string, metrics: boolean, flush: () => Promise<void>, shutdown: () => Promise<void>}}
 */
export function startTelemetry({ env = process.env, processor, metricReader } = {}) {
	if (started) return started
	const testing = Boolean(processor || metricReader)
	const endpoint = processor ? 'in-process' : testing ? undefined : tracesEndpoint(env)
	const metricsUrl = metricReader ? 'in-process' : testing ? undefined : metricsEndpoint(env)
	if (!endpoint && !metricsUrl) {
		started = {
			enabled: false,
			metrics: false,
			flush: async () => {},
			shutdown: async () => {},
		}
		return started
	}
	// OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES (read from process.env by OpenTelemetry), over the SDK's defaults.
	const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }))
	const meterProvider = metricsUrl
		? new MeterProvider({
				resource,
				readers: [
					metricReader ??
						new PeriodicExportingMetricReader({
							exporter: new OTLPMetricExporter({ url: metricsUrl }),
							exportIntervalMillis: exportInterval(env),
						}),
				],
			})
		: undefined
	if (meterProvider) metrics.setGlobalMeterProvider(meterProvider)
	if (!endpoint) {
		started = {
			enabled: true,
			metrics: true,
			flush: () => meterProvider.forceFlush(),
			shutdown: () => meterProvider.shutdown(),
		}
		return started
	}
	const provider = new TracerProvider({
		resource,
		spanProcessors: [
			processor ??
				new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: endpoint }) }),
		],
	})
	// The hook makes its spans active with `context.with`; without a context manager nothing would be active inside a
	// handler, and `trace.getActiveSpan()` (used for the agent's and validation's attributes) would find nothing.
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
	trace.setGlobalTracerProvider(provider)
	started = {
		enabled: true,
		endpoint,
		metrics: Boolean(meterProvider),
		flush: async () => {
			await Promise.all([provider.forceFlush(), meterProvider?.forceFlush()])
		},
		shutdown: async () => {
			await Promise.all([provider.shutdown(), meterProvider?.shutdown()])
		},
	}
	return started
}

/**
 * Sends the spans and metrics still buffered, waiting at most `timeoutMs`; for a process about to exit. Never throws.
 * @param {number} [timeoutMs]
 */
export async function flushTelemetry(timeoutMs = 1000) {
	if (!started?.enabled) return
	await Promise.race([
		started.flush().catch(() => {}),
		new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
	])
}

/** The span a crash leaves behind. */
export const CRASH_SPAN = 'process crashed'

/**
 * Reports a crash before the process goes. An error nobody caught (`uncaughtException`) or a promise rejection nobody
 * handled (`unhandledRejection`) ends the process; without this, the spans and metrics still waiting to be sent go with
 * it, and the error itself reaches only the process's stderr. With it, the error becomes a span of its own
 * ({@link CRASH_SPAN}, in the error state, with the exception's type, message and stack), everything buffered is sent
 * (waiting at most `timeoutMs`), the error is written to stderr as before, and the process exits with 1, as it would have.
 *
 * `serveEndpoint`/`setupRestate` install it with telemetry. Installed once per process, whatever the number of calls; it
 * changes nothing when telemetry is off, except that the exit is now this handler's.
 * @param {{
 *   on?: {on: (event: string, listener: (error: unknown) => void) => unknown},
 *   exit?: (code: number) => void,
 *   log?: (...args: unknown[]) => void,
 *   timeoutMs?: number,
 * }} [options] `on` is the process, `exit` its exit and `log` stderr (tests pass their own)
 * @returns {boolean} whether it was installed now (false when it already was)
 */
export function reportCrashes({
	on = process,
	exit = (code) => process.exit(code),
	log = console.error,
	timeoutMs = 2000,
} = {}) {
	if (crashesReported.has(on)) return false
	crashesReported.add(on)
	let crashing = false
	const crash = (kind) => async (error) => {
		// A second crash while the first is being reported: the first one exits.
		if (crashing) return
		crashing = true
		try {
			const span = trace.getTracer(TRACER_NAME).startSpan(CRASH_SPAN, {
				attributes: { 'process.crash': kind },
			})
			const exception = error instanceof Error ? error : new Error(String(error))
			span.recordException(exception)
			span.setAttributes({
				'exception.type': exception.name,
				'exception.message': exception.message,
				...(exception.stack ? { 'exception.stacktrace': exception.stack } : {}),
			})
			span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message })
			span.end()
		} catch {
			// telemetry only
		}
		try {
			log(`${kind}:`, error)
		} catch {
			// nothing more to say
		}
		await flushTelemetry(timeoutMs)
		exit(1)
	}
	on.on('uncaughtException', crash('uncaughtException'))
	on.on('unhandledRejection', crash('unhandledRejection'))
	return true
}

const crashesReported = new WeakSet()

/**
 * Forgets what {@link startTelemetry} did and unregisters the global providers and context manager. For tests only.
 */
export async function resetTelemetry() {
	await started?.shutdown()
	started = undefined
	trace.disable()
	metrics.disable()
	context.disable()
}

/**
 * Adds attributes to the span that is active (the handler attempt, or the `ctx.run` that executes). Nothing happens when
 * no span is recording, so callers need not check whether tracing is on. Never throws: telemetry must not change the
 * outcome of an invocation.
 * @param {import('@opentelemetry/api').Attributes} attributes
 */
export function setSpanAttributes(attributes) {
	try {
		const span = trace.getActiveSpan()
		if (span?.isRecording()) span.setAttributes(attributes)
	} catch {
		// telemetry only
	}
}

/**
 * Adds an event to the active span; see {@link setSpanAttributes}.
 * @param {string} name
 * @param {import('@opentelemetry/api').Attributes} [attributes]
 */
export function addSpanEvent(name, attributes) {
	try {
		const span = trace.getActiveSpan()
		if (span?.isRecording()) span.addEvent(name, attributes)
	} catch {
		// telemetry only
	}
}
