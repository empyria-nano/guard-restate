import { readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api'
import { TRACER_NAME } from './Telemetry.js'

/**
 * Admission: whether this copy should take **new** calls now, judged by how busy its machine is. A load balancer asks
 * `GET /health/admission` (served by the health server, see `Health.js`) and sends calls only to copies that answer 200;
 * when no copy does, it refuses the call and Restate retries the invocation later. Calls already running are never touched.
 *
 * - **What is measured:** the CPU and memory of the container the process runs in, from its cgroup v2 (`/sys/fs/cgroup`, which
 *   inside a container is the container's own); on a host without cgroup v2, the machine's, from `/proc`. Memory is the working
 *   set (`memory.current` less `inactive_file`, as the kubelet counts it) against `memory.max`, or the machine's memory when there
 *   is no limit. CPU is the time used between two samples against the CPUs it may use (the quota in `cpu.max`, else
 *   `availableParallelism()`). Every copy on one machine sees the same numbers, so a busy machine stops taking calls for all of
 *   them, whichever is busy.
 * - **Levels:** `maxCpuPercent` and `maxMemoryPercent` (`ADMISSION_MAX_CPU_PERCENT`, `ADMISSION_MAX_MEMORY_PERCENT`, default 80;
 *   0 switches one off). Over either, the copy is `busy`. It is `open` again only once every level is `resumeMarginPercent`
 *   below its maximum (`ADMISSION_RESUME_MARGIN_PERCENT`, default 10), so it does not flap at the line.
 * - **In the background:** sampled every `intervalMs` (`ADMISSION_INTERVAL_MS`, default 2000), never per request; a probe only
 *   reads the last decision. A load that cannot be read (no cgroup v2 and no `/proc`, as on macOS) is `open`: admission
 *   protects the machine, it is not something a call depends on. That is logged once.
 *
 * Every change is logged and, when tracing is on, is a span `admission.change`; with metrics on, the gauge `admission.open`
 * (1 open, 0 busy) is what an alert watches.
 */

const DEFAULT_MAX_PERCENT = 80
const DEFAULT_RESUME_MARGIN_PERCENT = 10
const DEFAULT_INTERVAL_MS = 2_000
const CGROUP = '/sys/fs/cgroup'

const round = (n) => Math.round(n * 10) / 10
const finite = (value) => {
	const n = Number(value)
	return Number.isFinite(n) ? n : null
}
/** A `key value` line's value from a file such as `memory.stat`, `cpu.stat` or `/proc/meminfo`. */
const field = (text, key) => {
	const line = String(text ?? '')
		.split('\n')
		.find((l) => l.startsWith(`${key} `) || l.startsWith(`${key}:`))
	return line ? finite(line.split(/[\s:]+/)[1]) : null
}

const percent = (value, fallback, name) => {
	if (value === undefined || value === null || value === '') return fallback
	const n = Number(value)
	if (!Number.isInteger(n) || n < 0 || n > 100) {
		throw new TypeError(`${name} must be a whole percentage (0-100)`)
	}
	return n
}

/**
 * The admission levels: an option over its environment variable over the default. Null when admission is switched off
 * (`admission: false`, or both levels 0): the endpoint then answers as readiness does.
 * @param {{maxCpuPercent?: number, maxMemoryPercent?: number, resumeMarginPercent?: number, intervalMs?: number} | false} [options]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{maxCpuPercent: number, maxMemoryPercent: number, resumeMarginPercent: number, intervalMs: number} | null}
 */
export function resolveAdmissionLevels(options = {}, env = process.env) {
	if (options === false) return null
	const levels = {
		maxCpuPercent: percent(
			options.maxCpuPercent ?? env.ADMISSION_MAX_CPU_PERCENT,
			DEFAULT_MAX_PERCENT,
			'ADMISSION_MAX_CPU_PERCENT',
		),
		maxMemoryPercent: percent(
			options.maxMemoryPercent ?? env.ADMISSION_MAX_MEMORY_PERCENT,
			DEFAULT_MAX_PERCENT,
			'ADMISSION_MAX_MEMORY_PERCENT',
		),
		resumeMarginPercent: percent(
			options.resumeMarginPercent ?? env.ADMISSION_RESUME_MARGIN_PERCENT,
			DEFAULT_RESUME_MARGIN_PERCENT,
			'ADMISSION_RESUME_MARGIN_PERCENT',
		),
		intervalMs: Number(options.intervalMs ?? env.ADMISSION_INTERVAL_MS ?? DEFAULT_INTERVAL_MS),
	}
	if (!(levels.intervalMs > 0)) throw new TypeError('ADMISSION_INTERVAL_MS must be positive')
	if (!levels.maxCpuPercent && !levels.maxMemoryPercent) return null
	return levels
}

const readText = (path) => readFile(path, 'utf8').catch(() => null)

/**
 * One sample of the machine's load as the process sees it: memory now, and the CPU counters a later sample is compared with.
 * Null when neither cgroup v2 nor `/proc` can be read.
 * @param {{cgroup?: string, read?: (path: string) => Promise<string | null>, cpus?: () => number}} [options]
 * @returns {Promise<{source: 'cgroup' | 'proc', memoryPercent: number | null, cpu: {busy: number, total: number} | null} | null>}
 */
export async function sampleLoad({
	cgroup = CGROUP,
	read = readText,
	cpus = availableParallelism,
} = {}) {
	const [current, max, stat, cpuStat, cpuMax, meminfo, procStat] = await Promise.all([
		read(`${cgroup}/memory.current`),
		read(`${cgroup}/memory.max`),
		read(`${cgroup}/memory.stat`),
		read(`${cgroup}/cpu.stat`),
		read(`${cgroup}/cpu.max`),
		read('/proc/meminfo'),
		read('/proc/stat'),
	])
	const memTotalKb = field(meminfo, 'MemTotal')

	// Memory: the container's working set against its limit (or the machine), else the machine's used memory.
	let memoryPercent = null
	let source = null
	const used = finite(current?.trim())
	if (used !== null) {
		const limit =
			max?.trim() === 'max' || max === null
				? memTotalKb === null
					? null
					: memTotalKb * 1024
				: finite(max.trim())
		if (limit) {
			const working = Math.max(used - (field(stat, 'inactive_file') ?? 0), 0)
			memoryPercent = round(Math.min((working / limit) * 100, 100))
			source = 'cgroup'
		}
	}
	if (memoryPercent === null && memTotalKb) {
		const available = field(meminfo, 'MemAvailable')
		if (available !== null) {
			memoryPercent = round(Math.min(((memTotalKb - available) / memTotalKb) * 100, 100))
			source = 'proc'
		}
	}

	// CPU: microseconds used and microseconds the CPUs had (wall time × CPUs), compared between two samples.
	let cpu = null
	const usage = field(cpuStat, 'usage_usec')
	if (usage !== null) {
		const [quota, period] = String(cpuMax ?? 'max')
			.trim()
			.split(/\s+/)
		const count =
			quota !== 'max' && finite(quota) && finite(period)
				? finite(quota) / finite(period)
				: cpus()
		cpu = { busy: usage, total: performance.now() * 1000 * count }
		source ??= 'cgroup'
	} else if (procStat) {
		// The first line of /proc/stat: user nice system idle iowait irq softirq steal, in jiffies over all CPUs.
		const parts = procStat.split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number)
		if (parts.length >= 4 && parts.every(Number.isFinite)) {
			const total = parts.reduce((a, b) => a + b, 0)
			cpu = { busy: total - parts[3] - (parts[4] ?? 0), total }
			source ??= 'proc'
		}
	}

	if (memoryPercent === null && cpu === null) return null
	return { source, memoryPercent, cpu }
}

/**
 * The CPU percent between two samples' counters; null when it cannot be told (first sample, counters gone backwards).
 * @param {{busy: number, total: number} | null} previous
 * @param {{busy: number, total: number} | null} current
 */
export function cpuPercentBetween(previous, current) {
	if (!previous || !current) return null
	const total = current.total - previous.total
	const busy = current.busy - previous.busy
	if (!(total > 0) || busy < 0) return null
	return round(Math.min((busy / total) * 100, 100))
}

/**
 * What a load means under the levels, with the previous decision for the resume margin: `busy` with the levels it is over,
 * or `open`. A level that is off, or a value that is unknown, never makes it busy.
 * @param {{cpuPercent: number | null, memoryPercent: number | null} | null} load
 * @param {NonNullable<ReturnType<typeof resolveAdmissionLevels>>} levels
 * @param {'open' | 'busy'} [previous]
 * @returns {{status: 'open' | 'busy', over: string[]}}
 */
export function decideAdmission(load, levels, previous = 'open') {
	if (!load) return { status: 'open', over: [] }
	const checks = [
		['CPU', load.cpuPercent, levels.maxCpuPercent],
		['memory', load.memoryPercent, levels.maxMemoryPercent],
	].filter(([, value, max]) => max > 0 && value !== null)
	const over = checks
		.filter(([, value, max]) => value > max)
		.map(([name, value, max]) => `${name} ${value}% > ${max}%`)
	if (over.length) return { status: 'busy', over }
	if (previous === 'busy') {
		// Still within the margin under a level: stays busy until every level has room again.
		const near = checks
			.filter(([, value, max]) => value > max - levels.resumeMarginPercent)
			.map(
				([name, value, max]) =>
					`${name} ${value}% > ${max - levels.resumeMarginPercent}% (resuming)`,
			)
		if (near.length) return { status: 'busy', over: near }
	}
	return { status: 'open', over: [] }
}

/**
 * Logs a change of admission and, when tracing is on, records it as a span. Never throws.
 * @param {{status: string}} previous
 * @param {{status: string, reason?: string}} current
 */
export function reportAdmissionChange(previous, current) {
	try {
		const line = `admission: ${current.status}${current.reason ? ` (${current.reason})` : ''}`
		if (current.status === 'open') console.log(line)
		else console.error(line)
		const span = trace.getTracer(TRACER_NAME).startSpan('admission.change', {
			attributes: {
				'admission.status': current.status,
				'admission.previous': previous.status,
				...(current.reason ? { 'admission.reason': current.reason } : {}),
			},
		})
		span.setStatus(
			current.status === 'open'
				? { code: SpanStatusCode.OK }
				: { code: SpanStatusCode.ERROR, message: current.reason },
		)
		span.end()
	} catch {
		// telemetry only
	}
}

/**
 * Keeps the admission decision: samples the load every `intervalMs` in the background and decides with the levels.
 * @param {{
 *   levels: NonNullable<ReturnType<typeof resolveAdmissionLevels>>,
 *   sample?: () => ReturnType<typeof sampleLoad>,
 *   onChange?: typeof reportAdmissionChange,
 *   log?: (line: string) => void,
 * }} options
 */
export function createAdmissionMonitor({
	levels,
	sample = () => sampleLoad(),
	onChange = reportAdmissionChange,
	log = console.log,
}) {
	let decision = { status: 'open', over: [] }
	let load = null
	let previousCpu = null
	let unreadable = false
	let timer
	let stopped = false

	async function sampleOnce() {
		let taken = null
		try {
			taken = await sample()
		} catch {
			taken = null
		}
		if (!taken) {
			if (!unreadable) log('admission: the load cannot be read here; calls are admitted')
			unreadable = true
			load = null
		} else {
			unreadable = false
			load = {
				cpuPercent: cpuPercentBetween(previousCpu, taken.cpu),
				memoryPercent: taken.memoryPercent,
				source: taken.source,
			}
			previousCpu = taken.cpu
		}
		const next = decideAdmission(load, levels, decision.status)
		if (next.status !== decision.status) {
			const previous = decision
			decision = next
			onChange(previous, { status: next.status, reason: next.over.join(', ') || undefined })
		} else decision = next
	}

	function schedule(delay) {
		if (stopped) return
		timer = setTimeout(async () => {
			try {
				await sampleOnce()
			} finally {
				schedule(levels.intervalMs)
			}
		}, delay)
		timer.unref?.()
	}

	return {
		/** Starts sampling (the first sample at once). */
		start() {
			if (!timer && !stopped) schedule(0)
		},
		stop() {
			stopped = true
			clearTimeout(timer)
		},
		/** Takes one sample now (tests; the loop samples by itself). */
		sample: sampleOnce,
		/** The last decision, the load it was made on and the levels. */
		state: () => ({
			status: decision.status,
			...(decision.over.length ? { reason: decision.over.join(', ') } : {}),
			load: load ? { cpuPercent: load.cpuPercent, memoryPercent: load.memoryPercent } : null,
			levels: {
				maxCpuPercent: levels.maxCpuPercent,
				maxMemoryPercent: levels.maxMemoryPercent,
				resumeMarginPercent: levels.resumeMarginPercent,
			},
		}),
	}
}

/** The name of the gauge of {@link observeAdmission}. */
export const ADMISSION_METRIC = 'admission.open'

/**
 * Reports admission as the gauge {@link ADMISSION_METRIC}: 1 while the copy takes new calls, 0 while busy. Does nothing while
 * no meter provider is registered, and never throws.
 * @param {ReturnType<typeof createAdmissionMonitor>} admission
 * @param {import('@opentelemetry/api').Meter} [meter]
 * @returns {() => void} stops reporting
 */
export function observeAdmission(admission, meter = metrics.getMeter(TRACER_NAME)) {
	try {
		const gauge = meter.createObservableGauge(ADMISSION_METRIC, {
			description:
				'1 when the endpoint takes new calls (its machine is under the admission levels), 0 when busy',
		})
		const callback = (result) => result.observe(admission.state().status === 'open' ? 1 : 0)
		gauge.addCallback(callback)
		return () => gauge.removeCallback(callback)
	} catch {
		return () => {}
	}
}
