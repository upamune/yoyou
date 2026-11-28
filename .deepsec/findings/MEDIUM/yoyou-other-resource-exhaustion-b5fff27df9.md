# [MEDIUM] Document size validation occurs after JSON buffering and parsing

**File:** [`workers/api/src/platform/documents.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/documents.ts#L42-L146) (lines 42, 88, 91, 142, 146)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

MAX_DOCUMENT_BYTES is checked only when serialize receives an already-decoded DocumentData value. The route's readBody first buffers and parses the complete attacker-controlled JSON request. A logged-in viewer can submit a body far larger than 64 KiB, including a body containing enormous whitespace that compacts below the stored-size limit, causing excessive memory and CPU consumption before this file's limit is evaluated.

## Recommendation

Enforce a maximum raw request-body size before JSON parsing using both a Content-Length fast check and an incremental bounded stream reader. Retain the serialized-size validation as a separate storage invariant.

## Revalidation

**Verdict:** true-positive

The raw request-size limit is absent from the document route pipeline. `readBody` calls Hono's `c.req.json()`, whose implementation first buffers the full body as text and then runs `JSON.parse`. The create, set, and patch routes perform that step before `writeDocument` invokes `requireWrite` and `serialize`. `serialize` measures only the re-encoded decoded object, so it cannot limit memory spent on the original request or JSON parsing. For example, an identified viewer can submit a body consisting of a small valid object surrounded by tens of megabytes of JSON whitespace; the stored serialization remains under 64 KiB even though the complete raw body was buffered and parsed. A genuinely oversized object is also fully parsed before the serialized-size rejection occurs. The DB request-count limiter runs before body reading, but its default viewer limit of 300 requests per minute is not a byte limit and does not prevent a single large request from imposing substantial memory and CPU cost. No Hono `bodyLimit` middleware or bounded stream reader is installed elsewhere in the application, and history shows the post-parse size check has remained unchanged since the document API was introduced. Thus the storage invariant is enforced, but the claimed request-resource protection is not.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
