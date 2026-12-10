import 'reflect-metadata'
import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import websocket from '@fastify/websocket'
import { Logger } from '@nestjs/common'
import { WebSocket } from 'ws'
import { DaemonGateway } from '../src/modules/daemon/daemon.gateway'
import { CLI_AT_FLOOR } from './helpers/cli-floor'

Logger.overrideLogger(false)

// A hosted host's bring-up mints a token per register; the first connect with
// one retires the host's older tokens, and a local computer's tokens are the
// user's to manage.
test('a connect retires the older tokens of a hosted host only, and never fails over it', async (t) => {
    const fastify = Fastify()
    await fastify.register(websocket)
    let kind: 'hosted' | 'local' = 'hosted'
    let failRevoke = false
    const revoked: Array<{ hostId: string; tokenId: string }> = []
    const gateway = new DaemonGateway(
        {
            select: () => ({ from: () => ({ where: async () => [] }) })
        } as never,
        { httpAdapter: { getInstance: () => fastify } } as never,
        {
            verify: async () => ({
                tokenId: 'ldt_used',
                userId: 'u_test',
                hostId: 'sbx_test'
            }),
            revokeOlderForHost: async (args: {
                hostId: string
                tokenId: string
            }) => {
                revoked.push(args)
                if (failRevoke) throw new Error('database unavailable')
                return 2
            }
        } as never,
        {
            findById: async () => ({
                id: 'sbx_test',
                userId: 'u_test',
                kind,
                status: 'ready'
            }),
            findDaemon: async () => ({
                hostId: 'sbx_test',
                cliVersion: CLI_AT_FLOOR,
                hostname: null
            }),
            touchLastSeen: async () => {}
        } as never,
        {
            register: async () => {},
            unregister: async () => {},
            recordHelloForSocket: () => null
        } as never,
        {} as never
    )
    gateway.onModuleInit()
    const address = await fastify.listen({ port: 0, host: '127.0.0.1' })
    t.after(() => fastify.close())
    const connect = (): Promise<string | number> =>
        new Promise((resolve, reject) => {
            const client = new WebSocket(
                `${address.replace(/^http/, 'ws')}/api/daemon/ws`,
                {
                    headers: { Authorization: 'Bearer fixture-header' }
                }
            )
            client.once('open', () =>
                client.send(
                    JSON.stringify({
                        type: 'hello',
                        daemonUuid: 'fixture',
                        cliVersion: CLI_AT_FLOOR,
                        inflightStreams: []
                    })
                )
            )
            client.once('error', reject)
            client.once('message', (data) => {
                resolve(JSON.parse(String(data)).type)
                client.close()
            })
            client.once('close', (code) => resolve(code))
        })
    const settle = () => new Promise((resolve) => setImmediate(resolve))

    assert.equal(await connect(), 'welcome')
    await settle()
    assert.deepEqual(revoked, [{ hostId: 'sbx_test', tokenId: 'ldt_used' }])

    failRevoke = true
    assert.equal(
        await connect(),
        'welcome',
        'bookkeeping never refuses a daemon'
    )
    await settle()
    assert.equal(revoked.length, 2)

    kind = 'local'
    assert.equal(await connect(), 'welcome')
    await settle()
    assert.equal(
        revoked.length,
        2,
        "a local computer's tokens are left to its owner"
    )
})
