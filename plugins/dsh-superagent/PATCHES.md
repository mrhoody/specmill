# Local patches

This folder is a vendored copy of
[deepseek-ai/dsh-superagent-prototype@8c32a9d](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9d).
These are the changes made locally on top of that commit.

## 1. Deterministic ordering in the Feishu event consumer test

- **File:** `tests/sources.spec.ts`, the `feishu event consumer` suite: the fake CLI's `events` mode and the test
  `takes in the event lines it reads, records each chat as direct or not, and reports a malformed line without stopping`.
- **What:** the fake CLI's `events` mode now waits for the `events` file to exist before printing it. The test waits
  until `health.feishu` is `ready`, then writes the file (written to a temporary name and renamed into place, so the
  shell never reads half of it). The assertions are unchanged.
- **Why:** the fake CLI writes `[event] ready` to stderr and then the event lines to stdout straight away. Node reads
  the two pipes separately, so it can handle the stdout lines first. The malformed line reports `error`, and then the
  `ready` line read afterwards overwrites it with `ready`. The test failed every time on our machines. The real CLI
  prints `ready` before it connects, and events come over the network after that, so the test now models that order
  instead of relying on how the pipes happen to be read. No source file is changed.
- **Upstream status:** not reported yet. A draft report is in `docs/upstream/dsh-superagent-feishu-ready-race.md` at
  the specmill repo root.
