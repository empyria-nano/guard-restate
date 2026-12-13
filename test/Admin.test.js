import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import {
	checkServiceHandler,
	startSubWorkflow,
	callSubWorkflow,
	childKey,
	CHILD_KEY_SEPARATOR,
	listServices,
	queryRestate,
	setLimitRules,
	isLimitKeyPart,
	REQUEST_TIMEOUT_MS,
	CALL_TIMEOUT_MS,
	WAIT_TIMEOUT_MS,
	deleteDeployment,
	invocationCommand,
	clearObjectState,
	service,
	listHandlers,
	submitWorkflow,
	submitWorkflowDiscovery,
	waitForInvocation,
	pollInvocation,
	getInvocationOutput,
	IngressError,
	sendMessage,
	sendMessageAsync,
	sendMessageWithDiscovery,
	sendMessageAsyncWithDiscovery,
	registerDeployment,
	shouldDeleteOnShutdown,
	parseServiceURL,
	sendMessageAsynSafe,
	defineWorkflow,
	defineService,
	defineObject,
	createRestateAdmin,
	restate,
	clients,
} from '../lib/Admin.js'

// Captured once, before anything ever mocks '@restatedev/restate-sdk-clients' — `clients`
// itself is a live binding, so reading `clients.connect` later could observe a still-active
// mock instead of the real function.
const realConnect = clients.connect

const jsonResponse = (body, ok = true, status = ok ? 200 : 500) => ({
	ok,
	status,
	statusText: ok ? 'OK' : 'Error',
	json: async () => body,
	text: async () => JSON.stringify(body),
})

let originalFetch

beforeEach(() => {
	originalFetch = globalThis.fetch
})

afterEach(() => {
	globalThis.fetch = originalFetch
})

const servicesPayload = {
	services: [
		{ name: 'MySvc', handlers: [{ name: 'run', ty: 'Workflow' }] },
		{ name: 'OtherSvc', handlers: [{ name: 'ping', ty: 'Shared' }] },
	],
}

// checkServiceHandler's cache (RESTATE_CACHE) is module-level state shared across every
// call in the process, with no way to reset it from outside — and a cache hit skips the
// expectedType check entirely. Each test below uses its own service name so they don't
// pollute each other's cache entries.
describe('checkServiceHandler', () => {
	test('resolves true when the service/handler exist', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload))
		expect(await checkServiceHandler('http://admin', 'MySvc', 'run')).toBe(true)
	})

	test('caches results — a second call for the same service does not re-fetch', async () => {
		// A fresh service name, in a payload of its own — every successful fetch replaces
		// the whole cache with that response's services, so reusing `servicesPayload` (or
		// any name it lists) here would already be cached by an earlier test.
		const fetchMock = mock(async () =>
			jsonResponse({ services: [{ name: 'CachedSvc', handlers: [{ name: 'ping' }] }] }),
		)
		globalThis.fetch = fetchMock
		await checkServiceHandler('http://admin', 'CachedSvc', 'ping')
		await checkServiceHandler('http://admin', 'CachedSvc', 'ping')
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	test('throws when the service is not registered', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload))
		await expect(checkServiceHandler('http://admin', 'NopeSvc1', 'run')).rejects.toThrow(
			restate.TerminalError,
		)
	})

	test('throws when the handler is not found on the service', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload))
		await expect(checkServiceHandler('http://admin', 'MySvc', 'nope-handler')).rejects.toThrow(
			restate.TerminalError,
		)
	})

	test('throws when the handler type does not match', async () => {
		globalThis.fetch = mock(async () => ({
			ok: true,
			json: async () => ({
				services: [{ name: 'TypedSvc', handlers: [{ name: 'run', ty: 'Workflow' }] }],
			}),
		}))
		await expect(
			checkServiceHandler('http://admin', 'TypedSvc', 'run', 'Shared'),
		).rejects.toThrow(restate.TerminalError)
	})

	test('throws when the /services fetch fails', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(checkServiceHandler('http://admin', 'UnfetchableSvc', 'run')).rejects.toThrow(
			restate.TerminalError,
		)
	})
})

describe('childKey', () => {
	test('joins parent key and node path', () => {
		expect(childKey('order-42', 'approval')).toBe('order-42:approval')
		expect(CHILD_KEY_SEPARATOR).toBe(':')
	})

	test('appends the iteration when given, including 0', () => {
		expect(childKey('order-42', 'shipment', 3)).toBe('order-42:shipment:3')
		expect(childKey('order-42', 'shipment', 0)).toBe('order-42:shipment:0')
	})

	test('nests: a grandchild key extends the child key', () => {
		expect(childKey(childKey('order-42', 'approval'), 'review', 1)).toBe(
			'order-42:approval:review:1',
		)
	})

	test('rejects empty or separator-containing segments and an empty parent', () => {
		expect(() => childKey('order-42', '')).toThrow(TypeError)
		expect(() => childKey('order-42', 'a:b')).toThrow(TypeError)
		expect(() => childKey('order-42', 'a/b')).toThrow(TypeError)
		expect(() => childKey('order-42', 'step', '')).toThrow(TypeError)
		expect(() => childKey('', 'step')).toThrow(TypeError)
	})
})

describe('startSubWorkflow / callSubWorkflow', () => {
	test("startSubWorkflow sends via ctx.genericSend to the workflow's run handler", () => {
		let sentArgs
		const ctx = { genericSend: (args) => (sentArgs = args) ?? 'handle' }
		startSubWorkflow(ctx, 'MyWorkflow', 'wf-key-1', { a: 1 })
		expect(sentArgs.service).toBe('MyWorkflow')
		expect(sentArgs.method).toBe('run')
		expect(sentArgs.key).toBe('wf-key-1')
		expect(sentArgs.parameter).toEqual({ a: 1 })
	})

	test('callSubWorkflow calls via ctx.genericCall and returns its result', async () => {
		let calledArgs
		const ctx = {
			genericCall: async (args) => {
				calledArgs = args
				return { done: true }
			},
		}
		const result = await callSubWorkflow(ctx, 'MyWorkflow', 'wf-key-2', { b: 2 })
		expect(calledArgs.service).toBe('MyWorkflow')
		expect(calledArgs.key).toBe('wf-key-2')
		expect(result).toEqual({ done: true })
	})

	// Both functions only need `ctx.genericSend`/`ctx.genericCall`, which the SDK declares on
	// the base Context interface — every handler type has it, not just a workflow's own
	// context. Named explicitly (not just "a ctx mock", like the two tests above already are)
	// to document that calling these from a plain, unkeyed `restate.service` handler — e.g. to
	// idempotently start a long-running workflow the moment that service first learns the
	// workflow's key exists — is a supported, intended use, not an incidental side effect of
	// duck typing.
	test('startSubWorkflow works from a plain (non-workflow) service context', () => {
		let sentArgs
		/** @type {import('@restatedev/restate-sdk').Context} */
		const plainServiceCtx = { genericSend: (args) => (sentArgs = args) ?? 'handle' }
		startSubWorkflow(plainServiceCtx, 'DemoWorkflow', 'CA08841DVCA26', {
			triggeredBy: 'swift-upstream-sort',
		})
		expect(sentArgs.service).toBe('DemoWorkflow')
		expect(sentArgs.method).toBe('run')
		expect(sentArgs.key).toBe('CA08841DVCA26')
	})
})

describe('listServices', () => {
	test('returns the services array', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload))
		expect(await listServices({ restateAdminURL: 'http://admin' })).toEqual(
			servicesPayload.services,
		)
	})

	test('throws on a failed fetch', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(listServices({ restateAdminURL: 'http://admin' })).rejects.toThrow(
			restate.TerminalError,
		)
	})
})

describe('queryRestate', () => {
	test('POSTs {query: sql} to /query and returns the rows', async () => {
		const rows = [{ target_service_key: 'CA0001', status: 'suspended' }]
		globalThis.fetch = mock(async (url, init) => {
			expect(String(url)).toBe('http://admin/query')
			expect(JSON.parse(init.body)).toEqual({ query: 'SELECT 1' })
			return jsonResponse({ rows })
		})
		expect(await queryRestate({ restateAdminURL: 'http://admin', sql: 'SELECT 1' })).toEqual(
			rows,
		)
	})

	test('throws a TerminalError on a failed query', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(
			queryRestate({ restateAdminURL: 'http://admin', sql: 'SELECT 1' }),
		).rejects.toThrow(restate.TerminalError)
	})
})

// A server that accepts and never answers: the call must fail at its time limit, not wait for ever.
describe('every call has a time limit', () => {
	const hanging = () =>
		mock(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal.reason))
				}),
		)

	test('the defaults: 10 s for a request, 30 s for a call that waits for its handler, 10 min to wait for a run', () => {
		expect([REQUEST_TIMEOUT_MS, CALL_TIMEOUT_MS, WAIT_TIMEOUT_MS]).toEqual([
			10_000, 30_000, 600_000,
		])
	})

	test.each([
		[
			'queryRestate',
			() => queryRestate({ restateAdminURL: 'http://admin', sql: 'SELECT 1', timeoutMs: 20 }),
		],
		['listServices', () => listServices({ restateAdminURL: 'http://admin', timeoutMs: 20 })],
		[
			'getInvocationOutput',
			() =>
				getInvocationOutput({
					restateURL: 'http://ingress',
					invocationId: 'inv_1',
					timeoutMs: 20,
				}),
		],
		[
			'sendMessage',
			() =>
				sendMessage({
					restateURL: 'http://ingress',
					name: 'S',
					message: 'm',
					payload: {},
					timeoutMs: 20,
				}),
		],
		[
			'waitForInvocation',
			() =>
				waitForInvocation({
					restateURL: 'http://ingress',
					invocationId: 'inv_1',
					timeoutMs: 20,
				}),
		],
	])('%s fails when the server does not answer in time', async (_name, call) => {
		globalThis.fetch = hanging()
		const started = Date.now()
		await expect(call()).rejects.toMatchObject({ name: 'TimeoutError' })
		expect(Date.now() - started).toBeLessThan(2_000)
	})

	test('without timeoutMs a call still carries a signal: the default', async () => {
		let signal
		globalThis.fetch = mock(
			async (_url, init) => ((signal = init.signal), jsonResponse({ rows: [] })),
		)
		await queryRestate({ restateAdminURL: 'http://admin', sql: 'SELECT 1' })
		expect(signal).toBeInstanceOf(AbortSignal)
		expect(signal.aborted).toBe(false)
	})

	test('polling gives up at its deadline, each look with a time limit of its own', async () => {
		const signals = []
		globalThis.fetch = mock(
			async (_url, init) => (signals.push(init.signal), new Response('', { status: 470 })),
		)
		await expect(
			pollInvocation({
				restateURL: 'http://ingress',
				invocationId: 'inv_1',
				intervalMs: 5,
				timeoutMs: 30,
			}),
		).rejects.toThrow('did not end within 30 ms')
		expect(signals.length).toBeGreaterThan(0)
		expect(signals.every((sig) => sig instanceof AbortSignal)).toBe(true)
	})
})

describe('setLimitRules', () => {
	test('PUTs the rules to /limits/rules as Restate takes them, and answers what it stored', async () => {
		const stored = [{ pattern: 'agents', limits: { concurrency: 4 }, version: 1 }]
		globalThis.fetch = mock(async (url, init) => {
			expect(String(url)).toBe('http://admin/limits/rules')
			expect(init.method).toBe('PUT')
			expect(JSON.parse(init.body)).toEqual([
				{ pattern: 'agents', limits: { concurrency: 4 }, description: 'all agents' },
				{ pattern: 'agents/*', limits: { concurrency: 1 } },
				{ pattern: 'tools/*/x', limits: { concurrency: null } },
			])
			return jsonResponse(stored)
		})
		expect(
			await setLimitRules({
				restateAdminURL: 'http://admin',
				rules: [
					{ pattern: 'agents', concurrency: 4, description: 'all agents' },
					{ pattern: 'agents/*', concurrency: 1 },
					{ pattern: 'tools/*/x', concurrency: null },
				],
			}),
		).toEqual(stored)
	})

	test('refuses a pattern or a limit Restate would not take, before calling it', async () => {
		globalThis.fetch = mock(async () => jsonResponse([]))
		for (const rules of [
			[],
			[{ pattern: 'a/b/c/d', concurrency: 1 }],
			[{ pattern: 'bad key', concurrency: 1 }],
			[{ pattern: '', concurrency: 1 }],
			[{ pattern: 'agents', concurrency: 0 }],
			[{ pattern: 'agents', concurrency: 1.5 }],
		])
			await expect(setLimitRules({ restateAdminURL: 'http://admin', rules })).rejects.toThrow(
				TypeError,
			)
		expect(globalThis.fetch).not.toHaveBeenCalled()
	})

	test('a refusal from Restate is a TerminalError', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(
			setLimitRules({
				restateAdminURL: 'http://admin',
				rules: [{ pattern: 'a', concurrency: 1 }],
			}),
		).rejects.toThrow(restate.TerminalError)
	})
})

describe('isLimitKeyPart', () => {
	test('what Restate takes as a scope or a level of a limit key', () => {
		for (const ok of ['repo', 'a.b_c-1', 'x'.repeat(36)]) expect(isLimitKeyPart(ok)).toBe(true)
		for (const bad of ['', '*', 'a b', 'a/b', 'x'.repeat(37), 'ü', null, 7])
			expect(isLimitKeyPart(bad)).toBe(false)
	})
})

describe('invocationCommand', () => {
	test('PATCHes /invocations/{id}/{command} and answers done', async () => {
		globalThis.fetch = mock(async (url, init) => {
			expect(url).toBe('http://admin/invocations/inv_1/cancel')
			expect(init.method).toBe('PATCH')
			return jsonResponse({}, true, 202)
		})
		expect(
			await invocationCommand({
				restateAdminURL: 'http://admin',
				invocationId: 'inv_1',
				command: 'cancel',
			}),
		).toBe('done')
	})

	test('an unknown invocation is missing', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 404))
		expect(
			await invocationCommand({
				restateAdminURL: 'http://admin',
				invocationId: 'inv_1',
				command: 'kill',
			}),
		).toBe('missing')
	})

	test('409 means completed for cancel/kill and running for purge', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 409))
		const ask = (command) =>
			invocationCommand({ restateAdminURL: 'http://admin', invocationId: 'inv_1', command })
		expect(await ask('cancel')).toBe('completed')
		expect(await ask('kill')).toBe('completed')
		expect(await ask('purge')).toBe('running')
	})

	test('throws on other failures and on an unknown command', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 503))
		await expect(
			invocationCommand({
				restateAdminURL: 'http://admin',
				invocationId: 'inv_1',
				command: 'purge',
			}),
		).rejects.toThrow(restate.TerminalError)
		await expect(
			invocationCommand({
				restateAdminURL: 'http://admin',
				invocationId: 'inv_1',
				command: 'pause',
			}),
		).rejects.toThrow(TypeError)
	})
})

describe('clearObjectState', () => {
	test('POSTs an empty new_state for the key', async () => {
		globalThis.fetch = mock(async (url, init) => {
			expect(url).toBe('http://admin/services/AgentQueue/state')
			expect(JSON.parse(init.body)).toEqual({ object_key: 'k1', new_state: {} })
			return jsonResponse({}, true, 202)
		})
		await expect(
			clearObjectState({ restateAdminURL: 'http://admin', service: 'AgentQueue', key: 'k1' }),
		).resolves.toBeUndefined()
	})

	test('throws on failure', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 404))
		await expect(
			clearObjectState({ restateAdminURL: 'http://admin', service: 'Nope', key: 'k1' }),
		).rejects.toThrow(restate.TerminalError)
	})
})

describe('deleteDeployment', () => {
	test('resolves on success', async () => {
		globalThis.fetch = mock(async () => jsonResponse({}))
		await expect(deleteDeployment('http://admin', 'dep-1')).resolves.toBeUndefined()
	})

	test('treats an unknown deployment (404) as already deleted', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 404))
		await expect(deleteDeployment('http://admin', 'dep-1')).resolves.toBeUndefined()
	})

	test('throws on failure', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(deleteDeployment('http://admin', 'dep-1')).rejects.toThrow(
			restate.TerminalError,
		)
	})
})

describe('service / listHandlers', () => {
	test('service returns the service metadata', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload.services[0]))
		expect(await service({ restateAdminURL: 'http://admin', name: 'MySvc' })).toEqual(
			servicesPayload.services[0],
		)
	})

	test('service throws a 404-specific error', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 404))
		await expect(service({ restateAdminURL: 'http://admin', name: 'Nope' })).rejects.toThrow(
			restate.TerminalError,
		)
	})

	test('service throws a generic error for non-404 failures', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false, 500))
		await expect(service({ restateAdminURL: 'http://admin', name: 'Nope' })).rejects.toThrow(
			restate.TerminalError,
		)
	})

	test('listHandlers delegates to service and returns its handlers', async () => {
		globalThis.fetch = mock(async () => jsonResponse(servicesPayload.services[0]))
		expect(await listHandlers({ restateAdminURL: 'http://admin', name: 'MySvc' })).toEqual(
			servicesPayload.services[0].handlers,
		)
	})
})

describe('submitWorkflow', () => {
	test('returns the submission on Accepted', async () => {
		globalThis.fetch = mock(async () =>
			jsonResponse({ invocationId: 'inv-1', status: 'Accepted' }),
		)
		const result = await submitWorkflow({
			restateURL: 'http://ingress',
			name: 'Wf',
			payload: {},
		})
		expect(result).toEqual({ invocationId: 'inv-1', status: 'Accepted' })
	})

	test('throws on an unexpected status', async () => {
		globalThis.fetch = mock(async () =>
			jsonResponse({ invocationId: 'inv-1', status: 'Weird' }),
		)
		await expect(
			submitWorkflow({ restateURL: 'http://ingress', name: 'Wf', payload: {} }),
		).rejects.toThrow()
	})

	test('throws when the request fails', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(
			submitWorkflow({ restateURL: 'http://ingress', name: 'Wf', payload: {} }),
		).rejects.toThrow()
	})
})

describe('submitWorkflowDiscovery', () => {
	test('validates the handler exists before submitting', async () => {
		globalThis.fetch = mock(async (url) => {
			if (String(url).endsWith('/services')) return jsonResponse(servicesPayload)
			return jsonResponse({ invocationId: 'inv-1', status: 'Accepted' })
		})
		const submit = submitWorkflowDiscovery({ restateAdminURL: 'http://admin' })
		const result = await submit({ restateURL: 'http://ingress', name: 'MySvc', payload: {} })
		expect(result.status).toBe('Accepted')
	})
})

describe('getInvocationOutput', () => {
	const look = (response) => {
		globalThis.fetch = mock(async () => response)
		return getInvocationOutput({ restateURL: 'http://ingress', invocationId: 'inv-1' })
	}

	test('done: returns the output', async () => {
		expect(await look(jsonResponse({ a: 1 }))).toEqual({ state: 'done', output: { a: 1 } })
	})

	test('running: 470 means no result yet', async () => {
		expect(await look(jsonResponse(null, false, 470))).toEqual({ state: 'running' })
	})

	test('failed: an error of the invocation itself', async () => {
		const body = { code: 404, message: 'no such skill', source: 'invocation' }
		expect(await look(jsonResponse(body, false, 404))).toEqual({
			state: 'failed',
			code: 404,
			message: 'no such skill',
		})
	})

	test('unknown: the ingress does not know the invocation', async () => {
		expect(await look(jsonResponse({ message: 'x', source: 'ingress' }, false, 400))).toEqual({
			state: 'unknown',
		})
	})

	test('anything else is an error', async () => {
		await expect(look(jsonResponse(null, false, 503))).rejects.toThrow('503')
	})
})

describe('waitForInvocation / pollInvocation', () => {
	test('waitForInvocation returns the attach result', async () => {
		globalThis.fetch = mock(async () => jsonResponse({ done: true }))
		expect(
			await waitForInvocation({ restateURL: 'http://ingress', invocationId: 'inv-1' }),
		).toEqual({ done: true })
	})

	test('waitForInvocation throws on failure', async () => {
		globalThis.fetch = mock(async () => jsonResponse(null, false))
		await expect(
			waitForInvocation({ restateURL: 'http://ingress', invocationId: 'inv-1' }),
		).rejects.toThrow()
	})

	test('pollInvocation retries on 470 then returns the output', async () => {
		let calls = 0
		globalThis.fetch = mock(async () => {
			calls++
			if (calls < 3) return { ok: false, status: 470 }
			return jsonResponse({ result: 42 })
		})
		const result = await pollInvocation({
			restateURL: 'http://ingress',
			invocationId: 'inv-1',
			intervalMs: 1,
		})
		expect(result).toEqual({ result: 42 })
		expect(calls).toBe(3)
	})

	test('pollInvocation throws on an unexpected status', async () => {
		globalThis.fetch = mock(async () => ({ ok: false, status: 500 }))
		await expect(
			pollInvocation({ restateURL: 'http://ingress', invocationId: 'inv-1', intervalMs: 1 }),
		).rejects.toThrow()
	})
})

describe('sendMessage / sendMessageAsync', () => {
	test('sendMessage returns the parsed JSON body', async () => {
		globalThis.fetch = mock(async () => ({ ok: true, text: async () => '{"a":1}' }))
		const result = await sendMessage({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
		})
		expect(result).toEqual({ a: 1 })
	})

	test('sendMessage returns undefined for an empty response body', async () => {
		globalThis.fetch = mock(async () => ({ ok: true, text: async () => '' }))
		const result = await sendMessage({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
		})
		expect(result).toBeUndefined()
	})

	test('sendMessage throws on failure', async () => {
		globalThis.fetch = mock(async () => ({ ok: false, status: 500, statusText: 'err' }))
		await expect(
			sendMessage({ restateURL: 'http://ingress', name: 'Svc', message: 'do', payload: {} }),
		).rejects.toThrow()
	})

	test('a refusal carries the status and the handler’s message', async () => {
		globalThis.fetch = mock(async () => ({
			ok: false,
			status: 409,
			statusText: 'Conflict',
			text: async () => JSON.stringify({ message: 'A card with the id x already exists.' }),
		}))
		const error = await sendMessage({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
		}).catch((e) => e)
		expect(error).toBeInstanceOf(IngressError)
		expect(error.status).toBe(409)
		expect(error.reason).toBe('A card with the id x already exists.')
		expect(error.message).toBe(
			"Failed to send 'Svc/do': 409 A card with the id x already exists.",
		)
	})

	test('a refusal without a JSON body keeps the status text', async () => {
		globalThis.fetch = mock(async () => ({
			ok: false,
			status: 502,
			statusText: 'Bad Gateway',
			text: async () => '<html>',
		}))
		const error = await sendMessageAsync({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
		}).catch((e) => e)
		expect(error.status).toBe(502)
		expect(error.reason).toBe('Bad Gateway')
	})

	test('the caller’s headers are sent, but never replace JSON or the idempotency key', async () => {
		const seen = []
		globalThis.fetch = mock(async (url, init) => {
			seen.push(init.headers)
			return { ok: true, text: async () => '' }
		})
		await sendMessage({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
			idempotencyKey: 'k',
			headers: { 'x-caller': 'me', 'Content-Type': 'text/plain', 'idempotency-key': 'other' },
		})
		expect(seen[0]['x-caller']).toBe('me')
		expect(seen[0]['Content-Type']).toBe('application/json')
		expect(seen[0]['idempotency-key']).toBe('k')
	})

	test('sendMessageAsync returns the submission on Accepted', async () => {
		globalThis.fetch = mock(async () =>
			jsonResponse({ invocationId: 'inv-2', status: 'Accepted' }),
		)
		const result = await sendMessageAsync({
			restateURL: 'http://ingress',
			name: 'Svc',
			message: 'do',
			payload: {},
		})
		expect(result.invocationId).toBe('inv-2')
	})

	test('sendMessageAsync throws on failure', async () => {
		globalThis.fetch = mock(async () => ({ ok: false, status: 500, statusText: 'err' }))
		await expect(
			sendMessageAsync({
				restateURL: 'http://ingress',
				name: 'Svc',
				message: 'do',
				payload: {},
			}),
		).rejects.toThrow()
	})

	test('sendMessageAsync throws on an unexpected status', async () => {
		globalThis.fetch = mock(async () =>
			jsonResponse({ invocationId: 'inv-2', status: 'Weird' }),
		)
		await expect(
			sendMessageAsync({
				restateURL: 'http://ingress',
				name: 'Svc',
				message: 'do',
				payload: {},
			}),
		).rejects.toThrow()
	})

	test('sends the idempotency-key header only when idempotencyKey is given', async () => {
		const seen = []
		globalThis.fetch = mock(async (url, init) => {
			seen.push(init.headers)
			return String(url).endsWith('/send')
				? jsonResponse({ invocationId: 'inv-3', status: 'PreviouslyAccepted' })
				: { ok: true, text: async () => '' }
		})
		const base = { restateURL: 'http://ingress', name: 'Svc', message: 'do', payload: {} }
		await sendMessage({ ...base, idempotencyKey: 'req-1' })
		await sendMessageAsync({ ...base, idempotencyKey: 'req-2' })
		await sendMessage(base)
		expect(seen[0]['idempotency-key']).toBe('req-1')
		expect(seen[1]['idempotency-key']).toBe('req-2')
		expect(seen[2]).not.toHaveProperty('idempotency-key')
	})

	test('sendMessageWithDiscovery / sendMessageAsyncWithDiscovery validate first', async () => {
		globalThis.fetch = mock(async (url) => {
			if (String(url).endsWith('/services')) return jsonResponse(servicesPayload)
			return { ok: true, text: async () => '' }
		})
		const send = sendMessageWithDiscovery({ restateAdminURL: 'http://admin' })
		await expect(
			send({ restateURL: 'http://ingress', name: 'MySvc', message: 'run', payload: {} }),
		).resolves.toBeUndefined()

		globalThis.fetch = mock(async (url) => {
			if (String(url).endsWith('/services')) return jsonResponse(servicesPayload)
			return jsonResponse({ invocationId: 'x', status: 'Accepted' })
		})
		const sendAsync = sendMessageAsyncWithDiscovery({ restateAdminURL: 'http://admin' })
		const result = await sendAsync({
			restateURL: 'http://ingress',
			name: 'MySvc',
			message: 'run',
			payload: {},
		})
		expect(result.status).toBe('Accepted')
	})
})

describe('registerDeployment', () => {
	test('returns the registration result on success', async () => {
		globalThis.fetch = mock(async () =>
			jsonResponse({ id: 'dep-1', services: [{ name: 'X' }] }),
		)
		const result = await registerDeployment({
			restateAdminURL: 'http://admin',
			serviceURL: 'http://svc',
		})
		expect(result.id).toBe('dep-1')
	})

	test('throws with the response body on failure', async () => {
		globalThis.fetch = mock(async () => ({
			ok: false,
			status: 400,
			text: async () => 'bad uri',
		}))
		await expect(
			registerDeployment({ restateAdminURL: 'http://admin', serviceURL: 'http://svc' }),
		).rejects.toThrow(/bad uri/)
	})

	test('sends force: null by default and force: true when asked, to the deployments endpoint', async () => {
		const sent = []
		globalThis.fetch = mock(async (url, init) => {
			sent.push({ url, body: JSON.parse(init.body) })
			return jsonResponse({ id: 'dep-1', services: [] })
		})
		await registerDeployment({ restateAdminURL: 'http://admin', serviceURL: 'http://svc:9080' })
		await registerDeployment({
			restateAdminURL: 'http://admin',
			serviceURL: 'http://svc:9080',
			force: true,
		})
		expect(sent).toEqual([
			{ url: 'http://admin/deployments', body: { uri: 'http://svc:9080', force: null } },
			{ url: 'http://admin/deployments', body: { uri: 'http://svc:9080', force: true } },
		])
	})
})

describe('parseServiceURL', () => {
	test('returns the URL unchanged with the port it carries', () => {
		expect(parseServiceURL('http://agent-service:9080')).toEqual({
			serviceURL: 'http://agent-service:9080',
			port: 9080,
		})
		expect(parseServiceURL('https://svc.example.com:9443/base')).toEqual({
			serviceURL: 'https://svc.example.com:9443/base',
			port: 9443,
		})
	})

	test('requires a serviceURL', () => {
		expect(() => parseServiceURL(undefined)).toThrow(/needs `serviceURL`/)
		expect(() => parseServiceURL('')).toThrow(/needs `serviceURL`/)
	})

	test('rejects a URL without a scheme or with a non-http scheme', () => {
		expect(() => parseServiceURL('agent-service:9080')).toThrow(/http/)
		expect(() => parseServiceURL('not a url')).toThrow(/complete URL/)
		expect(() => parseServiceURL('ftp://svc:21')).toThrow(/http or https/)
	})

	test("uses the scheme's default port when the URL has none or states it", () => {
		expect(parseServiceURL('https://svc.example.com').port).toBe(443)
		expect(parseServiceURL('https://svc.example.com:443').port).toBe(443)
		expect(parseServiceURL('http://svc').port).toBe(80)
		expect(parseServiceURL('http://svc:80').port).toBe(80)
	})
})

describe('shouldDeleteOnShutdown', () => {
	test('deletes a registered deployment by default', () => {
		expect(shouldDeleteOnShutdown({ deploymentId: 'dep-1' })).toBe(true)
	})

	test('keeps it when asked, so invocations in flight can resume after a restart', () => {
		expect(
			shouldDeleteOnShutdown({ deploymentId: 'dep-1', keepDeploymentOnShutdown: true }),
		).toBe(false)
	})

	test('never deletes without a real deployment', () => {
		for (const deploymentId of [undefined, '']) {
			expect(shouldDeleteOnShutdown({ deploymentId })).toBe(false)
		}
	})
})

// `clients` is a live ESM namespace binding (read-only — Object.assign/property
// reassignment throws), so swapping its `connect` implementation needs mock.module
// against the underlying package rather than patching the imported namespace object.
describe('sendMessageAsynSafe', () => {
	afterEach(() => {
		mock.module('@restatedev/restate-sdk-clients', () => ({ ...clients, connect: realConnect }))
	})

	test('throws a TerminalError when the CallerService does not respond within the timeout', async () => {
		const fakeClient = { dispatch: () => new Promise(() => {}) } // never resolves
		mock.module('@restatedev/restate-sdk-clients', () => ({
			...clients,
			connect: () => ({ serviceClient: () => fakeClient }),
		}))

		await expect(
			sendMessageAsynSafe({
				restateURL: 'http://ingress',
				callerParams: { name: 'Svc', handler: 'do', payload: {} },
				timeout: 10,
			}),
		).rejects.toThrow(restate.TerminalError)
	})

	test('resolves with the invocation ID when the CallerService responds in time', async () => {
		const fakeClient = { dispatch: async () => 'inv-3' }
		mock.module('@restatedev/restate-sdk-clients', () => ({
			...clients,
			connect: () => ({ serviceClient: () => fakeClient }),
		}))

		const result = await sendMessageAsynSafe({
			restateURL: 'http://ingress',
			callerParams: { name: 'Svc', handler: 'do', payload: {} },
			timeout: 1000,
		})
		expect(result).toBe('inv-3')
	})
})

// setupRestate is intentionally not covered here: it binds real HTTP/2 + health-check
// ports, installs process-wide SIGTERM/SIGINT handlers, and its returned `forceClose`
// calls `process.exit()` — none of which are safe to exercise in-process in a test run.
// deleteDeployment/registerDeployment (which it composes) are covered above.

describe('defineWorkflow / defineService / defineObject', () => {
	test('make the underlying restate.* definitions', () => {
		const wf = defineWorkflow({ name: 'Wf', handlers: { run: async () => {} } })
		expect(wf.name).toBe('Wf')

		const svc = defineService({ name: 'Svc', handlers: { do: async () => {} } })
		expect(svc.name).toBe('Svc')

		const obj = defineObject({ name: 'Obj', handlers: { do: async () => {} } })
		expect(obj.name).toBe('Obj')
	})
})

describe('createRestateAdmin', () => {
	test('binds restateAdminURL/restateURL across its methods', async () => {
		globalThis.fetch = mock(async (url) => {
			expect(String(url)).toContain('http://admin')
			return jsonResponse(servicesPayload)
		})
		const admin = createRestateAdmin({
			restateAdminURL: 'http://admin',
			restateURL: 'http://ingress',
		})
		expect(await admin.listServices()).toEqual(servicesPayload.services)
	})

	test('query() binds restateAdminURL and forwards the raw SQL', async () => {
		const rows = [{ status: 'completed' }]
		globalThis.fetch = mock(async (url, init) => {
			expect(String(url)).toBe('http://admin/query')
			expect(JSON.parse(init.body)).toEqual({ query: 'SELECT status FROM sys_invocation' })
			return jsonResponse({ rows })
		})
		const admin = createRestateAdmin({
			restateAdminURL: 'http://admin',
			restateURL: 'http://ingress',
		})
		expect(await admin.query('SELECT status FROM sys_invocation')).toEqual(rows)
	})
	test('sendMessage/sendMessageAsync forward idempotencyKey', async () => {
		const seen = []
		globalThis.fetch = mock(async (url, init) => {
			seen.push(init.headers['idempotency-key'])
			return jsonResponse({ invocationId: 'inv-4', status: 'Accepted' })
		})
		const admin = createRestateAdmin({
			restateAdminURL: 'http://admin',
			restateURL: 'http://ingress',
		})
		const msg = { name: 'Svc', message: 'do', payload: {} }
		await admin.sendMessage({ ...msg, idempotencyKey: 'a' })
		await admin.sendMessageAsync({ ...msg, idempotencyKey: 'b' })
		expect(seen).toEqual(['a', 'b'])
	})
})
