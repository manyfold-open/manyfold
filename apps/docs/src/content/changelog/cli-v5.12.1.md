---
version: '5.12.1'
date: '2026-12-10'
---

Stopping the daemon on a Linux machine that has been suspended and resumed
now finds the daemon that is actually running.

The daemon's pid file was checked against the start time of the process
holding that pid. On a virtual machine that had been paused, the kernel's
boot-time clock moves forward, so a daemon running since boot looked as if it
had started after its own pid file. `mf daemon stop` then reported that
nothing was running and left the old daemon in place. On Linux the daemon is
now recognised by the command it was started with, `mf daemon start`, whatever
the clocks say.
