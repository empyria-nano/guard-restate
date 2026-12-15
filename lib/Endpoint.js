import http2 from 'node:http2'
import * as restate from '@restatedev/restate-sdk'
import {
	createHealthHandler,
	createHealthMonitor,
	listenHealth,
	observeHealth,
	resolveHealthPort,
} from './Health.js'
import { createAdmissionMonitor, observeAdmission, resolveAdmissionLevels } from './Admission.js'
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
 * Admission: `/health/admission` answers 200 only while the endpoint is ready and its machine is under the CPU and memory
 * levels (`admission`, else `ADMISSION_*`, default 80 % each; `admission: false` or both levels 0: as readiness). For the load
 * balancer: a busy machine takes no new calls, and Restate retries the ones refused. See `Admission.js`.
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
 *   admission?: Parameters<typeof resolveAdmissionLevels>[0],
 * }} params
 * @returns {Promise<import('node:http2').Http2Server & {health: {port?: number, monitor: ReturnType<typeof createHealthMonitor>, admission: ReturnType<typeof createAdmissionMonitor> | null}}>}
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
	admission: admissionOptions,
}) {
	// First: an endpoint that must be protected and has no key, or a wrong health setting, starts nothing.
	const options = endpointOptions({ services, identityKeys, requireIdentity })
	const healthAt = resolveHealthPort({ port, healthPort })
	const monitor = createHealthMonitor({
		healthCheck,
		intervalMs: healthCheckIntervalMs,
		timeoutMs: healthCheckTimeoutMs,
	})
	const levels = resolveAdmissionLevels(admissionOptions)
	const admission = levels ? createAdmissionMonitor({ levels }) : null
	// A crash is reported before the process goes (reportCrashes), when there is somewhere to report it.
	if (startTelemetry().enabled) reportCrashes()
	// After startTelemetry: a meter taken before the provider is registered measures nothing.
	observeHealth(monitor)
	if (admission) observeAdmission(admission)
	const server = http2.createServer(restate.createEndpointHandler(options))
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, resolve)
	})
	let healthServer
	try {
		healthServer = await listenHealth(
			createHealthHandler(monitor, undefined, admission),
			healthAt,
		)
	} catch (error) {
		server.close()
		throw error
	}
	monitor.start()
	admission?.start()
	server.once('close', () => {
		monitor.stop()
		admission?.stop()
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
		health: { port: healthServer?.address().port, monitor, admission },
	})
}
