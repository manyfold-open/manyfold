---
'@manyfold/cli': patch
---

On Linux, `mf daemon stop` and `mf daemon start` recognise a running daemon by its command line instead of comparing its start time with the pid file. On VMs that had been suspended, the kernel clock skew made a running daemon look stale, so `stop` reported nothing running and left it alive.
