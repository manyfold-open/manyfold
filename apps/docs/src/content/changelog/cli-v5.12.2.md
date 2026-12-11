---
version: '5.12.2'
date: '2026-12-11'
---

A daemon updating itself on Linux no longer gives up when its new binary is
briefly busy.

Before replacing itself, the daemon runs the new binary once to check its
version. If a process the daemon was starting at that moment still held the
freshly written file open, Linux refused to run it with "text file is busy",
and the update failed until the next attempt. The check now waits a moment
and tries again, a few times, for that error only.
