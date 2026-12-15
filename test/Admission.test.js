import { afterEach, describe, expect, test } from 'bun:test'
import {
	ADMISSION_METRIC,
	cpuPercentBetween,
	createAdmissionMonitor,
	decideAdmission,
	observeAdmission,
	resolveAdmissionLevels,
	sampleLoad,
} from '../lib/Admission.js'
import {
	createHealthHandler,
	createHealthMonitor,
	HEALTH_PATHS,
	listenHealth,
} from '../lib/Health.js'

const GB = 1024 ** 3
const LEVELS = {
	maxCpuPercent: 80,
	maxMemoryPercent: 80,
	resumeMarginPercent: 10,
	intervalMs: 2000,
}

/** A file system of the given paths (anything else cannot be read). */
const files = (map) => async (path) => (path in map ? map[path] : null)
const meminfo = (totalKb, availableKb) =>
	`MemTotal:       ${totalKb} kB\nMemFree:        1 kB\nMemAvailable:   ${availableKb} kB\n`

describe('resolveAdmissionLevels', () => {
	test('80 % each by default, an option over its environment variable', () => {
		expect(resolveAdmissionLevels({}, {})).toEqual(LEVELS)
		expect(
			resolveAdmissionLevels(
				{ maxCpuPercent: 70 },
				{ ADMISSION_MAX_CPU_PERCENT: '90', ADMISSION_MAX_MEMORY_PERCENT: '60' },
			),
		).toMatchObject({ maxCpuPercent: 70, maxMemoryPercent: 60 })
	})

	test('off with `false` or both levels 0; one level 0 is only that one off', () => {
		expect(resolveAdmissionLevels(false, {})).toBeNull()
		expect(
			resolveAdmissionLevels(
				{},
				{ ADMISSION_MAX_CPU_PERCENT: '0', ADMISSION_MAX_MEMORY_PERCENT: '0' },
			),
		).toBeNull()
		expect(resolveAdmissionLevels({ maxCpuPercent: 0 }, {})).toMatchObject({
			maxCpuPercent: 0,
			maxMemoryPercent: 80,
		})
	})

	test('a level that is not a whole percentage starts nothing', () => {
		expect(() => resolveAdmissionLevels({}, { ADMISSION_MAX_MEMORY_PERCENT: '120' })).toThrow(
			/ADMISSION_MAX_MEMORY_PERCENT/,
		)
		expect(() => resolveAdmissionLevels({ maxCpuPercent: 'lots' }, {})).toThrow(TypeError)
		expect(() => resolveAdmissionLevels({ intervalMs: 0 }, {})).toThrow(/INTERVAL/)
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

describe('decideAdmission', () => {
	test('over a level is busy, naming every level that is over', () => {
		expect(decideAdmission({ cpuPercent: 95, memoryPercent: 90 }, LEVELS)).toEqual({
			status: 'busy',
			over: ['CPU 95% > 80%', 'memory 90% > 80%'],
		})
		expect(decideAdmission({ cpuPercent: 80, memoryPercent: 80 }, LEVELS).status).toBe('open')
	})

	test('busy stays busy until every level is the margin below its maximum', () => {
		const near = { cpuPercent: 20, memoryPercent: 75 }
		expect(decideAdmission(near, LEVELS, 'open').status).toBe('open')
		expect(decideAdmission(near, LEVELS, 'busy')).toEqual({
			status: 'busy',
			over: ['memory 75% > 70% (resuming)'],
		})
		expect(decideAdmission({ cpuPercent: 20, memoryPercent: 70 }, LEVELS, 'busy').status).toBe(
			'open',
		)
	})

	test('an unknown value, a level that is off or no load at all never makes it busy', () => {
		expect(decideAdmission({ cpuPercent: null, memoryPercent: 50 }, LEVELS).status).toBe('open')
		expect(
			decideAdmission({ cpuPercent: 100, memoryPercent: 10 }, { ...LEVELS, maxCpuPercent: 0 })
				.status,
		).toBe('open')
		expect(decideAdmission(null, LEVELS, 'busy').status).toBe('open')
	})
})

/** A monitor fed the given samples in turn, collecting its changes and log lines. */
function monitorOf(samples, levels = LEVELS) {
	const changes = []
	const lines = []
	let i = 0
	const admission = createAdmissionMonitor({
		levels,
		sample: async () => {
			const next = samples[Math.min(i++, samples.length - 1)]
			if (next instanceof Error) throw next
			return next
		},
		onChange: (previous, current) =>
			changes.push([previous.status, current.status, current.reason]),
		log: (line) => lines.push(line),
	})
	return { admission, changes, lines }
}
const memory = (memoryPercent, cpu = null) => ({ source: 'cgroup', memoryPercent, cpu })

describe('createAdmissionMonitor', () => {
	test('open, busy over a level, open again only below the margin', async () => {
		const { admission, changes } = monitorOf([memory(50), memory(85), memory(75), memory(65)])
		await admission.sample()
		expect(admission.state()).toMatchObject({ status: 'open', load: { memoryPercent: 50 } })
		await admission.sample()
		expect(admission.state()).toMatchObject({ status: 'busy', reason: 'memory 85% > 80%' })
		await admission.sample()
		expect(admission.state().status).toBe('busy')
		await admission.sample()
		expect(admission.state().status).toBe('open')
		expect(changes).toEqual([
			['open', 'busy', 'memory 85% > 80%'],
			['busy', 'open', undefined],
		])
	})

	test('CPU is measured between two samples', async () => {
		const { admission } = monitorOf([
			memory(10, { busy: 0, total: 0 }),
			memory(10, { busy: 900, total: 1000 }),
		])
		await admission.sample()
		expect(admission.state().load.cpuPercent).toBeNull()
		await admission.sample()
		expect(admission.state()).toMatchObject({
			status: 'busy',
			reason: 'CPU 90% > 80%',
			load: { cpuPercent: 90 },
		})
	})

	test('a load that cannot be read admits, and says so once', async () => {
		const { admission, lines } = monitorOf([null, new Error('EACCES'), null])
		await admission.sample()
		await admission.sample()
		await admission.sample()
		expect(admission.state()).toMatchObject({ status: 'open', load: null })
		expect(lines).toEqual(['admission: the load cannot be read here; calls are admitted'])
	})

	test('the state names its levels', async () => {
		const { admission } = monitorOf([memory(1)])
		await admission.sample()
		expect(admission.state().levels).toEqual({
			maxCpuPercent: 80,
			maxMemoryPercent: 80,
			resumeMarginPercent: 10,
		})
	})

	test('the gauge is 1 while open and 0 while busy', async () => {
		const { admission } = monitorOf([memory(10), memory(99)])
		let observed
		const callbacks = []
		const meter = {
			createObservableGauge: (name) => {
				expect(name).toBe(ADMISSION_METRIC)
				return { addCallback: (cb) => callbacks.push(cb), removeCallback: () => {} }
			},
		}
		observeAdmission(admission, meter)
		const read = () => callbacks[0]({ observe: (value) => (observed = value) })
		await admission.sample()
		read()
		expect(observed).toBe(1)
		await admission.sample()
		read()
		expect(observed).toBe(0)
	})
})

describe('GET /health/admission', () => {
	const servers = []
	afterEach(() => {
		for (const server of servers.splice(0)) server.close()
	})

	async function serve(monitor, admission) {
		const server = await listenHealth(createHealthHandler(monitor, undefined, admission), {
			port: 0,
			explicit: true,
		})
		servers.push(server)
		const port = server.address().port
		return async (path) => {
			const res = await fetch(`http://127.0.0.1:${port}${path}`)
			return { status: res.status, body: await res.json() }
		}
	}
	const readyMonitor = () => {
		const monitor = createHealthMonitor({ onChange: () => {} })
		monitor.start()
		return monitor
	}

	test('200 while ready and under the levels, with the load and the levels', async () => {
		const { admission } = monitorOf([memory(40)])
		await admission.sample()
		const get = await serve(readyMonitor(), admission)
		expect(await get(HEALTH_PATHS.admission)).toEqual({
			status: 200,
			body: {
				status: 'open',
				load: { cpuPercent: null, memoryPercent: 40 },
				levels: { maxCpuPercent: 80, maxMemoryPercent: 80, resumeMarginPercent: 10 },
			},
		})
	})

	test('503 while busy; readiness and liveness stay 200, so nothing restarts or rolls back', async () => {
		const { admission } = monitorOf([memory(95)])
		await admission.sample()
		const get = await serve(readyMonitor(), admission)
		const busy = await get(HEALTH_PATHS.admission)
		expect(busy.status).toBe(503)
		expect(busy.body).toMatchObject({ status: 'busy', reason: 'memory 95% > 80%' })
		expect((await get(HEALTH_PATHS.readiness)).status).toBe(200)
		expect((await get(HEALTH_PATHS.liveness)).status).toBe(200)
	})

	test('503 while not ready, whatever the load', async () => {
		const { admission } = monitorOf([memory(1)])
		await admission.sample()
		const monitor = createHealthMonitor({ onChange: () => {} })
		const get = await serve(monitor, admission)
		expect(await get(HEALTH_PATHS.admission)).toMatchObject({
			status: 503,
			body: { status: 'unavailable', reason: 'starting' },
		})
	})

	test('without admission it follows readiness', async () => {
		const get = await serve(readyMonitor(), null)
		expect(await get(HEALTH_PATHS.admission)).toEqual({ status: 200, body: { status: 'open' } })
		const notReady = await serve(createHealthMonitor({ onChange: () => {} }), null)
		expect((await notReady(HEALTH_PATHS.admission)).status).toBe(503)
	})
})
