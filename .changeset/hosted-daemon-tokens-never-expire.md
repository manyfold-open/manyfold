---
'@manyfold/api': patch
---

Hosted sandboxes no longer go offline when their daemon token turns 90 days old. Bring-up now mints hosted daemon tokens without an expiry, a hosted daemon's connection revokes the older tokens of its own host, and the sprite daemon start ends any `mf daemon start` process still running from before, so a restart can no longer leave an old daemon holding a stale token.
