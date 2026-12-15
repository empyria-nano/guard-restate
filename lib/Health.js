import { createServer } from 'node:http'
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api'
import { TRACER_NAME } from './Telemetry.js'

/**
 * The health of an endpoint, as `serveEndpoint` and `setupRestate` serve it on a port of its own, over HTTP/1.1 (the
 * Restate endpoint itself speaks HTTP/2 only, which Nomad's and most load balancers' checks cannot).
 *
 * - `GET /health/liveness`: the process works. 200 whenever it answers; a process that cannot answer is the failure, and
 *   whoever checks restarts it. Nothing a service declares changes it, so an outage of something every service depends
 *   on never restarts them all in a loop.
 * - `GET /health/readiness` (and `GET /health`): the process can take work now. 503 while it starts, after SIGTERM, while
 *   the library holds it back (`setupRestate`: not registered yet), and when the service's own `healthCheck` says `fail`,
 *   is late or timed out; 200 otherwise. A load balancer takes a copy that is not ready out of rotation, without restarting it.
 * - `GET /health/admission`: the process should take **new** calls now: it is ready (as above) **and** its machine is under
 *   the admission levels of CPU and memory (`Admission.js`); 503 otherwise. Meant for the load balancer only: a supervisor
 *   that judges a deployment (Nomad) keeps asking readiness, so a busy machine never rolls a deployment back. Without
 *   admission levels it answers as readiness does.
 *
 * The body is a small JSON for people; the status code is the answer:
 *
 *   { "status": "ok" | "unavailable", "reason"?: "...", "check"?: { "status": "pass" | "warn" | "fail", "checks"?: {...},
 *     "output"?: "..." } }
 *
 * The service's `healthCheck({ signal })` is the business view of "can I do my job": it is called in the background every
 * `intervalMs`, never per request, so probes cost nothing and a slow check never makes a probe time out. It returns
 * `{ status: 'pass' | 'warn' | 'fail', checks?, output? }`; a throw, a wrong answer or no answer within `timeoutMs` is
 * `fail`, and `signal` is aborted then so the work it started can stop. A result older than three intervals is `fail`.
 *
 * Every change of readiness (and of the check's status) is logged and, when tracing is on, is a span `health.change`,
 * with status ERROR when the endpoint is not ready. When metrics are on, the readiness is also the gauge `health.ready`
 * (1 ready, 0 not), sent with the endpoint's other metrics to the same collector: what an alert watches.
 */

/** The paths the health server answers. */
export const HEALTH_PATHS = Object.freeze({
	health: '/health',
	liveness: '/health/liveness',
	readiness: '/health/readiness',
	admission: '/health/admission',
})

const CHECK_STATUSES = new Set(['pass', 'warn', 'fail'])
const OUTPUT_LIMIT = 200

/** A text short enough for a log line and a probe's body. */
const short = (text) => {
	const value = String(text ?? '')
	return value.length > OUTPUT_LIMIT ? `${value.slice(0, OUTPUT_LIMIT)}…` : value
}

const isPlainObject = (value) =>
	value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * What a `healthCheck` answered, reduced to what is served: a known `status`, and `checks` and `output` when given.
 * Anything else is `fail`.
 * @param {unknown} value
 * @returns {{status: 'pass' | 'warn' | 'fail', checks?: Record<string, unknown>, output?: string}}
 */
export function normalizeCheckResult(value) {
	if (!isPlainObject(value) || !CHECK_STATUSES.has(value.status)) {
		return { status: 'fail', output: 'healthCheck returned no status (pass, warn or fail)' }
	}
	return {
		status: value.status,
		...(isPlainObject(value.checks) ? { checks: value.checks } : {}),
		...(value.output !== undefined ? { output: short(value.output) } : {}),
	}
}

const checkPort = (value, name) => {
	if (!Number.isInteger(value) || value < 0 || value > 65535) {
		throw new TypeError(`${name} must be a port number (0-65535)`)
	}
	return value
}

/**
 * The port of the health server: `healthPort`, else `HEALTH_PORT`, else the port after the endpoint's (0 stays 0: any
 * free port). `explicit` says whether it was asked for: a port that was only derived may be taken by something else.
 * @param {{port: number, healthPort?: number, env?: Record<string, string | undefined>}} options
 * @returns {{port: number, explicit: boolean}}
 */
export function resolveHealthPort({ port, healthPort, env = process.env }) {
	if (healthPort !== undefined && healthPort !== null) {
		return { port: checkPort(healthPort, 'healthPort'), explicit: true }
	}
	if (env.HEALTH_PORT) {
		return { port: checkPort(Number(env.HEALTH_PORT), 'HEALTH_PORT'), explicit: true }
	}
	return { port: port === 0 ? 0 : port + 1, explicit: false }
}

/**
 * Logs a change of health and, when tracing is on, records it as a span. Never throws.
 * @param {{status: string, reason?: string, check?: string}} previous
 * @param {{status: string, reason?: string, check?: string, output?: string}} current
 */
export function reportHealthChange(previous, current) {
	try {
		const line = `health: ${current.status}${current.reason ? ` (${current.reason})` : ''}${
			current.check ? `, check ${current.check}` : ''
		}${current.output ? `: ${current.output}` : ''}`
		if (current.status === 'ok') console.log(line)
		else console.error(line)

		const attributes = {
			'health.status': current.status,
			'health.previous': previous.status,
			...(current.reason ? { 'health.reason': current.reason } : {}),
			...(current.check ? { 'health.check': current.check } : {}),
			...(previous.check ? { 'health.previous_check': previous.check } : {}),
		}
		const span = trace.getTracer(TRACER_NAME).startSpan('health.change', { attributes })
		span.setStatus(
			current.status === 'ok'
				? { code: SpanStatusCode.OK }
				: { code: SpanStatusCode.ERROR, message: current.reason },
		)
		span.end()
	} catch {
		// telemetry only
	}
}

/** The name of the gauge of {@link observeHealth}. */
export const HEALTH_METRIC = 'health.ready'

/**
 * Reports the endpoint's readiness as the gauge {@link HEALTH_METRIC}: 1 while `/health/readiness` would answer 200, 0
 * otherwise, read from the monitor whenever metrics are collected. Who reports is in the resource (OTEL_SERVICE_NAME,
 * OTEL_RESOURCE_ATTRIBUTES), so the gauge needs no attributes. Does nothing while no meter provider is registered (metrics
 * off), and never throws.
 * @param {ReturnType<typeof createHealthMonitor>} monitor
 * @param {import('@opentelemetry/api').Meter} [meter]
 * @returns {() => void} stops reporting
 */
export function observeHealth(monitor, meter = metrics.getMeter(TRACER_NAME)) {
	try {
		const gauge = meter.createObservableGauge(HEALTH_METRIC, {
			description:
				'1 when the endpoint is ready to take work (its /health/readiness answers 200), 0 when not',
		})
		const callback = (result) => {
			result.observe(monitor.readiness().status === 'ok' ? 1 : 0)
		}
		gauge.addCallback(callback)
		return () => gauge.removeCallback(callback)
	} catch {
		return () => {}
	}
}

/**
 * Keeps an endpoint's health: the service's `healthCheck`, run in the background, and the holds the library puts on
 * readiness (`starting` until {@link start}, `stopping` after {@link stop}, and any its caller adds).
 * @param {{
 *   healthCheck?: (options: {signal: AbortSignal}) => unknown | Promise<unknown>,
 *   intervalMs?: number,
 *   timeoutMs?: number,
 *   onChange?: typeof reportHealthChange,
 *   now?: () => number,
 * }} [options]
 */
export function createHealthMonitor({
	healthCheck,
	intervalMs = 5_000,
	timeoutMs = 2_000,
	onChange = reportHealthChange,
	now = Date.now,
} = {}) {
	if (healthCheck !== undefined && typeof healthCheck !== 'function') {
		throw new TypeError('healthCheck must be a function')
	}
	if (!(intervalMs > 0) || !(timeoutMs > 0)) {
		throw new TypeError('the health check interval and timeout must be positive')
	}
	const staleMs = intervalMs * 3 + timeoutMs
	const holds = new Set(['starting'])
	let last
	let timer
	let running = false
	let stopped = false

	function readiness() {
		const check = last ? { check: last.status } : {}
		const [held] = holds
		if (held) return { status: 'unavailable', reason: held, ...check }
		if (!healthCheck) return { status: 'ok' }
		if (!last) return { status: 'unavailable', reason: 'checking' }
		if (now() - last.at > staleMs) {
			return { status: 'unavailable', reason: 'check is late', ...check }
		}
		if (last.status === 'fail') {
			return {
				status: 'unavailable',
				reason: 'check failed',
				...check,
				...(last.output ? { output: last.output } : {}),
			}
		}
		return { status: 'ok', ...check }
	}

	let reported = readiness()
	function observe() {
		const current = readiness()
		if (
			current.status !== reported.status ||
			current.reason !== reported.reason ||
			current.check !== reported.check
		) {
			const previous = reported
			reported = current
			onChange(previous, current)
		}
	}

	async function runOnce() {
		const controller = new AbortController()
		let timeout
		const late = new Promise((resolve) => {
			timeout = setTimeout(() => {
				controller.abort(new Error(`health check timed out after ${timeoutMs} ms`))
				resolve({ status: 'fail', output: `timed out after ${timeoutMs} ms` })
			}, timeoutMs)
		})
		try {
			const answered = Promise.resolve()
				.then(() => healthCheck({ signal: controller.signal }))
				.then(normalizeCheckResult, (error) => ({
					status: 'fail',
					output: short(error instanceof Error ? error.message : error),
				}))
			const result = await Promise.race([answered, late])
			last = { ...result, at: now() }
		} finally {
			clearTimeout(timeout)
		}
		observe()
	}

	function schedule(delay) {
		if (stopped) return
		timer = setTimeout(async () => {
			running = true
			try {
				await runOnce()
			} finally {
				running = false
				schedule(intervalMs)
			}
		}, delay)
		timer.unref?.()
	}

	return {
		/** Starts the checks (the first one at once) and lifts the `starting` hold. */
		start() {
			if (stopped) return
			if (healthCheck && !timer && !running) schedule(0)
			holds.delete('starting')
			observe()
		},
		/** Stops the checks and holds readiness at `stopping` for good. */
		stop() {
			stopped = true
			clearTimeout(timer)
			holds.add('stopping')
			observe()
		},
		/** Holds readiness back for a reason of the caller's (e.g. `not registered`). */
		hold(reason) {
			holds.add(reason)
			observe()
		},
		/** Lifts a hold of {@link hold}. */
		release(reason) {
			holds.delete(reason)
			observe()
		},
		/** Runs the service's check now, once (tests; the loop runs it by itself). */
		check: () => (healthCheck ? runOnce() : Promise.resolve()),
		readiness,
		/** The result of the last check, with `at`; undefined before the first or without a `healthCheck`. */
		lastCheck: () => last,
	}
}

/**
 * The request handler of the health server: answers {@link HEALTH_PATHS} for GET and HEAD, 404 to anything else.
 * @param {ReturnType<typeof createHealthMonitor>} monitor
 * @param {() => Record<string, unknown>} [extra] more of the readiness body (`setupRestate`: the deployment)
 * @param {ReturnType<typeof import('./Admission.js').createAdmissionMonitor> | null} [admission] the machine's load; without
 *   it `/health/admission` answers as readiness does
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createHealthHandler(monitor, extra = () => ({}), admission = null) {
	return (req, res) => {
		const path = (req.url ?? '').split('?')[0]
		const known = Object.values(HEALTH_PATHS).includes(path)
		if (!known || (req.method !== 'GET' && req.method !== 'HEAD')) {
			res.writeHead(404)
			res.end()
			return
		}
		let code = 200
		let body = { status: 'ok' }
		if (path === HEALTH_PATHS.admission) {
			// Ready first: a copy that starts, stops or failed its own check takes nothing, whatever the load.
			const ready = monitor.readiness()
			const state = admission?.state()
			if (ready.status !== 'ok') {
				code = 503
				body = {
					status: 'unavailable',
					...(ready.reason ? { reason: ready.reason } : {}),
					...(state ? { load: state.load, levels: state.levels } : {}),
				}
			} else if (state) {
				code = state.status === 'open' ? 200 : 503
				body = state
			} else body = { status: 'open' }
		} else if (path !== HEALTH_PATHS.liveness) {
			const { status, reason, check, output } = monitor.readiness()
			const last = monitor.lastCheck()
			code = status === 'ok' ? 200 : 503
			body = {
				status,
				...(reason ? { reason } : {}),
				...(check
					? {
							check: {
								status: check,
								...(last?.checks ? { checks: last.checks } : {}),
								...((output ?? last?.output)
									? { output: output ?? last.output }
									: {}),
							},
						}
					: {}),
				...extra(),
			}
		}
		res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
		res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
	}
}

/**
 * Starts the health server. A port that was asked for (`explicit`) must be free: the start fails otherwise. A derived one
 * that is taken only costs the health server (logged): the Restate endpoint must not go down for it.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
 * @param {{port: number, explicit: boolean}} where
 * @returns {Promise<import('node:http').Server | undefined>} undefined when a derived port was taken
 */
export async function listenHealth(handler, { port, explicit }) {
	const server = createServer(handler)
	try {
		await new Promise((resolve, reject) => {
			server.once('error', reject)
			server.listen(port, () => {
				server.off('error', reject)
				resolve()
			})
		})
	} catch (error) {
		if (explicit) throw error
		console.error(
			`health endpoint not started: port ${port} is not free (${error.message}); set healthPort or HEALTH_PORT`,
		)
		return undefined
	}
	return server
}
