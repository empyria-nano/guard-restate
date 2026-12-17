/**
 * Who may call a service built with this package.
 *
 * A Restate service is an HTTP/2 server that Restate calls, so anything that reaches its address can call it too. Two
 * things close that, and neither needs a token inside a handler:
 *
 * - Request identity ({@link resolveIdentityKeys}): Restate signs every request it sends (discovery included) and the
 *   endpoint refuses, with 401, anything that is not signed by one of the configured public keys. `serveEndpoint` and
 *   `setupRestate` take the keys as an option or from the environment:
 *
 *     RESTATE_IDENTITY_KEYS       public keys (`publickeyv1_...`), separated by commas or whitespace
 *     RESTATE_IDENTITY_REQUIRED   `true`: refuse to start without a key
 *
 *   The Restate server logs its public key at startup when it has a request identity private key.
 *
 * - Private services ({@link withPrivate}): `private: true` on a definition means Restate itself refuses to invoke it
 *   from its ingress; only other services can call it. For the steps of a workflow that must not be started on their own.
 */

/** Environment variable with the public keys; see the module comment. */
export const IDENTITY_KEYS_ENV = 'RESTATE_IDENTITY_KEYS'

/** Environment variable that makes a missing key fatal; see the module comment. */
export const IDENTITY_REQUIRED_ENV = 'RESTATE_IDENTITY_REQUIRED'

const KEY_PATTERN = /^publickeyv1_[1-9A-HJ-NP-Za-km-z]+$/

/**
 * The public keys an endpoint checks request signatures against. `identityKeys` wins over the environment, and
 * `requireIdentity` over its variable. Throws when a key is not a v1 public key (a private key or a typo must not pass
 * silently), and when identity is required and there is no key: an endpoint that was meant to be protected never
 * starts open because a variable was missing.
 * @param {{identityKeys?: string[], requireIdentity?: boolean, env?: Record<string, string | undefined>}} [options]
 * @returns {string[]} empty when requests are not verified
 */
export function resolveIdentityKeys({ identityKeys, requireIdentity, env = process.env } = {}) {
	if (identityKeys !== undefined && !Array.isArray(identityKeys))
		throw new TypeError('identityKeys must be an array of Restate public keys')
	const keys =
		identityKeys ??
		String(env[IDENTITY_KEYS_ENV] ?? '')
			.split(/[\s,]+/)
			.filter(Boolean)
	for (const key of keys) {
		// Never the value: what was pasted here may be a private key.
		if (typeof key !== 'string' || !KEY_PATTERN.test(key))
			throw new TypeError(
				'Not a Restate request identity public key: expected the form publickeyv1_...',
			)
	}
	const required =
		requireIdentity ?? String(env[IDENTITY_REQUIRED_ENV] ?? '').toLowerCase() === 'true'
	if (required && keys.length === 0)
		throw new Error(
			`Restate request identity is required, but no public key is configured: pass identityKeys or set ${IDENTITY_KEYS_ENV}`,
		)
	return [...new Set(keys)]
}

/**
 * The options for `restate.createEndpointHandler`: the services, and the identity keys when there are any (see
 * {@link resolveIdentityKeys}, which throws when they are required and missing).
 * @param {{services: Array<unknown>, identityKeys?: string[], requireIdentity?: boolean, env?: Record<string, string | undefined>}} params
 * @returns {{services: Array<unknown>, identityKeys?: string[]}}
 */
export function endpointOptions({ services, identityKeys, requireIdentity, env }) {
	const keys = resolveIdentityKeys({ identityKeys, requireIdentity, env })
	const all = withCompanions(services)
	return keys.length ? { services: all, identityKeys: keys } : { services: all }
}

const COMPANIONS = Symbol.for('@empyria/restate/companions')

/**
 * Attaches definitions that must be served with `definition` (a session agent's turn object next to its controller), so a
 * caller that lists only `definition` gets them too ({@link withCompanions}, which {@link endpointOptions} applies). Kept off
 * the definition's enumerable properties. Returns `definition`.
 * @template D
 * @param {D} definition
 * @param {unknown[]} companions
 * @returns {D}
 */
export function attachCompanions(definition, companions) {
	Object.defineProperty(definition, COMPANIONS, { value: [...companions], enumerable: false })
	return definition
}

/** The definitions attached to `definition` with {@link attachCompanions}; none for any other. */
export function companionsOf(definition) {
	return (definition && definition[COMPANIONS]) || []
}

/**
 * The services with their companions after each (see {@link attachCompanions}), each definition once. For a caller that
 * hands services to `restate.createEndpointHandler` itself; `serveEndpoint` and `setupRestate` do it already.
 * @param {unknown[]} [services]
 * @returns {unknown[]}
 */
export function withCompanions(services) {
	if (!Array.isArray(services)) return services
	const seen = new Set()
	const out = []
	const add = (definition) => {
		if (seen.has(definition)) return
		seen.add(definition)
		out.push(definition)
		for (const companion of companionsOf(definition)) add(companion)
	}
	for (const definition of services) add(definition)
	return out
}

/**
 * The definition with its `private` flag turned into Restate's `ingressPrivate` option: `private: true` means the
 * service (every handler of it) cannot be invoked through Restate's HTTP or Kafka ingress, only from other services.
 * `private: false` states the opposite explicitly, and without the flag the definition's own options are left as they
 * are. A new object: the definition passed in is not changed.
 * @template {{options?: object, private?: boolean}} D
 * @param {D} def
 * @returns {D}
 */
export function withPrivate(def) {
	if (!('private' in def)) return def
	const { private: isPrivate, ...rest } = def
	if (isPrivate === undefined) return rest
	if (typeof isPrivate !== 'boolean') throw new TypeError('private must be true or false')
	return { ...rest, options: { ...rest.options, ingressPrivate: isPrivate } }
}
