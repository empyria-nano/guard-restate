import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import http2 from 'node:http2'
import * as restate from '@restatedev/restate-sdk'
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { defineObject, defineService, defineWorkflow } from '../lib/Admin.js'
import { serveEndpoint } from '../lib/Endpoint.js'
import {
	attachCompanions,
	companionsOf,
	endpointOptions,
	IDENTITY_KEYS_ENV,
	IDENTITY_REQUIRED_ENV,
	resolveIdentityKeys,
	withCompanions,
	withPrivate,
} from '../lib/Security.js'

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const base58 = (bytes) => {
	let n = BigInt(`0x${Buffer.from(bytes).toString('hex') || '0'}`)
	let text = ''
	for (; n > 0n; n /= 58n) text = BASE58[Number(n % 58n)] + text
	for (const byte of bytes) {
		if (byte !== 0) break
		text = `1${text}`
	}
	return text
}

/** A Restate request identity: the public key as Restate prints it, and a signer of the JWT Restate sends. */
const identity = () => {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519')
	const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
	const key = `publickeyv1_${base58(raw)}`
	const jwt = (path) => {
		const now = Math.floor(Date.now() / 1000)
		const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
		const signed = `${part({ typ: 'JWT', alg: 'EdDSA', kid: key })}.${part({
			aud: path,
			iat: now,
			nbf: now - 60,
			exp: now + 60,
		})}`
		return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`
	}
	return { key, jwt }
}

const KEY = identity().key
const OTHER = identity().key

describe('resolveIdentityKeys', () => {
	test('no keys and not required: nothing is verified', () => {
		expect(resolveIdentityKeys({ env: {} })).toEqual([])
		expect(resolveIdentityKeys({ env: { [IDENTITY_REQUIRED_ENV]: 'false' } })).toEqual([])
	})

	test('reads the keys from the environment, separated by commas or whitespace', () => {
		expect(resolveIdentityKeys({ env: { [IDENTITY_KEYS_ENV]: KEY } })).toEqual([KEY])
		expect(
			resolveIdentityKeys({ env: { [IDENTITY_KEYS_ENV]: ` ${KEY},\n${OTHER} ,${KEY}` } }),
		).toEqual([KEY, OTHER])
	})

	test('the option wins over the environment', () => {
		expect(
			resolveIdentityKeys({ identityKeys: [OTHER], env: { [IDENTITY_KEYS_ENV]: KEY } }),
		).toEqual([OTHER])
	})

	test('refuses anything that is not a v1 public key, without repeating it', () => {
		for (const bad of ['secret', 'publickeyv1_', 'publickeyv1_0OIl', 42]) {
			let error
			try {
				resolveIdentityKeys({ identityKeys: [bad], env: {} })
			} catch (e) {
				error = e
			}
			expect(error).toBeInstanceOf(TypeError)
			expect(error.message).not.toContain(String(bad) + ' ')
			expect(error.message).not.toContain('secret')
		}
		expect(() => resolveIdentityKeys({ identityKeys: KEY, env: {} })).toThrow(TypeError)
		expect(() => resolveIdentityKeys({ env: { [IDENTITY_KEYS_ENV]: 'nope' } })).toThrow(
			TypeError,
		)
	})

	test('required without a key throws, by option or by environment', () => {
		expect(() => resolveIdentityKeys({ requireIdentity: true, env: {} })).toThrow(
			/required.*RESTATE_IDENTITY_KEYS/,
		)
		expect(() => resolveIdentityKeys({ env: { [IDENTITY_REQUIRED_ENV]: 'TRUE' } })).toThrow(
			/required/,
		)
		expect(() =>
			resolveIdentityKeys({ identityKeys: [], env: { [IDENTITY_REQUIRED_ENV]: 'true' } }),
		).toThrow(/required/)
	})

	test('required with a key is fine, and the option can switch the environment off', () => {
		expect(
			resolveIdentityKeys({
				env: { [IDENTITY_REQUIRED_ENV]: 'true', [IDENTITY_KEYS_ENV]: KEY },
			}),
		).toEqual([KEY])
		expect(
			resolveIdentityKeys({
				requireIdentity: false,
				env: { [IDENTITY_REQUIRED_ENV]: 'true' },
			}),
		).toEqual([])
	})
})

describe('endpointOptions', () => {
	test('passes identity keys only when there are any', () => {
		const services = []
		expect(endpointOptions({ services, env: {} })).toEqual({ services })
		expect(endpointOptions({ services, identityKeys: [KEY], env: {} })).toEqual({
			services,
			identityKeys: [KEY],
		})
	})

	test('serves the companions of a definition with it, each once', () => {
		const turns = defineObject({ name: 'Turns', handlers: { turn: async () => null } })
		const controller = attachCompanions(
			defineObject({ name: 'Controller', handlers: { ask: async () => null } }),
			[turns],
		)
		const other = defineService({ name: 'Other', handlers: { go: async () => null } })
		expect(companionsOf(controller)).toEqual([turns])
		expect(companionsOf(other)).toEqual([])
		// Not an enumerable property: the definition looks as before.
		expect(Object.keys(controller)).not.toContain('companions')
		expect(endpointOptions({ services: [controller, other, turns], env: {} })).toEqual({
			services: [controller, turns, other],
		})
		expect(withCompanions(undefined)).toBeUndefined()
	})
})

const request = (port, path, headers = {}) =>
	new Promise((resolve, reject) => {
		const client = http2.connect(`http://127.0.0.1:${port}`)
		const req = client.request({
			':path': path,
			accept: 'application/vnd.restate.endpointmanifest.v3+json',
			...headers,
		})
		let status
		let text = ''
		req.on('response', (h) => (status = h[':status']))
		req.on('data', (chunk) => (text += chunk))
		req.on('end', () => {
			client.close()
			resolve({ status, text })
		})
		req.on('error', reject)
		req.end()
	})

describe('serveEndpoint with request identity', () => {
	const hello = restate.service({ name: 'Hello', handlers: { hi: async () => 'hi' } })

	test('refuses to start when identity is required and no key is configured', async () => {
		await expect(
			serveEndpoint({ port: 0, services: [hello], requireIdentity: true, identityKeys: [] }),
		).rejects.toThrow(/required/)
	})

	test('answers 401 to unsigned and wrongly signed requests, and serves what Restate signed', async () => {
		const restateIdentity = identity()
		const stranger = identity()
		const server = await serveEndpoint({
			port: 0,
			services: [hello],
			identityKeys: [restateIdentity.key],
			requireIdentity: true,
		})
		const { port } = server.address()
		try {
			expect((await request(port, '/discover')).status).toBe(401)
			expect((await request(port, '/invoke/Hello/hi')).status).toBe(401)

			const signedBy = (who, path) => ({
				'x-restate-signature-scheme': 'v1',
				'x-restate-jwt-v1': who.jwt(path),
			})
			expect((await request(port, '/discover', signedBy(stranger, '/discover'))).status).toBe(
				401,
			)
			// A signature for another path is not accepted here.
			expect(
				(await request(port, '/discover', signedBy(restateIdentity, '/invoke/Hello/hi')))
					.status,
			).toBe(401)

			const ok = await request(port, '/discover', signedBy(restateIdentity, '/discover'))
			expect(ok.status).toBe(200)
			expect(JSON.parse(ok.text).services.map((s) => s.name)).toEqual(['Hello'])
		} finally {
			server.close()
		}
	})
})

/** What Restate receives about a definition: the SDK's real discovery answer. */
const discovered = async (definition) => {
	const endpoint = createEndpointHandler({ services: [definition], bidirectional: false })
	const answer = await endpoint(
		new Request('http://endpoint/discover', {
			headers: { accept: 'application/vnd.restate.endpointmanifest.v4+json' },
		}),
	)
	return (await answer.json()).services[0]
}

describe('private definitions', () => {
	const handlers = { run: async () => 'done' }

	test('withPrivate turns the flag into ingressPrivate and keeps other options', () => {
		const def = {
			name: 'S',
			handlers,
			private: true,
			options: { retryPolicy: { maxAttempts: 2 } },
		}
		expect(withPrivate(def)).toEqual({
			name: 'S',
			handlers,
			options: { retryPolicy: { maxAttempts: 2 }, ingressPrivate: true },
		})
		expect(def.private).toBe(true) // not changed
		expect(withPrivate({ name: 'S', handlers, private: false }).options).toEqual({
			ingressPrivate: false,
		})
	})

	test('without the flag the definition is left as it is', () => {
		const def = { name: 'S', handlers, options: { ingressPrivate: true } }
		expect(withPrivate(def)).toBe(def)
		expect(withPrivate({ name: 'S', handlers, private: undefined })).toEqual({
			name: 'S',
			handlers,
		})
	})

	test('anything but a boolean is refused', () => {
		expect(() => withPrivate({ name: 'S', handlers, private: 'yes' })).toThrow(TypeError)
	})

	test('define* publishes a private definition as not reachable from the ingress', async () => {
		const cases = [
			[defineService, 'SERVICE'],
			[defineObject, 'VIRTUAL_OBJECT'],
			[defineWorkflow, 'WORKFLOW'],
		]
		for (const [define, ty] of cases) {
			const closed = await discovered(define({ name: 'Step', handlers, private: true }))
			expect(closed.ty).toBe(ty)
			expect(closed.ingressPrivate).toBe(true)
			const open = await discovered(define({ name: 'Step', handlers }))
			expect(open.ingressPrivate).toBeUndefined()
		}
	})
})
