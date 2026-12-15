import { randomUUID } from 'node:crypto'
import http2 from 'node:http2'
import { setTimeout as sleep } from 'timers/promises'

import * as restate from '@restatedev/restate-sdk'
import * as clients from '@restatedev/restate-sdk-clients'

export { restate, clients }

import { CallerServiceDef } from './Caller.js'
import {
	createHealthHandler,
	createHealthMonitor,
	listenHealth,
	observeHealth,
	resolveHealthPort,
} from './Health.js'
import { createAdmissionMonitor, observeAdmission, resolveAdmissionLevels } from './Admission.js'
import { endpointOptions, withPrivate } from './Security.js'
import { flushTelemetry, reportCrashes, startTelemetry, withTracing } from './Telemetry.js'
import { handlerContract, isGenerator } from './Validation.js'

/**
 * A subset of the OpenAPI-generated `Components['schemas']` shapes (see
 * `../admin.types.ts`, regenerated via `../generateTypes.sh`) covering just the
 * fields this module actually reads. Not consumed at runtime — for editor hover only.
 * @typedef {Object} HandlerMetadata
 * @property {string} name
 * @property {'Exclusive'|'Shared'|'Workflow'} [ty]
 * @typedef {Object} ServiceMetadata
 * @property {string} name
 * @property {HandlerMetadata[]} handlers
 * @property {string} [ty]
 * @property {string} [deployment_id]
 * @typedef {Object} ServicesResponse
 * @property {ServiceMetadata[]} services
 * @typedef {Object} RegisterDeploymentRequest
 * @property {string} uri
 * @property {boolean|null} force
 * @typedef {Object} RegisterDeploymentResponse
 * @property {string} id
 * @property {{name: string}[]} services
 */

export const OK = 'OK'

/** @type {Record<string, string[]>} */
let RESTATE_CACHE = {}

/**
 * Error codes
 */
export const ERROR_VALIDATION = 52000
export const ERROR_INVOCATION = 52001
export const ERROR_INFRASTRUCTURE = 52002
export const ERROR_ARCHITECTURE = 52003

/**
 * Cap of retrying strategy's delay
 */
export const DELAY_CAP = 30_000

/**
 * Every call to Restate has a time limit, so a call that hangs (a server that accepts and never answers) fails instead of
 * waiting for ever. Inside a handler that failure is an ordinary error, which Restate retries. Each function takes `timeoutMs`
 * to change it.
 * - `REQUEST_TIMEOUT_MS`: the admin API, a one-way send, reading an invocation's output.
 * - `CALL_TIMEOUT_MS`: a call that waits for its handler's answer (`sendMessage`), and registering a deployment (Restate calls
 *   the service back to discover it).
 * - `WAIT_TIMEOUT_MS`: waiting for an invocation to end (`waitForInvocation`, `pollInvocation`).
 */
export const REQUEST_TIMEOUT_MS = 10_000
export const CALL_TIMEOUT_MS = 30_000
export const WAIT_TIMEOUT_MS = 10 * 60_000

/**
 * Check if service and handler exist in Restate
 * @param {string} restateAdminURL
 * @param {string} serviceName
 * @param {string} handlerName
 * @param {'Exclusive'|'Shared'|'Workflow'} [expectedType]
 * @returns {Promise<boolean>}
 * @throws {RestateError} If service or handler not found
 */
export async function checkServiceHandler(
	restateAdminURL,
	serviceName,
	handlerName,
	expectedType,
	{ timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
	if (RESTATE_CACHE?.[serviceName]?.includes(handlerName)) return true

	const response = await fetch(`${restateAdminURL}/services`, {
		signal: AbortSignal.timeout(timeoutMs),
	})

	if (!response.ok) {
		throw new restate.TerminalError(
			`Failed to fetch services: ${response.status} ${response.statusText}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}

	/** @type {ServicesResponse} */
	const data = await response.json()

	/** @type {Record<string, string[]>} */
	const _RESTATE_CACHE = {}
	for (const _service of data.services) {
		_RESTATE_CACHE[_service.name] = _service.handlers.map((h) => h.name)
	}
	RESTATE_CACHE = _RESTATE_CACHE

	const service = data.services.find((s) => s.name === serviceName)

	if (!service) {
		throw new restate.TerminalError(`Service '${serviceName}' not registered in Restate`, {
			errorCode: ERROR_ARCHITECTURE,
		})
	}

	const handler = service.handlers.find((h) => h.name === handlerName)

	if (!handler) {
		throw new restate.TerminalError(
			`Handler '${handlerName}' not found in service '${serviceName}'`,
			{ errorCode: ERROR_ARCHITECTURE },
		)
	}

	if (expectedType && handler.ty !== expectedType) {
		throw new restate.TerminalError(
			`Handler '${handlerName}' is '${handler.ty}', expected '${expectedType}'`,
			{ errorCode: ERROR_ARCHITECTURE },
		)
	}

	return true
}

/**
 * List all registered services
 * @param {{restateAdminURL: string}} params
 * @returns {Promise<ServiceMetadata[]>}
 */
export async function listServices({ restateAdminURL, timeoutMs = REQUEST_TIMEOUT_MS }) {
	const response = await fetch(`${restateAdminURL}/services`, {
		signal: AbortSignal.timeout(timeoutMs),
	})
	if (!response.ok) {
		throw new restate.TerminalError(
			`Failed to fetch services: ${response.status} ${response.statusText}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
	/** @type {ServicesResponse} */
	const data = await response.json()
	return data.services // Array of { name, handlers, ty, deployment_id, ... }
}

/**
 * Runs a raw SQL query against Restate's own introspection API (`POST {adminURL}/query`) — the
 * `sys_invocation`/`state`/`sys_promise`/... tables Restate exposes specifically so operators
 * and tooling can inspect what's running without an official client for it (see this file's own
 * "No official Admin API client" header note — same "fetch the REST endpoint directly" posture
 * as every other function here; this is simply the one REST endpoint none of them touch yet).
 * The endpoint takes a single JSON string, no parameter binding — build `sql` with any
 * caller-supplied values already escaped (single quotes doubled) before calling this.
 * @param {{restateAdminURL: string, sql: string}} params
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function queryRestate({ restateAdminURL, sql, timeoutMs = REQUEST_TIMEOUT_MS }) {
	const response = await fetch(`${restateAdminURL}/query`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify({ query: sql }),
	})
	if (!response.ok) {
		const body = await response.text().catch(() => '')
		throw new restate.TerminalError(
			`Restate SQL query failed: ${response.status} ${response.statusText} — ${body.slice(0, 500)}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
	/** @type {{rows: Record<string, unknown>[]}} */
	const { rows } = await response.json()
	return rows
}

/** What a limit rule's pattern and key levels may hold (Restate's own rule for scopes and limit keys). */
const LIMIT_PART = /^(\*|[a-zA-Z0-9_.-]{1,36})$/

/**
 * Sets concurrency limits in Restate's rule book (flow control, `PUT {adminURL}/limits/rules`): each rule pairs a pattern
 * (`scope`, `scope/l1` or `scope/l1/l2`, each part a value or `*`) with the most invocations of it that may run at once. An
 * upsert, and atomic: the same rules again change nothing, so it is safe on every start. A limit applies per scope, never
 * across scopes, `*` included. Only invocations sent through a scope (and a limit key, for the `l1`/`l2` levels) count.
 *
 * Restate counts an invocation as running until it **suspends**: one that waits (an awakeable, a sleep, a call) is suspended
 * after the service's `inactivityTimeout` (1 minute by default) and gives its slot up. A service whose waiting invocations must
 * keep their slot needs an `inactivityTimeout` longer than its longest wait.
 * @param {{restateAdminURL: string, rules: Array<{pattern: string, concurrency: number | null, description?: string}>}} params
 *   `concurrency: null` means no limit
 * @returns {Promise<Array<{pattern: string, limits: {concurrency?: number | null}, version: number}>>} the rules as stored
 * @throws {TypeError} when a pattern or a limit is not one Restate takes
 * @throws {restate.TerminalError} when Restate refuses the rules
 */
export async function setLimitRules({ restateAdminURL, rules, timeoutMs = REQUEST_TIMEOUT_MS }) {
	if (!Array.isArray(rules) || rules.length === 0)
		throw new TypeError('setLimitRules needs at least one rule')
	const body = rules.map(({ pattern, concurrency, description }) => {
		const parts = typeof pattern === 'string' ? pattern.split('/') : []
		if (parts.length < 1 || parts.length > 3 || !parts.every((part) => LIMIT_PART.test(part)))
			throw new TypeError(
				`setLimitRules: "${pattern}" is not a limit pattern (scope[/l1[/l2]])`,
			)
		if (concurrency !== null && !(Number.isInteger(concurrency) && concurrency >= 1))
			throw new TypeError(
				`setLimitRules: the concurrency of "${pattern}" must be a whole number of 1 or more, or null`,
			)
		return { pattern, limits: { concurrency }, ...(description ? { description } : {}) }
	})
	const response = await fetch(`${restateAdminURL}/limits/rules`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'PUT',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify(body),
	})
	if (!response.ok) {
		const text = await response.text().catch(() => '')
		throw new restate.TerminalError(
			`Restate refused the limit rules: ${response.status} ${response.statusText} — ${text.slice(0, 500)}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
	return response.json()
}

/**
 * The parts of a limit key (or a scope) that Restate accepts as they are: `[a-zA-Z0-9_.-]`, 1 to 36 characters.
 * @param {unknown} value
 * @returns {boolean}
 */
export const isLimitKeyPart = (value) =>
	typeof value === 'string' && LIMIT_PART.test(value) && value !== '*'

/**
 * Force-deletes a deployment from Restate, draining any in-flight invocations. A deployment Restate no
 * longer knows (404) counts as deleted: the goal is that it is gone, so the call is safe to repeat.
 * @param {string} restateAdminURL
 * @param {string} deploymentId
 * @returns {Promise<void>}
 */
export async function deleteDeployment(
	restateAdminURL,
	deploymentId,
	{ timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
	const response = await fetch(`${restateAdminURL}/deployments/${deploymentId}?force=true`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'DELETE',
	})
	if (!response.ok && response.status !== 404) {
		throw new restate.TerminalError(
			`Failed to delete deployment: ${response.status} ${response.statusText}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
}

/** What the admin API can do to one invocation (`PATCH /invocations/{id}/{command}`). */
export const INVOCATION_COMMANDS = ['cancel', 'kill', 'purge']

/**
 * Cancels, kills or purges one invocation through the admin API. `cancel` lets the handler run its compensation (the
 * SDK raises a `CancelledError`), `kill` stops it at once with no cleanup, and `purge` makes Restate forget an
 * invocation that has completed (its journal, its result and its idempotency key).
 *
 * The answer says where the invocation stands instead of throwing for the cases a bulk caller expects:
 * - `done`: the command was taken (200 or 202; a cancel is processed asynchronously);
 * - `missing`: Restate does not know the invocation (404), e.g. it was purged already;
 * - `completed`: a cancel or kill came too late, the invocation already ended (409);
 * - `running`: a purge came too early, the invocation has not completed yet (409).
 * Any other answer throws a TerminalError.
 * @param {{restateAdminURL: string, invocationId: string, command: 'cancel'|'kill'|'purge'}} params
 * @returns {Promise<'done'|'missing'|'completed'|'running'>}
 */
export async function invocationCommand({
	restateAdminURL,
	invocationId,
	command,
	timeoutMs = REQUEST_TIMEOUT_MS,
}) {
	if (!INVOCATION_COMMANDS.includes(command))
		throw new TypeError(`invocationCommand: unknown command '${command}'`)
	if (typeof invocationId !== 'string' || !invocationId)
		throw new TypeError('invocationCommand: invocationId must be a non-empty string')
	const response = await fetch(
		`${restateAdminURL}/invocations/${encodeURIComponent(invocationId)}/${command}`,
		{ method: 'PATCH', signal: AbortSignal.timeout(timeoutMs) },
	)
	if (response.ok) return 'done'
	if (response.status === 404) return 'missing'
	if (response.status === 409) return command === 'purge' ? 'running' : 'completed'
	const body = await response.text().catch(() => '')
	throw new restate.TerminalError(
		`Failed to ${command} invocation ${invocationId}: ${response.status} ${response.statusText} — ${body.slice(0, 500)}`,
		{ errorCode: ERROR_INFRASTRUCTURE },
	)
}

/**
 * Replaces the whole state of one virtual object key with nothing, through the admin API
 * (`POST /services/{service}/state` with an empty `new_state`). Restate applies it asynchronously (202). Use it when
 * no handler of that key is running, or the change races with it.
 * @param {{restateAdminURL: string, service: string, key: string}} params
 * @returns {Promise<void>}
 */
export async function clearObjectState({
	restateAdminURL,
	service,
	key,
	timeoutMs = REQUEST_TIMEOUT_MS,
}) {
	const response = await fetch(
		`${restateAdminURL}/services/${encodeURIComponent(service)}/state`,
		{
			signal: AbortSignal.timeout(timeoutMs),
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ object_key: key, new_state: {} }),
		},
	)
	if (!response.ok) {
		const body = await response.text().catch(() => '')
		throw new restate.TerminalError(
			`Failed to clear the state of ${service}/${key}: ${response.status} ${response.statusText} — ${body.slice(0, 500)}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
}

/**
 * Get a specific service's details including its handlers
 * @param {{restateAdminURL: string, name: string}} params
 * @returns {Promise<ServiceMetadata>}
 */
export async function service({ restateAdminURL, name, timeoutMs = REQUEST_TIMEOUT_MS }) {
	const response = await fetch(`${restateAdminURL}/services/${name}`, {
		signal: AbortSignal.timeout(timeoutMs),
	})
	if (!response.ok) {
		if (response.status === 404) {
			throw new restate.TerminalError(`Service '${name}' not found`, {
				errorCode: ERROR_ARCHITECTURE,
			})
		}
		throw new restate.TerminalError(
			`Failed to fetch service: ${response.status} ${response.statusText}`,
			{ errorCode: ERROR_INFRASTRUCTURE },
		)
	}
	return await response.json()
}

/**
 * List handlers for a given service
 * @param {{restateAdminURL: string, name: string}} params
 * @returns {Promise<HandlerMetadata[]>}
 */
export async function listHandlers({ restateAdminURL, name }) {
	const _service = await service({ restateAdminURL, name })
	return _service.handlers
}

/**
 * @typedef {Object} BaseMessage Common fields shared by all Restate message types.
 * @property {string} restateURL
 * @property {string} name
 * @property {object} payload
 * @typedef {BaseMessage & {key: string}} WorkflowMessage Message targeting a Restate
 *   workflow — `key` is required to address the workflow instance.
 * @typedef {BaseMessage & {key?: string, message: string, idempotencyKey?: string, headers?: Record<string, string>}} ServiceMessage
 *   Message targeting a Restate service or virtual object handler. `key` is the Virtual
 *   Object key (omit for plain services); `message` is the handler name. `idempotencyKey`,
 *   when set, is sent as Restate's `idempotency-key` header: resending the same message
 *   with the same key (e.g. after a network timeout) attaches to the original invocation
 *   instead of running the handler twice. `headers` are added to the request; a handler
 *   reads them as `ctx.request().headers`.
 * @typedef {Object} InvocationSubmission Response returned by Restate when an
 *   invocation is enqueued asynchronously.
 * @property {string} invocationId
 * @property {'Accepted'|'PreviouslyAccepted'} status
 */

/**
 * Separator {@link childKey} joins key segments with. Not `/`: keys are interpolated
 * straight into ingress URL paths (see {@link submitWorkflow}), where a `/` would split
 * the key into extra path segments.
 */
export const CHILD_KEY_SEPARATOR = ':'

/**
 * Derives a sub-workflow's key deterministically from its parent's, so a replayed parent
 * addresses the very same child instead of starting a new one. Never use a random ID
 * for a child: a workflow's `run` executes once per key, and the key is what makes the
 * call idempotent across replays.
 *
 *   childKey('order-42', 'approval')        // 'order-42:approval'
 *   childKey('order-42', 'shipment', 3)     // 'order-42:shipment:3'
 * @param {string} parentKey key of the calling workflow (`ctx.key`)
 * @param {string} nodePath stable name of the calling step within the parent's flow
 * @param {number|string} [iteration] loop index, when the step runs more than once
 * @returns {string}
 * @throws {TypeError} If a segment is empty or contains {@link CHILD_KEY_SEPARATOR} or `/`.
 */
export function childKey(parentKey, nodePath, iteration) {
	const segments = iteration === undefined ? [nodePath] : [nodePath, String(iteration)]
	for (const segment of segments) {
		if (typeof segment !== 'string' || segment === '' || /[:/]/.test(segment)) {
			throw new TypeError(
				`Invalid child key segment '${segment}': must be a non-empty string without '${CHILD_KEY_SEPARATOR}' or '/'`,
			)
		}
	}
	if (typeof parentKey !== 'string' || parentKey === '') {
		throw new TypeError('childKey requires a non-empty parentKey')
	}
	return [parentKey, ...segments].join(CHILD_KEY_SEPARATOR)
}

/**
 * Starts a sub-workflow and returns a handle to the invocation. Submitting against a
 * `workflowKey` that already has a running or completed workflow is a safe no-op on
 * Restate's side (see the SDK's own workflow-submission semantics) — this is the
 * idiomatic "start if absent, otherwise leave it alone" primitive for a long-running,
 * once-per-key workflow, not just a plain fire-and-forget call.
 * @template P
 * @param {import('@restatedev/restate-sdk').Context} ctx Restate context of the CALLING
 *   handler — any handler type works here (plain service, virtual object, or another
 *   workflow), not just a workflow's own context. This only needs `ctx.genericSend`,
 *   which every Context exposes (declared on the base `Context` interface, not
 *   `WorkflowContext` — verified against the SDK's own type declarations); the earlier
 *   `WorkflowContext` annotation here reflected this repo's own usages so far
 *   (workflow-starts-sub-workflow), not an actual restriction.
 * @param {string} workflowName name of the workflow to start
 * @param {string} workflowKey key of the workflow instance to start
 * @param {P} payload payload to pass to the workflow
 * @returns {import('@restatedev/restate-sdk').InvocationHandle} handle to the invocation
 */
export function startSubWorkflow(ctx, workflowName, workflowKey, payload) {
	return ctx.genericSend({
		service: workflowName,
		method: 'run',
		key: workflowKey,
		parameter: payload,
		inputSerde: restate.serde.json,
	})
}

/**
 * Executes a sub-workflow and returns a promise resolving to the result.
 * @template P
 * @template [R=unknown]
 * @param {import('@restatedev/restate-sdk').Context} ctx Restate context of the CALLING
 *   handler — any handler type works here (plain service, virtual object, or another
 *   workflow); see {@link startSubWorkflow}'s own doc for why `Context`, not
 *   `WorkflowContext`, is the accurate type.
 * @param {string} workflowName name of the workflow to execute
 * @param {string} workflowKey key of the workflow instance to execute
 * @param {P} payload payload to pass to the workflow
 * @returns {Promise<R>} promise resolving to the result
 */
export function callSubWorkflow(ctx, workflowName, workflowKey, payload) {
	return ctx.genericCall({
		service: workflowName,
		method: 'run',
		key: workflowKey,
		parameter: payload,
		inputSerde: restate.serde.json,
		outputSerde: restate.serde.json,
	})
}

/**
 * Submits a Restate workflow with configurable retry policy.
 * @template TPayload
 * @param {Object} options
 * @param {string} options.restateURL - Restate endpoint URL
 * @param {string} options.name - Workflow name
 * @param {string} [options.key] - Unique workflow instance key. This is also the workflow's
 *   idempotency key: resubmitting the same key is `PreviouslyAccepted`, not a second run.
 *   Omitting it generates a random key, so a retried submission starts a duplicate run —
 *   pass a business key (e.g. the order ID) whenever the caller may retry.
 * @param {TPayload} options.payload - Request payload
 * @returns {Promise<InvocationSubmission>}
 */
export async function submitWorkflow({
	restateURL,
	name,
	key,
	payload,
	timeoutMs = REQUEST_TIMEOUT_MS,
}) {
	const workflowKey = key ?? randomUUID()

	const response = await fetch(`${restateURL}/${name}/${workflowKey}/run/send`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload),
	})

	if (!response.ok) {
		throw new Error(
			`Failed to submit workflow '${name}/${workflowKey}': ${response.status} ${response.statusText}`,
		)
	}

	/** @type {InvocationSubmission} */
	const submission = await response.json()

	if (submission.status !== 'Accepted' && submission.status !== 'PreviouslyAccepted') {
		throw new Error(
			`Unexpected workflow submission status '${submission.status}' for '${name}/${workflowKey}'`,
		)
	}

	return submission
}

/**
 * Returns a submit function that validates the workflow's `run` handler exists
 * in Restate before forwarding to {@link submitWorkflow}.
 * @param {{restateAdminURL: string}} params
 * @returns {(message: WorkflowMessage) => Promise<InvocationSubmission>}
 */
export function submitWorkflowDiscovery({ restateAdminURL }) {
	return async ({ restateURL, name, key, payload }) => {
		await checkServiceHandler(restateAdminURL, name, 'run')

		return submitWorkflow({ restateURL, name, key, payload })
	}
}

/**
 * Long-polls the `/attach` endpoint until the invocation completes and returns its result.
 * @template TResult
 * @param {{restateURL: string, invocationId: string}} params
 * @returns {Promise<TResult>}
 */
export async function waitForInvocation({ restateURL, invocationId, timeoutMs = WAIT_TIMEOUT_MS }) {
	const response = await fetch(`${restateURL}/restate/invocation/${invocationId}/attach`, {
		signal: AbortSignal.timeout(timeoutMs),
	})

	if (!response.ok) {
		throw new Error(
			`Failed to attach to invocation '${invocationId}': ${response.status} ${response.statusText}`,
		)
	}

	return await response.json()
}

/**
 * Polls the `/output` endpoint at `intervalMs` intervals until output is
 * available (HTTP 470 means not yet ready).
 * @template TResult
 * @param {{restateURL: string, invocationId: string, intervalMs?: number}} params
 * @returns {Promise<TResult>}
 */
export async function pollInvocation({
	restateURL,
	invocationId,
	intervalMs = 250,
	timeoutMs = WAIT_TIMEOUT_MS,
}) {
	const deadline = Date.now() + timeoutMs
	while (true) {
		if (Date.now() > deadline)
			throw new Error(
				`Invocation '${invocationId}' did not end within ${timeoutMs} ms of polling`,
			)
		const response = await fetch(`${restateURL}/restate/invocation/${invocationId}/output`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})

		if (response.ok) return await response.json()

		if (response.status !== 470) {
			throw new Error(
				`Unexpected status ${response.status} polling invocation '${invocationId}'`,
			)
		}

		await new Promise((resolve) => setTimeout(resolve, intervalMs))
	}
}

/**
 * Looks once, without waiting, at the result of an invocation (the `/output` endpoint).
 *
 * - `running`: no result yet
 * - `done`: it finished; `output` is its result
 * - `failed`: it ended in an error; `code` and `message` come from Restate
 * - `unknown`: Restate has no such invocation (never existed, or its result was kept long enough and is gone)
 * @param {{restateURL: string, invocationId: string}} params
 * @returns {Promise<{state: 'running'}|{state: 'done', output: unknown}|{state: 'failed', code: number, message: string}|{state: 'unknown'}>}
 */
export async function getInvocationOutput({
	restateURL,
	invocationId,
	timeoutMs = REQUEST_TIMEOUT_MS,
}) {
	const response = await fetch(`${restateURL}/restate/invocation/${invocationId}/output`, {
		signal: AbortSignal.timeout(timeoutMs),
	})
	if (response.status === 470) return { state: 'running' }

	const text = await response.text()
	let body
	try {
		body = text ? JSON.parse(text) : undefined
	} catch {
		body = undefined
	}

	if (response.ok) return { state: 'done', output: body }
	// An error of the invocation itself carries `source: 'invocation'`; anything else is the ingress saying it
	// does not know the invocation, or could not look.
	if (body?.source === 'invocation') {
		return {
			state: 'failed',
			code: Number(body.code ?? response.status),
			message: String(body.message ?? response.statusText),
		}
	}
	if (response.status === 400 || response.status === 404) return { state: 'unknown' }
	throw new Error(
		`Unexpected status ${response.status} reading invocation '${invocationId}': ${response.statusText}`,
	)
}

/**
 * Request headers for an ingress call: the caller's own, then JSON and Restate's `idempotency-key` when given (neither can be
 * overridden by the caller's).
 * @param {string} [idempotencyKey]
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
function ingressHeaders(idempotencyKey, extra = {}) {
	const headers = { ...extra, 'Content-Type': 'application/json' }
	if (idempotencyKey) headers['idempotency-key'] = idempotencyKey
	return headers
}

/**
 * A call the ingress answered with an error status. `status` is the HTTP status, which for a handler's `TerminalError` is its
 * `errorCode`; `reason` is the handler's message when Restate sent one (its JSON error body), else the status text. So a
 * caller can tell a refusal (4xx from the handler) from an outage, and show the handler's own words.
 */
export class IngressError extends Error {
	/**
	 * @param {string} target `Service/handler`
	 * @param {number} status
	 * @param {string} reason
	 */
	constructor(target, status, reason) {
		super(`Failed to send '${target}': ${status} ${reason}`)
		this.name = 'IngressError'
		this.status = status
		this.reason = reason
	}
}

/** The error of a response that is not ok, with the handler's message from Restate's error body when there is one. */
async function ingressError(response, target) {
	let reason = response.statusText ?? ''
	try {
		const text = typeof response.text === 'function' ? await response.text() : ''
		const body = text ? JSON.parse(text) : undefined
		if (typeof body?.message === 'string' && body.message) reason = body.message
	} catch {
		// Not JSON: the status text stays the reason.
	}
	return new IngressError(target, response.status, reason)
}

/**
 * Sends a message to a Restate service with configurable retry policy.
 * @template TResult
 * @param {ServiceMessage} params
 * @returns {Promise<TResult>}
 */
export async function sendMessage({
	restateURL,
	name,
	message,
	key,
	payload,
	idempotencyKey,
	headers,
	timeoutMs = CALL_TIMEOUT_MS,
}) {
	const path = key ? `${name}/${key}/${message}` : `${name}/${message}`
	const response = await fetch(`${restateURL}/${path}`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'POST',
		headers: ingressHeaders(idempotencyKey, headers),
		body: JSON.stringify(payload),
	})

	if (!response.ok) throw await ingressError(response, `${name}/${message}`)

	const text = await response.text()
	return text ? JSON.parse(text) : undefined
}

/**
 * Fire-and-forget variant of {@link sendMessage} — returns the invocation ID without waiting for a result.
 * @param {ServiceMessage} params
 * @returns {Promise<InvocationSubmission>}
 */
export async function sendMessageAsync({
	restateURL,
	name,
	message,
	key,
	payload,
	idempotencyKey,
	headers,
	timeoutMs = REQUEST_TIMEOUT_MS,
}) {
	const path = key ? `${name}/${key}/${message}` : `${name}/${message}`
	const response = await fetch(`${restateURL}/${path}/send`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'POST',
		headers: ingressHeaders(idempotencyKey, headers),
		body: JSON.stringify(payload),
	})

	if (!response.ok) throw await ingressError(response, `${name}/${message}`)

	/** @type {InvocationSubmission} */
	const submission = await response.json()

	if (submission.status !== 'Accepted' && submission.status !== 'PreviouslyAccepted') {
		throw new Error(
			`Unexpected submission status '${submission.status}' for '${name}/${message}'`,
		)
	}

	return submission
}

/**
 * Returns a send function that validates the service handler exists in Restate
 * before calling {@link sendMessage} synchronously.
 * @template TResult
 * @param {{restateAdminURL: string}} params
 * @returns {(message: ServiceMessage) => Promise<TResult>}
 */
export function sendMessageWithDiscovery({ restateAdminURL }) {
	return async ({ restateURL, name, message, key, payload, idempotencyKey }) => {
		await checkServiceHandler(restateAdminURL, name, message)

		return sendMessage({ restateURL, name, message, key, payload, idempotencyKey })
	}
}

/**
 * Returns a fire-and-forget send function that validates the service handler
 * exists in Restate before calling {@link sendMessageAsync}.
 * @param {{restateAdminURL: string}} params
 * @returns {(message: ServiceMessage) => Promise<InvocationSubmission>}
 */
export function sendMessageAsyncWithDiscovery({ restateAdminURL }) {
	return async ({ restateURL, name, message, key, payload, idempotencyKey }) => {
		await checkServiceHandler(restateAdminURL, name, message)

		return sendMessageAsync({ restateURL, name, message, key, payload, idempotencyKey })
	}
}

/**
 * @typedef {import('node:http2').Http2Server & {deploymentId: string|undefined, services: string[]|undefined, forceClose: () => void, health: {port: number|undefined, monitor: ReturnType<typeof import("./Health.js").createHealthMonitor>, admission: ReturnType<typeof import("./Admission.js").createAdmissionMonitor> | null}}} RestateServer
 */

/**
 * The definition with each `withValidation` handler made into the SDK handler that publishes its schemas, so Restate's
 * Admin API returns them (`input_json_schema`, `output_json_schema`) and the handler's description. It changes what a
 * handler declares, not what it does: Restate does not enforce a published schema, `withValidation` still does that.
 *
 * `wrap` gives the same kind of handler the SDK makes from a plain function, so no handler changes type. Any other handler is
 * left as it is. So is a definition with a `serde` of its own: its handlers do not speak JSON, so a JSON Schema would be wrong.
 * @template {{handlers?: Record<string, unknown>, options?: {serde?: unknown}}} D
 * @param {D} def
 * @param {(name: string) => Function} wrap
 * @returns {D}
 */
function withContracts(def, wrap) {
	if (!def.handlers || def.options?.serde) return def
	const handlers = Object.entries(def.handlers).map(([name, handler]) => {
		if (isGenerator(handler)) {
			throw new TypeError(
				`${def.name ?? 'definition'}/${name}: a generator handler needs genHandler(...) from @empyria/restate/harness`,
			)
		}
		const contract = handlerContract(handler)
		if (!contract) return [name, handler]
		const { input, output, description, tool, guard } = contract
		const metadata = {
			// The name the harness's Restate discovery (`serviceTools`) offers this handler under.
			...(tool ? { 'restate.dev/agent': tool } : {}),
			// A guard service an agent runner may call (`defineAgentRunner`); a runner refuses an unmarked handler.
			...(guard ? { 'restate.dev/guard': 'true' } : {}),
		}
		const options = {
			input: new restate.serde.JsonSerde(input),
			output: new restate.serde.JsonSerde(output),
			...(description ? { description } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
		}
		return [name, wrap(name)(options, handler)]
	})
	return { ...def, handlers: Object.fromEntries(handlers) }
}

/**
 * `restate.workflow` with tracing (see {@link withTracing}) and the schemas of its `withValidation` handlers published
 * (see {@link withContracts}). `run` is the workflow's main handler, the others are shared, as for a plain function.
 * `private: true` on the definition keeps it off Restate's ingress, callable only from other services (`withPrivate`).
 * @param {Parameters<typeof restate.workflow>[0]} def
 */
export function defineWorkflow(def) {
	const { workflow, shared } = restate.handlers.workflow
	return restate.workflow(
		withTracing(
			withContracts(withPrivate(def), (name) => (name === 'run' ? workflow : shared)),
		),
	)
}

/**
 * `restate.service`, with tracing and published schemas; see {@link defineWorkflow}.
 * @param {Parameters<typeof restate.service>[0]} def
 */
export function defineService(def) {
	return restate.service(
		withTracing(withContracts(withPrivate(def), () => restate.handlers.handler)),
	)
}

/**
 * `restate.object`, with tracing and published schemas; see {@link defineWorkflow}. A handler is exclusive, as for a plain
 * function; one that must be shared says so with `restate.handlers.object.shared`, and then publishes through its options.
 * @param {Parameters<typeof restate.object>[0]} def
 */
export function defineObject(def) {
	return restate.object(
		withTracing(withContracts(withPrivate(def), () => restate.handlers.object.exclusive)),
	)
}

/**
 * The health check `setupRestate` used before its health followed `Health.js`: `GET /health`, `/health/liveness` and
 * `/health/readiness` answer 200 once the deployment is registered and 503 before, anything else 404. Kept for callers
 * that pass it on from their own `healthCheckFn`.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{isHealthy: boolean, deploymentId?: string, services?: string[]}} state
 */
export function defaultHealthCheck(req, res, { isHealthy, deploymentId, services }) {
	if (
		(req.url === '/health' ||
			req.url === '/health/liveness' ||
			req.url === '/health/readiness') &&
		req.method === 'GET'
	) {
		res.writeHead(isHealthy ? 200 : 503, { 'Content-Type': 'application/json' })
		res.end(
			JSON.stringify({
				status: isHealthy ? 'ok' : 'unavailable',
				deployment: deploymentId,
				services,
			}),
		)
	} else {
		res.writeHead(404)
		res.end()
	}
}

/**
 * Starts the HTTP/2 Restate endpoint, a health-check HTTP server, registers
 * the deployment with the admin API, and wires SIGTERM/SIGINT for graceful
 * shutdown (deregistering the deployment before exiting, unless `keepDeploymentOnShutdown`).
 *
 * Invocations in flight are pinned to their deployment. Deleting it on shutdown means a restarted process cannot
 * finish them, and they cannot even be cancelled (only killed). For a process that is restarted at the same address
 * (a dev loop, a service that is redeployed in place), pass `keepDeploymentOnShutdown: true` and
 * `forceRegistration: true`: Restate keeps the deployment ID when the same address registers again, so running
 * invocations resume on the new process, and `force` updates the deployment's services and handlers in place (a plain
 * re-registration keeps the old handler list). Only compatible changes are safe that way: an invocation of a handler
 * that was removed or renamed cannot resume.
 * @param {Object} params
 * @param {string} params.restateAdminURL
 * @param {string} params.serviceURL Complete URL Restate uses to reach this endpoint (e.g.
 *   `https://agent-service.internal:9080`). It is registered as given, and the endpoint listens on its port: 80 or 443
 *   when the URL has none or states the scheme's default (listening there needs the privilege to bind it).
 * @param {number} [params.port] Port the endpoint listens on. Defaults to the port of `serviceURL`; set it when they
 *   differ (a container port behind a Service or proxy on another port).
 * @param {number} [params.healthPort] Port of the health server (HTTP/1.1, see `Health.js`). Defaults to `HEALTH_PORT`,
 *   else `port + 1`; a derived port that is taken is logged and the endpoint serves without health.
 * @param {(options: {signal: AbortSignal}) => Promise<{status: 'pass' | 'warn' | 'fail', checks?: Record<string, unknown>, output?: string}>} [params.healthCheck]
 *   The service's own answer to "can I do my job now", run in the background; `fail` makes `/health/readiness` 503.
 * @param {number} [params.healthCheckIntervalMs=5000]
 * @param {number} [params.healthCheckTimeoutMs=2000]
 * @param {Parameters<typeof resolveAdmissionLevels>[0]} [params.admission] CPU and memory levels over which
 *   `/health/admission` answers 503 (else `ADMISSION_*`, default 80 % each; `false` or both 0: as readiness). See `Admission.js`.
 * @param {Parameters<typeof restate.createEndpointHandler>[0]['services']} [params.services]
 * @param {() => void} [params.shutdownCallbackFn]
 * @param {(deploymentId: string) => void} [params.registrationCallbackFn]
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, state: {isHealthy: boolean, deploymentId?: string, services?: string[]}) => void | Promise<void>} [params.healthCheckFn]
 *   Takes over every request to the health port: routing, status code, headers and body are the function's to set and
 *   it must end the response. `state.isHealthy` is true once the deployment is registered (`healthCheck` is not used
 *   then). Without it, `/health/liveness` answers 200 while the process answers, and `/health/readiness` and `/health`
 *   200 once the deployment is registered and while `healthCheck` does not fail (see `Health.js`).
 * @param {boolean} [params.keepDeploymentOnShutdown=false] Leave the deployment registered on SIGINT/SIGTERM.
 * @param {boolean} [params.forceRegistration=false] Register with `force: true`, updating an existing deployment at
 *   the same address in place.
 * @param {string[]} [params.identityKeys] Restate request identity public keys (`publickeyv1_...`). With them the
 *   endpoint answers 401 to every request Restate did not sign. Defaults to `RESTATE_IDENTITY_KEYS`.
 * @param {boolean} [params.requireIdentity] Throw instead of serving without a key. Defaults to
 *   `RESTATE_IDENTITY_REQUIRED=true`. See `resolveIdentityKeys`.
 * @returns {Promise<RestateServer>}
 */
export async function setupRestate({
	restateAdminURL,
	serviceURL: serviceURLParam,
	port: portParam,
	healthPort: healthPortParam,
	services = [],
	shutdownCallbackFn,
	registrationCallbackFn,
	healthCheckFn,
	healthCheck,
	healthCheckIntervalMs,
	healthCheckTimeoutMs,
	admission: admissionOptions,
	keepDeploymentOnShutdown = false,
	forceRegistration = false,
	identityKeys,
	requireIdentity,
}) {
	// First: an endpoint that must be protected and has no key, or a wrong health setting, starts nothing.
	const options = endpointOptions({ services, identityKeys, requireIdentity })
	const { serviceURL, port: serviceURLPort } = parseServiceURL(serviceURLParam)
	const port = portParam ?? serviceURLPort
	const healthAt = resolveHealthPort({ port, healthPort: healthPortParam })
	const monitor = createHealthMonitor({
		healthCheck,
		intervalMs: healthCheckIntervalMs,
		timeoutMs: healthCheckTimeoutMs,
	})
	monitor.hold('not registered')
	const admissionLevels = resolveAdmissionLevels(admissionOptions)
	const admission = admissionLevels ? createAdmissionMonitor({ levels: admissionLevels }) : null

	// A crash is reported before the process goes (reportCrashes), when there is somewhere to report it.
	if (startTelemetry().enabled) reportCrashes()
	// After startTelemetry: a meter taken before the provider is registered measures nothing.
	observeHealth(monitor)
	if (admission) observeAdmission(admission)
	const handler = restate.createEndpointHandler(options)

	const server = http2.createServer(handler)

	// --- Health server ---
	// Only for a caller's own `healthCheckFn`, which is handed it as before.
	let isHealthy = false

	const healthHandler = healthCheckFn
		? (req, res) => {
				const state = {
					isHealthy,
					deploymentId: server.deploymentId,
					services: server.services,
				}
				Promise.resolve()
					.then(() => healthCheckFn(req, res, state))
					.catch((err) => {
						console.error('healthCheckFn failed', err)
						if (!res.headersSent) res.writeHead(500)
						res.end()
					})
			}
		: createHealthHandler(
				monitor,
				() => ({
					deployment: server.deploymentId,
					services: server.services,
				}),
				admission,
			)

	const healthServer = await listenHealth(healthHandler, healthAt)
	const healthPort = healthServer?.address().port
	if (healthServer) console.log(`Health endpoint on :${healthPort}/health`)

	const sessions = new Set()
	server.on('session', (session) => {
		sessions.add(session)
		session.on('close', () => sessions.delete(session))
	})

	const forceClose = async () => shutdown('SIGTERM')

	const shutdown = async (signal) => {
		const deploymentId = server.deploymentId

		console.log(`${signal} received, shutting down... Deployment: ${deploymentId}`)

		isHealthy = false
		monitor.stop()
		admission?.stop()

		try {
			if (shouldDeleteOnShutdown({ deploymentId, keepDeploymentOnShutdown })) {
				await deleteDeployment(restateAdminURL, deploymentId)
			} else if (keepDeploymentOnShutdown && deploymentId) {
				console.log(
					`Keeping deployment ${deploymentId}: invocations in flight resume when it comes back`,
				)
			}
		} catch (err) {
			console.error(err)
		} finally {
			shutdownCallbackFn?.()
			server.close()
			await flushTelemetry()
			process.exit()
		}
	}
	const gracefulShutdown = (signal) => {
		shutdown(signal).catch(console.error)
	}

	process.on('SIGTERM', gracefulShutdown)
	process.on('SIGINT', gracefulShutdown)

	server.listen(port, () => {
		console.log(`Server running on ${port}`)
		monitor.start()
		admission?.start()
	})

	/**
	 * @param {Object} params
	 * @param {string} params.restateAdminURL
	 * @param {string} params.serviceURL
	 * @param {number} [params.attempts=5]
	 * @param {number} [params.baseDelayMs=3000]
	 * @returns {Promise<RegisterDeploymentResponse>}
	 */
	async function registerDeploymentWithRetry({
		restateAdminURL,
		serviceURL,
		attempts = 5,
		baseDelayMs = 3_000,
	}) {
		let lastErr

		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				const result = await registerDeployment({
					restateAdminURL,
					serviceURL,
					force: forceRegistration,
				})

				try {
					registrationCallbackFn?.(result.id)
				} catch (err) {
					console.error(
						`Error in registration callback for deployment ${result.id}: ${
							err instanceof Error ? err.message : String(err)
						}`,
					)
				}

				return result
			} catch (err) {
				lastErr = err

				// Deterministic — retrying won't help. Bail immediately.
				if (err instanceof Error && err.message.includes('META0004')) {
					throw err
				}

				if (attempt < attempts) {
					const delay = Math.min(baseDelayMs * 2 ** (attempt - 1), DELAY_CAP)
					console.log(
						`Registration attempt ${attempt}/${attempts} failed, retrying in ${delay}ms: ${
							err instanceof Error ? err.message : String(err)
						}`,
					)
					await sleep(delay)
				}
			}
		}

		throw new Error(
			`Failed to register deployment after ${attempts} attempts: ${
				lastErr instanceof Error ? lastErr.message : String(lastErr)
			}`,
		)
	}
	const deployment = await registerDeploymentWithRetry({
		restateAdminURL,
		serviceURL,
	}).catch(console.error)

	isHealthy = !!deployment // Only healthy once registered
	const result = Object.assign(server, {
		deploymentId: deployment?.id,
		services: deployment?.services?.map((s) => s.name),
		forceClose,
		health: { port: healthPort, monitor, admission },
	})
	if (deployment) monitor.release('not registered')
	return result
}

/**
 * Validates the URL `setupRestate` registers with Restate and returns it with the port the endpoint listens on.
 * @param {string} serviceURL Complete http(s) URL; a port left out (or equal to the scheme's default) means 80/443
 * @returns {{serviceURL: string, port: number}} `serviceURL` unchanged
 * @throws {Error} If it is missing or not an absolute http(s) URL
 */
export function parseServiceURL(serviceURL) {
	if (!serviceURL) {
		throw new Error(
			'setupRestate needs `serviceURL`: the complete URL (scheme and port) Restate reaches this endpoint at',
		)
	}
	let url
	try {
		url = new URL(serviceURL)
	} catch {
		throw new Error(
			`serviceURL must be a complete URL including http:// or https://, got '${serviceURL}'`,
		)
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`serviceURL must use http or https, got '${serviceURL}'`)
	}
	// `URL.port` is '' for the scheme's default port, written or not; that is the port Restate dials, so listen on it.
	const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
	return { serviceURL, port }
}

/**
 * Whether `setupRestate`'s shutdown removes the deployment: only one that registered (`deploymentId` is undefined when registration
 * failed), and not when the caller keeps it for the next start.
 * @param {{deploymentId: string|undefined, keepDeploymentOnShutdown?: boolean}} params
 * @returns {boolean}
 */
export function shouldDeleteOnShutdown({ deploymentId, keepDeploymentOnShutdown = false }) {
	return Boolean(deploymentId) && !keepDeploymentOnShutdown
}

/**
 * POSTs this process's HTTP endpoint to the Restate admin API so its services are discoverable. Registering an
 * address that is already registered returns the same deployment; with `force` its services and handlers are
 * updated in place (without it, Restate keeps the ones it knew).
 * @param {{restateAdminURL: string, serviceURL: string, force?: boolean}} params
 * @returns {Promise<RegisterDeploymentResponse>}
 */
export async function registerDeployment({
	restateAdminURL,
	serviceURL,
	force = false,
	timeoutMs = CALL_TIMEOUT_MS,
}) {
	const uri = serviceURL

	/** @type {RegisterDeploymentRequest} */
	const body = { uri, force: force ? true : null }

	console.log(`Registering: ${uri} at: ${restateAdminURL}/deployments`)

	const response = await fetch(`${restateAdminURL}/deployments`, {
		signal: AbortSignal.timeout(timeoutMs),
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})

	if (response.ok) {
		console.log(`✅ Deployment registered for ${uri}`)
		/** @type {RegisterDeploymentResponse} */
		const result = await response.json()
		console.log(
			'Discovered services:',
			result.services?.map((s) => s.name),
		)
		console.log(`Deployment details: ${JSON.stringify(result, null, 2)}`)
		return result
	}

	const text = await response.text()
	console.log(`Restate response details: ${text}`)
	throw new Error(`⚠️ Failed to register uri ${uri} (HTTP ${response.status}): ${text}`)
}

/**
 * @typedef {Object} SendMessageAsynSafeParams Parameters for {@link sendMessageAsynSafe}.
 * @property {string} restateURL
 * @property {import('./Caller.js').CallerParams} callerParams
 * @property {number} [timeout] Milliseconds to wait for the CallerService to respond
 *   before throwing. Defaults to 1000.
 */

/**
 * Dispatches a call via {@link CallerServiceDef} with a timeout guard.
 * Throws a `TerminalError` if the CallerService does not respond within
 * `timeout` ms (default 1000).
 * @param {SendMessageAsynSafeParams} params
 * @returns {Promise<string>}
 */
export const sendMessageAsynSafe = async ({ restateURL, callerParams, timeout }) => {
	const rs = clients.connect({ url: restateURL })
	const client = rs.serviceClient({ name: CallerServiceDef.name })

	const invocationId = await Promise.any([client.dispatch(callerParams), sleep(timeout ?? 1000)])

	if (invocationId) {
		return invocationId
	}

	throw new restate.TerminalError(
		`Failed to reach services: ${callerParams.name} ${callerParams.handler}`,
		{ errorCode: ERROR_INFRASTRUCTURE },
	)
}

/**
 * @typedef {Object} RestateAdmin
 * @property {(sql: string) => Promise<Record<string, unknown>[]>} query
 * @property {() => Promise<ServiceMetadata[]>} listServices
 * @property {(params: {name: string}) => Promise<ServiceMetadata>} service
 * @property {(params: {name: string}) => Promise<HandlerMetadata[]>} listHandlers
 * @property {(params: Omit<Parameters<typeof setupRestate>[0], 'restateAdminURL'>) => Promise<RestateServer>} setupRestate
 * @property {(params: {serviceURL: string}) => Promise<RegisterDeploymentResponse>} registerDeployment
 * @property {(params: {name: string, key?: string, payload: *}) => Promise<InvocationSubmission>} submitWorkflow
 * @property {() => (message: WorkflowMessage) => Promise<InvocationSubmission>} submitWorkflowDiscovery
 * @property {(params: {invocationId: string}) => Promise<*>} waitForInvocation
 * @property {(params: {invocationId: string, intervalMs?: number}) => Promise<*>} pollInvocation
 * @property {(params: {invocationId: string}) => Promise<Awaited<ReturnType<typeof getInvocationOutput>>>} getInvocationOutput
 * @property {(params: Omit<ServiceMessage, 'restateURL'>) => Promise<*>} sendMessage
 * @property {(params: Omit<ServiceMessage, 'restateURL'>) => Promise<InvocationSubmission>} sendMessageAsync
 * @property {() => (message: ServiceMessage) => Promise<*>} sendMessageWithDiscovery
 * @property {() => (message: ServiceMessage) => Promise<InvocationSubmission>} sendMessageAsyncWithDiscovery
 */

/**
 * Creates a {@link RestateAdmin} facade that binds `restateAdminURL` and
 * `restateURL` once so callers don't pass them on every operation.
 * @param {{restateAdminURL: string, restateURL: string}} params
 * @returns {RestateAdmin}
 */
export function createRestateAdmin({ restateAdminURL, restateURL }) {
	return {
		query: (sql) => queryRestate({ restateAdminURL, sql }),

		// Services
		listServices: () => listServices({ restateAdminURL }),
		service: ({ name }) => service({ restateAdminURL, name }),
		listHandlers: ({ name }) => listHandlers({ restateAdminURL, name }),

		// Management queries
		setupRestate: (params) => setupRestate({ ...params, restateAdminURL }),
		registerDeployment: ({ serviceURL }) => registerDeployment({ restateAdminURL, serviceURL }),

		submitWorkflow: ({ name, key, payload }) =>
			submitWorkflow({ restateURL, name, key, payload }),
		submitWorkflowDiscovery: () => submitWorkflowDiscovery({ restateAdminURL }),

		waitForInvocation: ({ invocationId }) => waitForInvocation({ restateURL, invocationId }),

		pollInvocation: ({ invocationId, intervalMs }) =>
			pollInvocation({ restateURL, invocationId, intervalMs }),

		getInvocationOutput: ({ invocationId }) =>
			getInvocationOutput({ restateURL, invocationId }),

		sendMessage: ({ name, message, key, payload, idempotencyKey }) =>
			sendMessage({ restateURL, name, message, key, payload, idempotencyKey }),
		sendMessageAsync: ({ name, message, key, payload, idempotencyKey }) =>
			sendMessageAsync({ restateURL, name, message, key, payload, idempotencyKey }),
		sendMessageWithDiscovery: () => sendMessageWithDiscovery({ restateAdminURL }),
		sendMessageAsyncWithDiscovery: () => sendMessageAsyncWithDiscovery({ restateAdminURL }),
	}
}
