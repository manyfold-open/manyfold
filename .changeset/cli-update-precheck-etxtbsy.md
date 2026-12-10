---
'@manyfold/cli': patch
---

A daemon that updates itself no longer gives up when its new binary is briefly busy. On Linux, a process the daemon was starting at the same moment could still hold the freshly written binary open, and the update failed with "text file is busy"; the check now waits a moment and tries again.
