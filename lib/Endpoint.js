import http2 from 'node:http2'
import * as restate from '@restatedev/restate-sdk'
import {
	createHealthHandler,
	createHealthMonitor,
	listenHealth,
	observeHealth,
	resolveHealthPort,
} from './Health.js'
import { createLoadMonitor, observeLoad, resolveLoadInterval } from './Load.js'
import { endpointOptions } from './Security.js'
import { flushTelemetry, reportCrashes, startTelemetry } from './Telemetry.js'

/**
 * An endpoint that only serves: the given services/workflows over HTTP/2 on `port`, and its health over HTTP/1.1 on a
 * port of its own (see `Health.js`). Unlike `setupRestate` it does not register with Restate and does not delete its
 * deployment when it stops. Use it when something else owns registration, for example a supervisor that registers the
 * address once and restarts the process: workflows already running on a deployment are pinned to its address and must be
 * able to wait for it to come back. It stops accepting connections on SIGINT/SIGTERM.
 *
 * Health: `/health/liveness`, `/health/readiness` and `/health` on `healthPort` (else `HEALTH_PORT`, else `port + 1`).
 * `healthCheck({ signal })` is the service's own answer to "can I do my job now", run in the background every
 * `healthCheckIntervalMs`; without it the endpoint is ready once it listens. A derived health port that is taken is logged
 * and the endpoint serves without health; one that was asked for must be free.
 *
 * Load: `/health/load` answers readiness as its status code and the machine's CPU and memory as its body
 * (`cpu=043 mem=009`), sampled every `loadIntervalMs` (else `LOAD_INTERVAL_MS`, 2000). The load balancer judges it against
 * its own levels; nothing here decides. See `Load.js`.
 *
 * It exports traces when the OpenTelemetry environment asks for it (see `startTelemetry`); otherwise nothing changes.
 *
 * With request identity keys (`identityKeys`, or `RESTATE_IDENTITY_KEYS`) it answers 401 to every request Restate did
 * not sign. `requireIdentity` (or `RESTATE_IDENTITY_REQUIRED=true`) makes it throw instead of serving without a key; see
 * `resolveIdentityKeys`.
 *
 * @param {{
 *   port: number,
 *   services: Parameters<typeof restate.createEndpointHandler>[0]['services'],
 *   identityKeys?: string[],
 *   requireIdentity?: boolean,
 *   healthPort?: number,
 *   healthCheck?: (options: {signal: AbortSignal}) => Promise<{status: 'pass' | 'warn' | 'fail', checks?: Record<string, unknown>, output?: string}>,
 *   healthCheckIntervalMs?: number,
 *   healthCheckTimeoutMs?: number,
 *   loadIntervalMs?: number,
 * }} params
 * @returns {Promise<import('node:http2').Http2Server & {health: {port?: number, monitor: ReturnType<typeof createHealthMonitor>, load: ReturnType<typeof createLoadMonitor>}}>}
 *   resolves once it is listening; `health.port` is undefined when the health server could not start
 */
export async function serveEndpoint({
	port,
	services,
	identityKeys,
	requireIdentity,
	healthPort,
	healthCheck,
	healthCheckIntervalMs,
	healthCheckTimeoutMs,
	loadIntervalMs,
}) {
	// First: an endpoint that must be protected and has no key, or a wrong health setting, starts nothing.
	const options = endpointOptions({ services, identityKeys, requireIdentity })
	const healthAt = resolveHealthPort({ port, healthPort })
	const monitor = createHealthMonitor({
		healthCheck,
		intervalMs: healthCheckIntervalMs,
		timeoutMs: healthCheckTimeoutMs,
	})
	const load = createLoadMonitor({ intervalMs: resolveLoadInterval(loadIntervalMs) })
	// A crash is reported before the process goes (reportCrashes), when there is somewhere to report it.
	if (startTelemetry().enabled) reportCrashes()
	// After startTelemetry: a meter taken before the provider is registered measures nothing.
	observeHealth(monitor)
	observeLoad(load)
	const server = http2.createServer(restate.createEndpointHandler(options))
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, resolve)
	})
	let healthServer
	try {
		healthServer = await listenHealth(createHealthHandler(monitor, undefined, load), healthAt)
	} catch (error) {
		server.close()
		throw error
	}
	monitor.start()
	load.start()
	server.once('close', () => {
		monitor.stop()
		load.stop()
		healthServer?.close()
	})
	// Open sessions from Restate would keep close() waiting; in-flight calls are retried by Restate anyway.
	const stop = () => {
		// Not ready first, so a balancer that checks in the meantime sends nothing more.
		monitor.stop()
		server.close()
		// The spans still buffered go out within the second the process had to stop anyway.
		Promise.all([
			flushTelemetry(900),
			new Promise((resolve) => setTimeout(resolve, 1000)),
		]).then(() => process.exit(0))
	}
	process.once('SIGINT', stop)
	process.once('SIGTERM', stop)
	return Object.assign(server, {
		health: { port: healthServer?.address().port, monitor, load },
	})
}
