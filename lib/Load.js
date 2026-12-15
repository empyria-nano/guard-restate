import { readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { metrics } from '@opentelemetry/api'
import { TRACER_NAME } from './Telemetry.js'

/**
 * The load of the machine this copy runs on, for the load balancer to judge. `GET /health/load` (served by the health server,
 * see `Health.js`) answers with readiness as its status code and the load as its body, one line:
 *
 *   cpu=043 mem=009
 *
 * Whole percentages, rounded down, always three digits, so a balancer's check can compare them with a pattern
 * (`cpu=0[0-7][0-9]` is "under 80"); `---` when a value is unknown (the first two seconds for CPU, or a host where nothing can
 * be read, such as macOS). This library takes no decision and knows no levels: whether a copy takes new calls is the
 * balancer's, so the levels are set in one place for every service, and changing them needs no new build.
 *
 * - **What is measured:** the CPU and memory of the container the process runs in, from its cgroup v2 (`/sys/fs/cgroup`, which
 *   inside a container is the container's own); on a host without cgroup v2, the machine's, from `/proc`. Memory is the working
 *   set (`memory.current` less `inactive_file`, as the kubelet counts it) against `memory.max`, or the machine's memory when there
 *   is no limit. CPU is the time used between two samples against the CPUs it may use (the quota in `cpu.max`, else
 *   `availableParallelism()`). Every copy on one machine reports the same numbers.
 * - **In the background:** sampled every `intervalMs` (`loadIntervalMs`, else `LOAD_INTERVAL_MS`, default 2000), never per
 *   request; a probe only reads the last sample.
 * - With metrics on, the gauges `load.cpu.percent` and `load.memory.percent`.
 */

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
 * The sampling interval: the option over `LOAD_INTERVAL_MS` over 2000 ms.
 * @param {number} [intervalMs]
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 * @throws {TypeError} when it is not a positive number of milliseconds
 */
export function resolveLoadInterval(intervalMs, env = process.env) {
	const value = Number(intervalMs ?? env.LOAD_INTERVAL_MS ?? DEFAULT_INTERVAL_MS)
	if (!Number.isInteger(value) || value <= 0)
		throw new TypeError('LOAD_INTERVAL_MS must be a positive whole number of milliseconds')
	return value
}

/**
 * Keeps the last load: samples every `intervalMs` in the background.
 * @param {{intervalMs?: number, sample?: () => ReturnType<typeof sampleLoad>, log?: (line: string) => void}} [options]
 */
export function createLoadMonitor({
	intervalMs = DEFAULT_INTERVAL_MS,
	sample = () => sampleLoad(),
	log = console.log,
} = {}) {
	let load = { cpuPercent: null, memoryPercent: null, source: null }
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
			if (!unreadable) log('load: cannot be read here; /health/load reports it as unknown')
			unreadable = true
			previousCpu = null
			load = { cpuPercent: null, memoryPercent: null, source: null }
			return
		}
		unreadable = false
		load = {
			cpuPercent: cpuPercentBetween(previousCpu, taken.cpu),
			memoryPercent: taken.memoryPercent,
			source: taken.source,
		}
		previousCpu = taken.cpu
	}

	function schedule(delay) {
		if (stopped) return
		timer = setTimeout(async () => {
			try {
				await sampleOnce()
			} finally {
				schedule(intervalMs)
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
		/** The last load: percentages with one decimal, null when unknown, and where they were read. */
		state: () => ({ ...load }),
	}
}

const three = (value) =>
	value === null || value === undefined
		? '---'
		: String(Math.min(Math.max(Math.floor(value), 0), 100)).padStart(3, '0')

/**
 * The body of `/health/load`: `cpu=NNN mem=NNN`, whole percentages rounded down to three digits, `---` when unknown.
 * @param {{cpuPercent: number | null, memoryPercent: number | null} | null | undefined} load
 */
export const formatLoad = (load) =>
	`cpu=${three(load?.cpuPercent)} mem=${three(load?.memoryPercent)}`

/** The names of the gauges of {@link observeLoad}. */
export const LOAD_METRICS = Object.freeze({
	cpu: 'load.cpu.percent',
	memory: 'load.memory.percent',
})

/**
 * Reports the load as the gauges {@link LOAD_METRICS} (nothing while a value is unknown). Does nothing while no meter
 * provider is registered, and never throws.
 * @param {ReturnType<typeof createLoadMonitor>} monitor
 * @param {import('@opentelemetry/api').Meter} [meter]
 * @returns {() => void} stops reporting
 */
export function observeLoad(monitor, meter = metrics.getMeter(TRACER_NAME)) {
	try {
		const gauges = [
			[
				LOAD_METRICS.cpu,
				'cpuPercent',
				'CPU used by the container this endpoint runs in, percent of what it may use',
			],
			[
				LOAD_METRICS.memory,
				'memoryPercent',
				'Memory used by the container this endpoint runs in, percent of its limit',
			],
		].map(([name, key, description]) => {
			const gauge = meter.createObservableGauge(name, { description, unit: '%' })
			const callback = (result) => {
				const value = monitor.state()[key]
				if (value !== null) result.observe(value)
			}
			gauge.addCallback(callback)
			return () => gauge.removeCallback(callback)
		})
		return () => gauges.forEach((stop) => stop())
	} catch {
		return () => {}
	}
}
