# [MEDIUM] AI request size limits are enforced only after the full body is buffered

**File:** [`workers/api/src/platform/ai.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/ai.ts#L126-L714) (lines 126, 136, 146, 152, 581, 589, 712, 714)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

checkLength only rejects a declared Content-Length above the limit; an absent or non-numeric value passes. The route then calls c.req.text() before parseChat or parseImage reaches the byte-length check in parseBody. An authenticated viewer can therefore submit an oversized chunked request and force the Worker to buffer it in memory despite the nominal 64 KiB/8 KiB limits. The AI rate limiter is reached only later inside chat or prepare, so rejected oversized bodies do not consume that quota. Repeated requests can exhaust isolate memory and disrupt the API.

## Recommendation

Read request bodies incrementally through a bounded stream reader, canceling the stream as soon as the applicable byte limit is exceeded. Keep the Content-Length fast rejection, but do not rely on it. Consider applying a lightweight authenticated endpoint rate limit before reading the body.

## Revalidation

**Verdict:** true-positive

The current AI routes authenticate with `requireWrite` before reading the body, so anonymous exploitation is prevented, but the stated size-limit bypass remains. `checkLength` treats an absent header as zero, allowing a chunked or otherwise lengthless request to proceed. `readText` then calls Hono's `c.req.text()`, which ultimately buffers the complete raw body, and only afterward does `parseBody` measure it with `TextEncoder` and reject it. That measurement also allocates an encoded copy before JSON decoding, increasing peak memory use. The AI request-count limiter is invoked only inside `chat` or `generateImage` after parsing, so a request rejected by `parseChat` or `parseImage` consumes no AI quota. A logged-in viewer can repeatedly stream bodies far larger than 64 KiB or 8 KiB without `Content-Length`, causing each request to be fully buffered while never reaching the limiter. Neither the parent Hono app nor the platform sub-app installs a framework body-limit middleware. Recent history changed AI providers and refactored parsing but did not add bounded streaming, so the issue is not fixed.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
