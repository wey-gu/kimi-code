---
'@moonshot-ai/core': patch
---

Populate `tool.ended.result` at the source for every tool exit and make core the single source of `turn.ended` `durationMs`, `stopReason` (reserved for `prompt_only`, `stop_turn`, and `toolDedupe`), and `requestId` (including failed-request extraction and clearing on aborted or prompt-only turns).
