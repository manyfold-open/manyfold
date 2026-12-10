import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    utimes,
    writeFile
} from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    claimDaemonPid,
    clearDaemonPid,
    DaemonAlreadyRunningError,
    readDaemonPid,
    runningDaemonPid,
    type DaemonPidPaths
} from '../src/daemon/pid'
import { processStartedAtMs, runsDaemonStart } from '../src/daemon/process-lock'

const withPaths = async (
    fn: (paths: DaemonPidPaths) => Promise<void>
): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), 'mf-daemon-pid-'))
    const paths = {
        pidPath: join(dir, 'daemon.pid')
    }
    try {
        await fn(paths)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

// A live process exec'd the way a daemon is, with `daemon start` in its argv.
const withDaemonLike = async (
    fn: (pid: number) => Promise<void>,
    argv: string[] = ['-e', 'setInterval(() => {}, 1 << 30)', 'daemon', 'start']
): Promise<void> => {
    const child = spawn(process.execPath, argv, { stdio: 'ignore' })
    await once(child, 'spawn')
    try {
        await fn(child.pid!)
    } finally {
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
    }
}

test('claimDaemonPid refuses to replace a live daemon pid', async () => {
    await withPaths((paths) =>
        withDaemonLike(async (daemon) => {
            await writeFile(paths.pidPath, `${daemon}\n`, 'utf8')

            await assert.rejects(
                () => claimDaemonPid(process.pid, paths),
                DaemonAlreadyRunningError
            )
            assert.equal(await readDaemonPid(paths), daemon)
        })
    )
})

test('claimDaemonPid replaces a stale pidfile', async () => {
    await withPaths((paths) =>
        withDaemonLike(async (daemon) => {
            await writeFile(paths.pidPath, '99999999\n', 'utf8')

            const ownership = await claimDaemonPid(daemon, paths)
            try {
                assert.equal(
                    (await readFile(paths.pidPath, 'utf8')).trim(),
                    `${daemon}`
                )
                assert.equal(await runningDaemonPid(paths), daemon)
                await clearDaemonPid(daemon, paths)
                assert.equal(await readDaemonPid(paths), daemon)
            } finally {
                await ownership.release()
            }
            assert.equal(await readDaemonPid(paths), null)
        })
    )
})

test('concurrent claims and stale cleanup cannot remove a current owner', async () => {
    await withPaths(async (paths) => {
        const results = await Promise.allSettled([
            claimDaemonPid(process.pid, paths),
            claimDaemonPid(process.pid, paths)
        ])
        const accepted = results.filter(
            (result) => result.status === 'fulfilled'
        )
        try {
            assert.equal(accepted.length, 1)
            assert.equal(
                results.filter((result) => result.status === 'rejected').length,
                1
            )
            await clearDaemonPid(undefined, paths)
            assert.equal(await readDaemonPid(paths), process.pid)
        } finally {
            for (const result of accepted) await result.value?.release()
        }
        const next = await claimDaemonPid(process.pid, paths)
        try {
            for (const result of accepted) await result.value.release()
            assert.equal(await readDaemonPid(paths), process.pid)
        } finally {
            await next.release()
        }
    })
})

test('an ownership handle keeps its original profile when path getters change', async () => {
    await withPaths(async (first) => {
        const second = `${first.pidPath}.other`
        let current = first.pidPath
        const ownership = await claimDaemonPid(process.pid, {
            get pidPath() {
                return current
            }
        })
        current = second
        await writeFile(second, 'keep this other profile')
        await ownership.release()
        await assert.rejects(readFile(first.pidPath), { code: 'ENOENT' })
        assert.equal(await readFile(second, 'utf8'), 'keep this other profile')
    })
})

// A restart hands out low pids again: after a sandbox's container restarted,
// the pid a killed daemon left behind was its supervisor's shell. A pid file
// written before the process now holding that pid started cannot be its.
test(
    'a pid file older than the process now holding its pid is stale',
    {
        skip: process.platform === 'win32' || process.platform === 'linux'
    },
    async () => {
        await withPaths(async (paths) => {
            await writeFile(paths.pidPath, `${process.pid}\n`, 'utf8')
            const beforeThisProcess = new Date(
                Date.now() - process.uptime() * 1_000 - 3_600_000
            )
            await utimes(paths.pidPath, beforeThisProcess, beforeThisProcess)

            assert.equal(await runningDaemonPid(paths), null)
            const ownership = await claimDaemonPid(process.pid + 1, paths)
            try {
                assert.equal(await readDaemonPid(paths), process.pid + 1)
            } finally {
                await ownership.release()
            }
        })
    }
)

test(
    'a process start time is read for a live pid',
    {
        skip: process.platform === 'win32' || process.platform === 'linux'
    },
    () => {
        const startedAt = processStartedAtMs(process.pid)
        assert.notEqual(startedAt, null)
        const expected = Date.now() - process.uptime() * 1_000
        assert.ok(Math.abs((startedAt ?? 0) - expected) < 2_000)
    }
)

test(
    'on Linux a pid held by anything but a daemon start is stale',
    {
        skip: process.platform !== 'linux'
    },
    async () => {
        await withPaths(async (paths) => {
            await writeFile(paths.pidPath, `${process.pid}\n`, 'utf8')
            assert.equal(runsDaemonStart(process.pid), false)
            assert.equal(await runningDaemonPid(paths), null)
        })
        await withDaemonLike(
            async (shell) => {
                await withPaths(async (paths) => {
                    await writeFile(paths.pidPath, `${shell}\n`, 'utf8')
                    assert.equal(runsDaemonStart(shell), false)
                    assert.equal(await runningDaemonPid(paths), null)
                })
            },
            [
                '-e',
                'setInterval(() => {}, 1 << 30)',
                'mf daemon start --foreground'
            ]
        )
    }
)

// The kernel's btime moves forward by every stretch a VM spent paused, so a
// daemon running since boot can read as started after its own pid file.
// Seen on prod [2026-12-10]: `daemon stop` on such sandboxes reported nothing
// running and left the daemon serving an expired token.
test(
    'on Linux a daemon start keeps its pid file whatever the clocks say',
    {
        skip: process.platform !== 'linux'
    },
    async () => {
        await withDaemonLike(async (daemon) => {
            await withPaths(async (paths) => {
                await writeFile(paths.pidPath, `${daemon}\n`, 'utf8')
                const longAgo = new Date(Date.now() - 86_400_000)
                await utimes(paths.pidPath, longAgo, longAgo)
                assert.equal(runsDaemonStart(daemon), true)
                assert.equal(await runningDaemonPid(paths), daemon)
            })
        })
    }
)

test('stale metadata from a previous process with the same PID does not block startup', async () => {
    await withPaths(async (paths) => {
        const oldInstance = randomUUID()
        await mkdir(`${paths.pidPath}.locks`)
        await writeFile(
            join(`${paths.pidPath}.locks`, 'owner.json'),
            JSON.stringify({ pid: process.pid, instanceId: oldInstance })
        )
        await writeFile(paths.pidPath, String(process.pid))
        const current = await claimDaemonPid(process.pid, paths)
        try {
            assert.notEqual(current.instanceId, oldInstance)
            assert.equal(await readDaemonPid(paths), process.pid)
        } finally {
            await current.release()
        }
    })
})

test('clearDaemonPid only removes the pid it owns', async () => {
    await withPaths(async (paths) => {
        await writeFile(paths.pidPath, `${process.pid}\n`, 'utf8')

        await clearDaemonPid(process.pid + 1, paths)
        assert.equal(await readDaemonPid(paths), process.pid)

        await clearDaemonPid(process.pid, paths)
        assert.equal(await readDaemonPid(paths), null)
    })
})
