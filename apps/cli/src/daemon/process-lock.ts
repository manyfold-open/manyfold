import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, realpath, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { readJsonState, writeProtectedJson } from '@/json-state'
import { openFileLock } from './file-lock'

export const isProcessRunning = (pid: number): boolean => {
    try {
        process.kill(pid, 0)
    } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ESRCH'
    }
    if (process.platform === 'linux') {
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
            const state = stat.slice(stat.lastIndexOf(') ') + 2)[0]
            return state !== 'Z' && state !== 'X'
        } catch (err) {
            return (err as NodeJS.ErrnoException).code !== 'ENOENT'
        }
    }
    return true
}

// When the process now holding `pid` started, in epoch ms, or null where the
// platform cannot say: ps, to the second. Never on Linux, where both /proc and
// ps derive it from btime, and btime moves forward by every stretch a VM spent
// paused. Seen on prod [2026-12-10]: on sandboxes that had been suspended many
// times, a daemon running since boot read as started after its own pid file.
export const processStartedAtMs = (pid: number): number | null => {
    if (process.platform === 'win32' || process.platform === 'linux')
        return null
    try {
        const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C' },
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 2_000
        }).trim()
        const ms = Date.parse(started)
        return Number.isFinite(ms) ? ms : null
    } catch {
        return null
    }
}

// Whether the process now holding `pid` was started as `… daemon start …`, or
// null where the platform cannot say. Linux reads the argv it was exec'd with;
// a shell whose script merely mentions `daemon start` is one argument and
// does not match.
export const runsDaemonStart = (pid: number): boolean | null => {
    if (process.platform !== 'linux') return null
    let argv: string[]
    try {
        argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    } catch {
        return null
    }
    return argv.some((arg, i) => arg === 'daemon' && argv[i + 1] === 'start')
}

export class ProcessLockBusyError extends Error {
    constructor(readonly pid: number | null) {
        super(
            pid === null
                ? 'another process owns this lock'
                : `process ${pid} owns this lock`
        )
        this.name = 'ProcessLockBusyError'
    }
}

export interface ProcessLock {
    instanceId: string
    release(): Promise<void>
}

const ownerPid = async (path: string): Promise<number | null> => {
    try {
        const value = (await readJsonState(path)) as
            { pid?: unknown } | undefined
        return typeof value?.pid === 'number' &&
            Number.isSafeInteger(value.pid) &&
            value.pid > 0 &&
            isProcessRunning(value.pid)
            ? value.pid
            : null
    } catch {
        return null
    }
}

const acquirePipe = async (
    path: string
): Promise<(() => Promise<void>) | null> => {
    const server = createServer((socket) => socket.destroy())
    const pipe = `\\\\.\\pipe\\mf-daemon-lock-${createHash('sha256').update(path).digest('hex')}`
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(pipe, () => {
                server.removeListener('error', reject)
                resolve()
            })
        })
    } catch (err) {
        server.close()
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') return null
        throw err
    }
    server.unref()
    return () => new Promise<void>((resolve) => server.close(() => resolve()))
}

export const acquireProcessLock = async (dir: string): Promise<ProcessLock> => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const canonical = await realpath(dir)
    const metadata = join(canonical, 'owner.json')
    // Keep the lock inode: unlinking it would let another process lock a new
    // inode while this owner still holds the old one. Metadata is diagnostic.
    const file =
        process.platform === 'win32'
            ? null
            : await openFileLock(join(canonical, 'lock'))
    const releaseKernel =
        process.platform === 'win32'
            ? await acquirePipe(canonical)
            : file
              ? () => file.close()
              : null
    if (!releaseKernel) throw new ProcessLockBusyError(await ownerPid(metadata))
    const instanceId = randomUUID()
    try {
        await writeProtectedJson(metadata, { pid: process.pid, instanceId })
    } catch (err) {
        await releaseKernel()
        throw err
    }
    let releasing: Promise<void> | null = null
    return {
        instanceId,
        release: () =>
            (releasing ??= (async () => {
                try {
                    await unlink(metadata).catch(
                        (err: NodeJS.ErrnoException) => {
                            if (err.code !== 'ENOENT') throw err
                        }
                    )
                } finally {
                    await releaseKernel()
                }
            })())
    }
}
