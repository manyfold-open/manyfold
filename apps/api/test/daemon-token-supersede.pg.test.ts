import 'tsconfig-paths/register'
import 'reflect-metadata'
import 'dotenv/config'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { eq, inArray } from 'drizzle-orm'
import {
    createDb,
    daemonTokens,
    runtimeHosts,
    runtimeProviders,
    users
} from '@manyfold/db'
import { DaemonTokenService } from '../src/modules/daemon/daemon-token.service'

const RUN = process.env.RUN_PG_E2E === '1'

test(
    'a connect revokes only the tokens minted for its host before the one it used',
    { skip: !RUN },
    async () => {
        const url = process.env.DATABASE_URL
        if (!url) throw new Error('DATABASE_URL must be set in .env')
        const db = createDb(url)
        const suffix = randomBytes(8).toString('hex')
        const userId = `usr_pgtest_supersede_${suffix}`
        const hostId = `sbx_pgtest_supersede_${suffix}`
        const otherHostId = `sbx_pgtest_supersede_other_${suffix}`
        const providerId = `rpr_pgtest_supersede_${suffix}`
        await db
            .insert(users)
            .values({ id: userId, email: `supersede-${suffix}@pgtest.local` })
        try {
            await db.insert(runtimeProviders).values({
                id: providerId,
                kind: 'sprites',
                name: `pgtest-${suffix}`,
                credentialCiphertext: 'encrypted'
            })
            await db.insert(runtimeHosts).values(
                [hostId, otherHostId].map((id) => ({
                    id,
                    userId,
                    kind: 'hosted' as const,
                    providerId,
                    providerRef: {
                        kind: 'sprites' as const,
                        spriteName: id,
                        spriteId: null
                    },
                    name: id,
                    status: 'ready' as const
                }))
            )
            const tokens = new DaemonTokenService(db)
            const at = Date.parse('2026-09-10T20:56:47Z')
            const mint = async (host: string, minutes: number) => {
                const { tokenId } = await tokens.mint({
                    userId,
                    name: `daemon:${host}`,
                    hostId: host
                })
                await db
                    .update(daemonTokens)
                    .set({ createdAt: new Date(at + minutes * 60_000) })
                    .where(eq(daemonTokens.id, tokenId))
                return tokenId
            }
            const revokedEarlier = await mint(hostId, 0)
            const earlierAt = new Date(at - 86_400_000)
            await db
                .update(daemonTokens)
                .set({ revokedAt: earlierAt })
                .where(eq(daemonTokens.id, revokedEarlier))
            const older = await mint(hostId, 1)
            const used = await mint(hostId, 2)
            const newer = await mint(hostId, 3)
            const otherHostOlder = await mint(otherHostId, 1)

            assert.equal(
                await tokens.revokeOlderForHost({ hostId, tokenId: used }),
                1
            )
            const rows = await db
                .select({
                    id: daemonTokens.id,
                    revokedAt: daemonTokens.revokedAt
                })
                .from(daemonTokens)
                .where(eq(daemonTokens.userId, userId))
            const revokedAt = new Map(rows.map((r) => [r.id, r.revokedAt]))
            assert.ok(revokedAt.get(older) instanceof Date)
            assert.equal(revokedAt.get(used), null)
            assert.equal(revokedAt.get(newer), null)
            assert.equal(revokedAt.get(otherHostOlder), null)
            assert.deepEqual(revokedAt.get(revokedEarlier), earlierAt)

            assert.equal(
                await tokens.revokeOlderForHost({
                    hostId: otherHostId,
                    tokenId: newer
                }),
                0,
                'a token is only measured against the host it is bound to'
            )
            assert.equal(
                await tokens.revokeOlderForHost({ hostId, tokenId: used }),
                0
            )
        } finally {
            await db
                .delete(runtimeHosts)
                .where(inArray(runtimeHosts.id, [hostId, otherHostId]))
            await db.delete(users).where(eq(users.id, userId))
            await db
                .delete(runtimeProviders)
                .where(eq(runtimeProviders.id, providerId))
            await db.$client.end()
        }
    }
)
