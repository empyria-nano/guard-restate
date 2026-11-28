import { describe, expect, test } from 'bun:test'
import http2 from 'node:http2'
import * as restate from '@restatedev/restate-sdk'
import { serveEndpoint } from '../lib/Endpoint.js'

describe('serveEndpoint', () => {
	test('listens over HTTP/2 and answers Restate discovery, without registering anywhere', async () => {
		const hello = restate.service({ name: 'Hello', handlers: { hi: async () => 'hi' } })
		const server = await serveEndpoint({ port: 0, services: [hello] })
		const { port } = server.address()
		const client = http2.connect(`http://127.0.0.1:${port}`)
		const body = await new Promise((resolve, reject) => {
			const req = client.request({
				':path': '/discover',
				accept: 'application/vnd.restate.endpointmanifest.v3+json',
			})
			let text = ''
			req.on('data', (chunk) => (text += chunk))
			req.on('end', () => resolve(text))
			req.on('error', reject)
			req.end()
		})
		client.close()
		server.close()
		expect(JSON.parse(body).services.map((s) => s.name)).toEqual(['Hello'])
	})

	test('serves its health over HTTP/1.1 on a port of its own, following the service check', async () => {
		let answer = { status: 'pass' }
		const server = await serveEndpoint({
			port: 0,
			services: [],
			healthCheck: async () => answer,
			healthCheckIntervalMs: 10,
		})
		const { port, monitor } = server.health
		expect(port).not.toBe(server.address().port)
		await monitor.check()
		const ready = await fetch(`http://127.0.0.1:${port}/health/readiness`)
		expect(ready.status).toBe(200)
		expect(await ready.json()).toEqual({ status: 'ok', check: { status: 'pass' } })
		answer = { status: 'fail' }
		const error = console.error
		console.error = () => {}
		try {
			await monitor.check()
		} finally {
			console.error = error
		}
		expect((await fetch(`http://127.0.0.1:${port}/health/readiness`)).status).toBe(503)
		expect((await fetch(`http://127.0.0.1:${port}/health/liveness`)).status).toBe(200)
		await new Promise((resolve) => server.close(resolve))
		expect(monitor.readiness().reason).toBe('stopping')
	})

	test('a health port that was asked for must be free; the endpoint does not stay up without it', async () => {
		const first = await serveEndpoint({ port: 0, services: [] })
		await expect(
			serveEndpoint({ port: 0, services: [], healthPort: first.health.port }),
		).rejects.toThrow()
		first.close()
	})

	test('fails when the port is taken', async () => {
		const first = await serveEndpoint({ port: 0, services: [] })
		const { port } = first.address()
		await expect(serveEndpoint({ port, services: [] })).rejects.toThrow()
		first.close()
	})
})
