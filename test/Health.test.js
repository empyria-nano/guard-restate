import { afterEach, describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import {
	AggregationTemporality,
	InMemoryMetricExporter,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import {
	createHealthHandler,
	createHealthMonitor,
	HEALTH_PATHS,
	HEALTH_METRIC,
	listenHealth,
	normalizeCheckResult,
	observeHealth,
	reportHealthChange,
	resolveHealthPort,
} from '../lib/Health.js'
import { resetTelemetry, startTelemetry } from '../lib/Telemetry.js'

afterEach(resetTelemetry)

const quiet = () => {}

/** A monitor whose changes are collected instead of logged. */
const monitorOf = (options = {}) => {
	const changes = []
	const monitor = createHealthMonitor({
		onChange: (previous, current) => changes.push({ previous, current }),
		...options,
	})
	return { monitor, changes }
}

/** GETs a path of a health server, as Nomad or HAProxy would (HTTP/1.1). */
const get = async (port, path, method = 'GET') => {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, { method })
	const text = await res.text()
	return { status: res.status, body: text ? JSON.parse(text) : undefined }
}

const serve = async (monitor, extra) => {
	const server = await listenHealth(createHealthHandler(monitor, extra), {
		port: 0,
		explicit: true,
	})
	return { server, port: server.address().port }
}

describe('normalizeCheckResult', () => {
	test('keeps a known status with its checks and output', () => {
		expect(
			normalizeCheckResult({
				status: 'warn',
				checks: { db: { status: 'pass' } },
				output: 'slow',
				extra: 1,
			}),
		).toEqual({ status: 'warn', checks: { db: { status: 'pass' } }, output: 'slow' })
	})

	test('anything without pass, warn or fail is fail', () => {
		for (const value of [undefined, null, 'pass', [], {}, { status: 'ok' }]) {
			expect(normalizeCheckResult(value).status).toBe('fail')
		}
	})

	test('a long output is cut', () => {
		expect(
			normalizeCheckResult({ status: 'fail', output: 'x'.repeat(500) }).output.length,
		).toBe(201)
	})
})

describe('resolveHealthPort', () => {
	test('the option, then HEALTH_PORT, then the port after the endpoint', () => {
		expect(
			resolveHealthPort({ port: 9080, healthPort: 7000, env: { HEALTH_PORT: '8000' } }),
		).toEqual({
			port: 7000,
			explicit: true,
		})
		expect(resolveHealthPort({ port: 9080, env: { HEALTH_PORT: '8000' } })).toEqual({
			port: 8000,
			explicit: true,
		})
		expect(resolveHealthPort({ port: 9080, env: {} })).toEqual({ port: 9081, explicit: false })
		expect(resolveHealthPort({ port: 0, env: {} })).toEqual({ port: 0, explicit: false })
	})

	test('refuses what is not a port', () => {
		expect(() => resolveHealthPort({ port: 1, healthPort: 70000, env: {} })).toThrow(TypeError)
		expect(() => resolveHealthPort({ port: 1, env: { HEALTH_PORT: 'abc' } })).toThrow(
			'HEALTH_PORT',
		)
	})
})

describe('createHealthMonitor', () => {
	test('without a healthCheck: not ready while starting, ready after start, not ready after stop', () => {
		const { monitor, changes } = monitorOf()
		expect(monitor.readiness()).toEqual({ status: 'unavailable', reason: 'starting' })
		monitor.start()
		expect(monitor.readiness()).toEqual({ status: 'ok' })
		monitor.stop()
		expect(monitor.readiness()).toEqual({ status: 'unavailable', reason: 'stopping' })
		monitor.start()
		expect(monitor.readiness().reason).toBe('stopping')
		expect(changes.map((c) => c.current.status)).toEqual(['ok', 'unavailable'])
	})

	test('a hold of the caller keeps it unavailable until released', () => {
		const { monitor } = monitorOf()
		monitor.hold('not registered')
		monitor.start()
		expect(monitor.readiness()).toEqual({ status: 'unavailable', reason: 'not registered' })
		monitor.release('not registered')
		expect(monitor.readiness()).toEqual({ status: 'ok' })
	})

	test('follows the service check: pass and warn are ready, fail is not', async () => {
		let answer = { status: 'pass' }
		const { monitor, changes } = monitorOf({ healthCheck: async () => answer })
		monitor.hold('test')
		monitor.start()
		monitor.release('test')
		expect(monitor.readiness()).toEqual({ status: 'unavailable', reason: 'checking' })
		await monitor.check()
		expect(monitor.readiness()).toEqual({ status: 'ok', check: 'pass' })
		answer = { status: 'warn' }
		await monitor.check()
		expect(monitor.readiness()).toEqual({ status: 'ok', check: 'warn' })
		answer = { status: 'fail', output: 'no database' }
		await monitor.check()
		expect(monitor.readiness()).toEqual({
			status: 'unavailable',
			reason: 'check failed',
			check: 'fail',
			output: 'no database',
		})
		expect(changes.at(-1).current.reason).toBe('check failed')
		monitor.stop()
	})

	test('a throw is fail, with its message', async () => {
		const { monitor } = monitorOf({
			healthCheck: async () => {
				throw new Error('connection refused')
			},
		})
		monitor.start()
		await monitor.check()
		expect(monitor.lastCheck()).toMatchObject({ status: 'fail', output: 'connection refused' })
		monitor.stop()
	})

	test('no answer in time is fail, and the signal is aborted', async () => {
		let seen
		const { monitor } = monitorOf({
			timeoutMs: 20,
			healthCheck: ({ signal }) => {
				seen = signal
				return new Promise(() => {})
			},
		})
		await monitor.check()
		expect(monitor.lastCheck()).toMatchObject({
			status: 'fail',
			output: 'timed out after 20 ms',
		})
		expect(seen.aborted).toBe(true)
	})

	test('a result older than three intervals is not trusted', async () => {
		let time = 0
		const { monitor } = monitorOf({
			intervalMs: 1000,
			timeoutMs: 500,
			now: () => time,
			healthCheck: async () => ({ status: 'pass' }),
		})
		monitor.start()
		await monitor.check()
		expect(monitor.readiness().status).toBe('ok')
		time = 3501
		expect(monitor.readiness()).toEqual({
			status: 'unavailable',
			reason: 'check is late',
			check: 'pass',
		})
		monitor.stop()
	})

	test('runs the check by itself after start', async () => {
		let calls = 0
		const { monitor } = monitorOf({
			intervalMs: 10,
			healthCheck: async () => {
				calls++
				return { status: 'pass' }
			},
		})
		monitor.start()
		await Bun.sleep(60)
		monitor.stop()
		const after = calls
		expect(after).toBeGreaterThanOrEqual(2)
		await Bun.sleep(40)
		expect(calls).toBe(after)
	})

	test('refuses a healthCheck that is not a function, and intervals that are not positive', () => {
		expect(() => createHealthMonitor({ healthCheck: 'yes' })).toThrow(TypeError)
		expect(() => createHealthMonitor({ intervalMs: 0 })).toThrow(TypeError)
	})
})

describe('the health server', () => {
	test('liveness is 200 whatever readiness says; readiness and /health follow the monitor', async () => {
		const { monitor } = monitorOf()
		const { server, port } = await serve(monitor, () => ({ deployment: 'dp_1' }))
		expect(await get(port, HEALTH_PATHS.liveness)).toEqual({
			status: 200,
			body: { status: 'ok' },
		})
		expect(await get(port, HEALTH_PATHS.readiness)).toEqual({
			status: 503,
			body: { status: 'unavailable', reason: 'starting', deployment: 'dp_1' },
		})
		monitor.start()
		expect(await get(port, HEALTH_PATHS.health)).toEqual({
			status: 200,
			body: { status: 'ok', deployment: 'dp_1' },
		})
		server.close()
	})

	test('shows the check and its named checks', async () => {
		const { monitor } = monitorOf({
			healthCheck: async () => ({
				status: 'fail',
				checks: { mongo: { status: 'fail' } },
				output: 'down',
			}),
		})
		monitor.start()
		await monitor.check()
		const { server, port } = await serve(monitor)
		expect(await get(port, HEALTH_PATHS.readiness)).toEqual({
			status: 503,
			body: {
				status: 'unavailable',
				reason: 'check failed',
				check: { status: 'fail', checks: { mongo: { status: 'fail' } }, output: 'down' },
			},
		})
		monitor.stop()
		server.close()
	})

	test('HEAD answers without a body; other paths and methods are 404', async () => {
		const { monitor } = monitorOf()
		monitor.start()
		const { server, port } = await serve(monitor)
		expect(await get(port, HEALTH_PATHS.readiness, 'HEAD')).toEqual({
			status: 200,
			body: undefined,
		})
		expect((await get(port, '/discover')).status).toBe(404)
		expect((await get(port, HEALTH_PATHS.health, 'POST')).status).toBe(404)
		expect((await get(port, `${HEALTH_PATHS.health}?x=1`)).status).toBe(200)
		server.close()
	})
})

describe('listenHealth', () => {
	test('a derived port that is taken only costs the health server; an explicit one fails', async () => {
		const taken = createServer()
		await new Promise((resolve) => taken.listen(0, resolve))
		const port = taken.address().port
		const error = console.error
		console.error = quiet
		try {
			expect(await listenHealth(() => {}, { port, explicit: false })).toBeUndefined()
		} finally {
			console.error = error
		}
		await expect(listenHealth(() => {}, { port, explicit: true })).rejects.toThrow()
		taken.close()
	})
})

describe('reportHealthChange', () => {
	test('a span health.change, ERROR when not ready, without the output text', () => {
		const exporter = new InMemorySpanExporter()
		startTelemetry({ processor: new SimpleSpanProcessor({ exporter }) })
		const { log, error } = console
		console.log = quiet
		console.error = quiet
		try {
			reportHealthChange(
				{ status: 'ok', check: 'pass' },
				{
					status: 'unavailable',
					reason: 'check failed',
					check: 'fail',
					output: 'secret detail',
				},
			)
			reportHealthChange({ status: 'unavailable' }, { status: 'ok', check: 'pass' })
		} finally {
			console.log = log
			console.error = error
		}
		const [down, up] = exporter.getFinishedSpans()
		expect(down.name).toBe('health.change')
		expect(down.status.code).toBe(2)
		expect(down.attributes).toEqual({
			'health.status': 'unavailable',
			'health.previous': 'ok',
			'health.reason': 'check failed',
			'health.check': 'fail',
			'health.previous_check': 'pass',
		})
		expect(up.status.code).toBe(1)
	})

	test('never throws, with or without tracing', () => {
		const { log } = console
		console.log = quiet
		try {
			expect(() => reportHealthChange({ status: 'x' }, { status: 'ok' })).not.toThrow()
		} finally {
			console.log = log
		}
	})
})

describe('observeHealth', () => {
	/** The values of health.ready the meter collected, in order. */
	const collected = (exporter) =>
		exporter
			.getMetrics()
			.flatMap((r) => r.scopeMetrics)
			.flatMap((s) => s.metrics)
			.filter((m) => m.descriptor.name === HEALTH_METRIC)
			.flatMap((m) => m.dataPoints.map((p) => p.value))

	test('a gauge health.ready: 1 while ready, 0 when not, read at each collection', async () => {
		const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
		const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })
		expect(startTelemetry({ metricReader: reader })).toMatchObject({ metrics: true })
		const { monitor } = monitorOf()
		const stop = observeHealth(monitor)
		await reader.forceFlush()
		monitor.start()
		await reader.forceFlush()
		monitor.stop()
		await reader.forceFlush()
		expect(collected(exporter)).toEqual([0, 1, 0])
		stop()
	})

	test('does nothing and never throws while metrics are off', () => {
		const { monitor } = monitorOf()
		expect(() => observeHealth(monitor)()).not.toThrow()
		expect(() =>
			observeHealth(monitor, {
				createObservableGauge: () => {
					throw new Error('no')
				},
			})(),
		).not.toThrow()
	})
})
