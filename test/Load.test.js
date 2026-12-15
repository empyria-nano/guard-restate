import { afterEach, describe, expect, test } from 'bun:test'
import {
	createHealthHandler,
	createHealthMonitor,
	HEALTH_PATHS,
	listenHealth,
} from '../lib/Health.js'
import {
	cpuPercentBetween,
	createLoadMonitor,
	formatLoad,
	LOAD_METRICS,
	observeLoad,
	resolveLoadInterval,
	sampleLoad,
} from '../lib/Load.js'

const GB = 1024 ** 3

/** A file system of the given paths (anything else cannot be read). */
const files = (map) => async (path) => (path in map ? map[path] : null)
const meminfo = (totalKb, availableKb) =>
	`MemTotal:       ${totalKb} kB\nMemFree:        1 kB\nMemAvailable:   ${availableKb} kB\n`

describe('resolveLoadInterval', () => {
	test('2 s by default, the option over LOAD_INTERVAL_MS', () => {
		expect(resolveLoadInterval(undefined, {})).toBe(2000)
		expect(resolveLoadInterval(undefined, { LOAD_INTERVAL_MS: '500' })).toBe(500)
		expect(resolveLoadInterval(1000, { LOAD_INTERVAL_MS: '500' })).toBe(1000)
	})

	test('an interval that is not a positive whole number starts nothing', () => {
		expect(() => resolveLoadInterval(0, {})).toThrow(/LOAD_INTERVAL_MS/)
		expect(() => resolveLoadInterval(undefined, { LOAD_INTERVAL_MS: 'often' })).toThrow(
			TypeError,
		)
	})
})

describe('sampleLoad', () => {
	test('a container with a memory limit: its working set against the limit', async () => {
		const load = await sampleLoad({
			read: files({
				'/sys/fs/cgroup/memory.current': `${3 * GB}\n`,
				'/sys/fs/cgroup/memory.max': `${4 * GB}\n`,
				'/sys/fs/cgroup/memory.stat': `anon 1\ninactive_file ${GB / 2}\n`,
				'/sys/fs/cgroup/cpu.stat': 'usage_usec 5000000\nuser_usec 1\n',
				'/sys/fs/cgroup/cpu.max': '200000 100000\n',
				'/proc/meminfo': meminfo(64 * 1024 * 1024, 1),
			}),
		})
		expect(load.source).toBe('cgroup')
		expect(load.memoryPercent).toBe(62.5)
		expect(load.cpu.busy).toBe(5000000)
	})

	test('a container without a limit: against the machine', async () => {
		const load = await sampleLoad({
			read: files({
				'/sys/fs/cgroup/memory.current': `${4 * GB}`,
				'/sys/fs/cgroup/memory.max': 'max',
				'/sys/fs/cgroup/memory.stat': 'inactive_file 0',
				'/proc/meminfo': meminfo(16 * 1024 * 1024, 1),
			}),
		})
		expect(load.memoryPercent).toBe(25)
		expect(load.cpu).toBeNull()
	})

	test('no cgroup v2: the machine from /proc', async () => {
		const load = await sampleLoad({
			read: files({
				'/proc/meminfo': meminfo(1000, 250),
				'/proc/stat': 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1\n',
			}),
		})
		expect(load.source).toBe('proc')
		expect(load.memoryPercent).toBe(75)
		// busy = everything but idle (700) and iowait (100)
		expect(load.cpu).toEqual({ busy: 200, total: 1000 })
	})

	test('nothing readable (macOS): no load', async () => {
		expect(await sampleLoad({ read: files({}) })).toBeNull()
	})
})

describe('cpuPercentBetween', () => {
	test('busy time over the time the CPUs had', () => {
		expect(cpuPercentBetween({ busy: 0, total: 0 }, { busy: 300, total: 1000 })).toBe(30)
		expect(cpuPercentBetween({ busy: 0, total: 0 }, { busy: 2000, total: 1000 })).toBe(100)
	})

	test('unknown on the first sample or when a counter went back', () => {
		expect(cpuPercentBetween(null, { busy: 1, total: 1 })).toBeNull()
		expect(cpuPercentBetween({ busy: 5, total: 5 }, { busy: 4, total: 9 })).toBeNull()
		expect(cpuPercentBetween({ busy: 5, total: 5 }, { busy: 6, total: 5 })).toBeNull()
	})
})

describe('formatLoad', () => {
	test('whole percentages, rounded down, always three digits', () => {
		expect(formatLoad({ cpuPercent: 43.9, memoryPercent: 9.2 })).toBe('cpu=043 mem=009')
		expect(formatLoad({ cpuPercent: 79.99, memoryPercent: 80 })).toBe('cpu=079 mem=080')
		expect(formatLoad({ cpuPercent: 100, memoryPercent: 0 })).toBe('cpu=100 mem=000')
	})

	test('--- for what is unknown', () => {
		expect(formatLoad({ cpuPercent: null, memoryPercent: 12 })).toBe('cpu=--- mem=012')
		expect(formatLoad(null)).toBe('cpu=--- mem=---')
	})

	test('a balancer pattern for "under 80" holds exactly below 80', () => {
		const under80 = /^cpu=0[0-7][0-9] mem=0[0-7][0-9]$/
		expect(under80.test(formatLoad({ cpuPercent: 79.9, memoryPercent: 0 }))).toBe(true)
		expect(under80.test(formatLoad({ cpuPercent: 80, memoryPercent: 0 }))).toBe(false)
		expect(under80.test(formatLoad({ cpuPercent: 100, memoryPercent: 0 }))).toBe(false)
		expect(under80.test(formatLoad({ cpuPercent: null, memoryPercent: 0 }))).toBe(false)
	})
})

/** A monitor fed the given samples in turn, collecting its log lines. */
function monitorOf(samples) {
	const lines = []
	let i = 0
	const load = createLoadMonitor({
		sample: async () => {
			const next = samples[Math.min(i++, samples.length - 1)]
			if (next instanceof Error) throw next
			return next
		},
		log: (line) => lines.push(line),
	})
	return { load, lines }
}
const sample = (memoryPercent, cpu = null) => ({ source: 'cgroup', memoryPercent, cpu })

describe('createLoadMonitor', () => {
	test('keeps the last sample; CPU is measured between two', async () => {
		const { load } = monitorOf([
			sample(10, { busy: 0, total: 0 }),
			sample(20, { busy: 900, total: 1000 }),
		])
		expect(load.state()).toEqual({ cpuPercent: null, memoryPercent: null, source: null })
		await load.sample()
		expect(load.state()).toEqual({ cpuPercent: null, memoryPercent: 10, source: 'cgroup' })
		await load.sample()
		expect(load.state()).toEqual({ cpuPercent: 90, memoryPercent: 20, source: 'cgroup' })
	})

	test('a load that cannot be read is unknown, and says so once', async () => {
		const { load, lines } = monitorOf([null, new Error('EACCES'), null])
		await load.sample()
		await load.sample()
		await load.sample()
		expect(load.state()).toEqual({ cpuPercent: null, memoryPercent: null, source: null })
		expect(lines).toEqual(['load: cannot be read here; /health/load reports it as unknown'])
	})

	test('the gauges report what is known', async () => {
		const { load } = monitorOf([sample(40, { busy: 0, total: 0 })])
		const callbacks = {}
		const meter = {
			createObservableGauge: (name) => ({
				addCallback: (cb) => (callbacks[name] = cb),
				removeCallback: () => {},
			}),
		}
		observeLoad(load, meter)
		await load.sample()
		const read = (name) => {
			const seen = []
			callbacks[name]({ observe: (value) => seen.push(value) })
			return seen
		}
		expect(read(LOAD_METRICS.memory)).toEqual([40])
		expect(read(LOAD_METRICS.cpu)).toEqual([])
	})
})

describe('GET /health/load', () => {
	const servers = []
	afterEach(() => {
		for (const server of servers.splice(0)) server.close()
	})

	async function serve(monitor, load) {
		const server = await listenHealth(createHealthHandler(monitor, undefined, load), {
			port: 0,
			explicit: true,
		})
		servers.push(server)
		const port = server.address().port
		return async (path, method = 'GET') => {
			const res = await fetch(`http://127.0.0.1:${port}${path}`, { method })
			return {
				status: res.status,
				type: res.headers.get('content-type'),
				body: await res.text(),
			}
		}
	}
	const readyMonitor = () => {
		const monitor = createHealthMonitor({ onChange: () => {} })
		monitor.start()
		return monitor
	}

	test('200 while ready, with the load as one line of text', async () => {
		const { load } = monitorOf([
			sample(95.5, { busy: 0, total: 0 }),
			sample(95.5, { busy: 990, total: 1000 }),
		])
		await load.sample()
		await load.sample()
		const get = await serve(readyMonitor(), load)
		expect(await get(HEALTH_PATHS.load)).toEqual({
			status: 200,
			type: 'text/plain; charset=utf-8',
			body: 'cpu=099 mem=095\n',
		})
	})

	test('a busy machine is only reported: the code stays readiness, so readiness and liveness are untouched', async () => {
		const { load } = monitorOf([sample(99)])
		await load.sample()
		const get = await serve(readyMonitor(), load)
		expect((await get(HEALTH_PATHS.load)).status).toBe(200)
		expect((await get(HEALTH_PATHS.readiness)).status).toBe(200)
		expect((await get(HEALTH_PATHS.liveness)).status).toBe(200)
	})

	test('503 while not ready, still with the load', async () => {
		const { load } = monitorOf([sample(1)])
		await load.sample()
		const get = await serve(createHealthMonitor({ onChange: () => {} }), load)
		expect(await get(HEALTH_PATHS.load)).toMatchObject({
			status: 503,
			body: 'cpu=--- mem=001\n',
		})
	})

	test('without a load monitor, unknown; HEAD has no body', async () => {
		const get = await serve(readyMonitor(), null)
		expect((await get(HEALTH_PATHS.load)).body).toBe('cpu=--- mem=---\n')
		expect(await get(HEALTH_PATHS.load, 'HEAD')).toMatchObject({ status: 200, body: '' })
	})

	test('/health/admission is gone', async () => {
		const get = await serve(readyMonitor(), null)
		expect((await get('/health/admission')).status).toBe(404)
	})
})
