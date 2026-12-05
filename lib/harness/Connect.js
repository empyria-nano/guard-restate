import { mcpTools } from '@restatedev/harness/mcp'
import { restateTools } from '@restatedev/harness/discovery'
import { gen, run } from '@restatedev/restate-sdk-gen'

/** The handler metadata key the harness's Restate discovery reads a tool name from. */
export const AGENT_TOOL_METADATA = 'restate.dev/agent'

/**
 * @typedef {Object} McpServer One remote MCP server (streamable HTTP), as a card or an `opencode.json` names it.
 * @property {string} url
 * @property {Record<string, string>} [headers] Sent with every request, e.g. claims (`x-fluamus-claims`). Never logged here.
 * @property {'stateless'|'stateful'} [protocol] Default `stateful` (the classic session-based protocol).
 * @property {number} [timeoutMs]
 * @property {string[]} [allow] Only these of its tools, by the server's own names. Default: all.
 * @property {boolean} [deferred] Load its tool schemas only when the model searches for them. Off by default (the harness's
 *   default is on): an agent sees every tool it was given.
 */

/**
 * The tools of several MCP servers, each under its own namespace (the server's name: `s3-storage` gives `s3-storage_list`, …).
 * Each server's catalog is fetched once and journaled, and every call is a journaled step. Headers go on every request through a
 * `fetch` wrapper, since the harness itself only knows bearer tokens.
 *
 * Use it inside the run (a generator `agent` builder of `defineHarnessAgent`, or any `gen`): `yield* mcpToolSet(servers)`.
 * @param {Record<string, McpServer>} servers By name; a name is 1–24 of `[a-zA-Z0-9_-]`.
 * @returns {import('@restatedev/restate-sdk-gen').Operation<{tools: Record<string, import('@restatedev/harness').Tool<any>>, warnings: string[], close: () => import('@restatedev/restate-sdk-gen').Operation<void>}>}
 */
export function mcpToolSet(servers) {
	if (!servers || typeof servers !== 'object')
		throw new TypeError('mcpToolSet needs servers by name')
	return gen(function* () {
		const tools = {}
		const warnings = []
		const sets = []
		for (const [name, server] of Object.entries(servers)) {
			if (!server?.url) throw new TypeError(`MCP server ${name} needs a url`)
			const allow = Array.isArray(server.allow) ? new Set(server.allow) : undefined
			const set = yield* mcpTools({
				url: server.url,
				namespace: name,
				protocol: server.protocol ?? 'stateful',
				...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
				deferred: server.deferred === true,
				...(allow ? { allow: (remote) => allow.has(remote) } : {}),
				...(server.headers ? { fetch: withHeaders(server.headers) } : {}),
			})
			sets.push(set)
			for (const [toolName, tool] of Object.entries(set.tools)) {
				if (tools[toolName])
					warnings.push(`MCP tool ${toolName} of ${name} was already taken, skipped`)
				else tools[toolName] = server.deferred === true ? tool : visible(tool)
			}
			warnings.push(...set.warnings.map((warning) => `${name}: ${warning}`))
		}
		return {
			tools,
			warnings,
			close: () =>
				gen(function* () {
					for (const set of sets) yield* set.close()
				}),
		}
	})
}

/**
 * Restate handlers as tools, found through the Admin API (the harness's discovery): a handler is a tool when its metadata names
 * it (`restate.dev/agent`, which `withValidation(..., {tool: 'name'})` sets), and its published input schema (ours, from
 * `withValidation`) is what the model sees. `allow` keeps only the handlers given, as `Service/handler`, so an agent gets exactly
 * the services it was given; without it, every annotated handler.
 * Discovered tools are visible to the model at once; the harness would defer them behind `search_tools`. Pass `deferred: true`
 * for a large catalog.
 * @param {{adminUrl: string, allow?: string[], deferred?: boolean, fetch?: typeof fetch}} options
 * @returns {import('@restatedev/restate-sdk-gen').Operation<{tools: Record<string, import('@restatedev/harness').Tool<any>>, warnings: string[]}>}
 */
export function serviceTools({ adminUrl, allow, deferred = false, fetch: fetchFn }) {
	if (typeof adminUrl !== 'string' || adminUrl === '')
		throw new TypeError('serviceTools needs the Restate admin URL')
	const allowed = Array.isArray(allow) ? new Set(allow) : undefined
	return gen(function* () {
		const found = yield* restateTools({
			adminUrl,
			...(allowed
				? { allow: (target) => allowed.has(`${target.service}/${target.handler}`) }
				: {}),
			...(fetchFn ? { fetch: fetchFn } : {}),
		})
		const tools = deferred
			? found.tools
			: Object.fromEntries(
					Object.entries(found.tools).map(([name, tool]) => [name, visible(tool)]),
				)
		return { tools, warnings: found.warnings }
	})
}

/**
 * The agent's `instructions` from a loader (an `AGENTS.md` in a bucket, a template, a database row), read once per run as one
 * journaled step, so a replay sees the same text even if the source changed since.
 * @param {(context: import('@restatedev/harness').RunContext<any>, options: {signal: AbortSignal}) => Promise<string>} load
 * @param {{static?: string}} [options] `static`: text put before what `load` returns.
 * @returns {(context: import('@restatedev/harness').RunContext<any>) => import('@restatedev/restate-sdk-gen').Operation<string>}
 */
export function instructionsFrom(load, { static: before } = {}) {
	if (typeof load !== 'function') throw new TypeError('instructionsFrom needs a load function')
	return (context) =>
		gen(function* () {
			const loaded = yield* run(
				async ({ signal }) => (await load(context, { signal })) ?? '',
				{
					name: 'load-instructions',
				},
			)
			return [before, loaded]
				.filter((part) => typeof part === 'string' && part !== '')
				.join('\n\n')
		})
}

/** A tool the model sees at once instead of finding it through `search_tools`. */
const visible = (tool) => (tool.deferred ? { ...tool, deferred: false } : tool)

/** A `fetch` that adds fixed headers to every request, over any of the same name the caller set. */
export function withHeaders(headers, fetchFn = fetch) {
	return (input, init = {}) => {
		const merged = new Headers(init.headers)
		for (const [name, value] of Object.entries(headers)) merged.set(name, value)
		return fetchFn(input, { ...init, headers: merged })
	}
}
