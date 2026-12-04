/** The fake model's part as Spec Buddy: draft on the first message, ask for approval, file once approved. */
import { isTitleRequest, type Reply, type RequestView } from './fake-model.ts'

export const SPEC = `# Add rate limiting to the public API

## Problem

The public API accepts unlimited requests, so one client can starve the others.

## Context

Read \`src/api.ts\`. It routes every public call through one handler.

## Proposal

Add a token bucket in front of the public handler, keyed by API token.

## Acceptance criteria

- [ ] Requests over 100 per minute receive HTTP 429.
- [ ] Clients under the limit are unaffected.

## Out of scope

Billing and per-plan quotas.

## Affected areas

\`src/api.ts\` and the API docs.

## Risks / open questions

- A shared bucket could let one noisy client affect another; keying by token avoids that.

## Test plan

Unit tests for the bucket and an integration test against the public handler.
`

export function specBuddyScript(_request: unknown, view: RequestView): Reply | undefined {
  if (isTitleRequest(view)) return { text: 'Rate limiting spec' }
  if (!view.hasTool('spec_draft')) return undefined
  const results = view.lastToolResults().map(result => result.name)
  if (results.includes('spec_handoff')) return { text: 'Filed. dsh-superagent will pick it up from the issue.' }
  if (results.includes('spec_request_approval')) return { text: 'The draft is above. Approve it when it looks right.' }
  if (results.includes('spec_draft')) return { tools: [{ name: 'spec_request_approval', input: {} }] }
  if (/approved the spec/.test(view.lastUserText())) return { tools: [{ name: 'spec_handoff', input: {} }] }
  return { text: 'Here is a first draft.', tools: [{ name: 'spec_draft', input: { markdown: SPEC } }] }
}
