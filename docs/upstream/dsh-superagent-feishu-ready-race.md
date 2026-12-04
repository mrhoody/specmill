# Draft upstream issue (not filed)

Target: deepseek-ai/dsh-superagent-prototype, seen at commit 8c32a9d.

## Title

Feishu consumer test "reports a malformed line without stopping" fails: a `[event] ready` read late overwrites the error

## Repro

```sh
pnpm install
npx vitest run tests/sources.spec.ts -t 'malformed line'
```

Result (fails every time on Linux, Node 22):

```
AssertionError: expected { state: 'ready', … } to match object { state: 'error', … }
-   "detail": StringContaining "JSON",
-   "state": "error",
+   "detail": "Listening for bot events",
+   "state": "ready",
 ❯ tests/sources.spec.ts:1097:27
```

## Cause

In `src/sources/feishu-loops.ts`, `consume()` reads the CLI's stdout (event JSON) and stderr (`[event] ready`, warnings)
with two separate `readline` interfaces. Writes to two different pipes have no ordering that the reader can see.

In the test, the fake CLI's `events` mode runs `echo '[event] ready' >&2; cat events` with no pause. Both pipes are
usually readable by the time Node polls them, and the stdout callback runs first. The `not json` line reports
`{ state: 'error', detail: 'SyntaxError: … JSON …' }`. Then the stderr callback handles `[event] ready` and reports
`{ state: 'ready', detail: 'Listening for bot events' }`, which replaces the error.

The real CLI prints `[event] ready` once connected, and events come over the network later, so production should
almost never hit this. It could only happen if the first event, malformed, were read in the same poll as `ready`.

## Proposed fix

Make the test fixture match the real CLI's order instead of depending on how the pipes are read:

- In the fake CLI's `events` mode, wait for the `events` file before printing it:
  `until [ -f "$dir/events" ]; do sleep 0.05; done; cat "$dir/events"`.
- In the test, wait for `health.feishu.state === 'ready'`, then write the events file (to a temporary name, then
  rename it into place).

The assertion stays the same. We carry this change locally. With it, the test passed 6 times out of 6 on its own
and also passes in the full suite.

Optional hardening in the source (not needed for the test): in `consume()`, report `ready` only if no stdout line has
been handled yet. Or keep the last stdout error and don't let a later `ready` replace it during the same run.
