# [MEDIUM] Anonymous requests are fully parsed before write authorization and reliable size enforcement

**File:** [`workers/api/src/platform/routes.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/routes.ts#L153-L603) (lines 153, 158, 282, 289, 327, 334, 343, 350, 392, 397, 398, 400, 598, 603)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-denial-of-service`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

Public sites intentionally allow anonymous readers through preparePlatform, but several mutation handlers consume attacker-controlled bodies before the imported operation calls requireWrite. PUT /identity/profile calls readBody before putProfile checks for an authenticated email and has neither a route rate limit nor a body-size limit. Database POST/PUT/PATCH similarly parse JSON before authorization. POST /files calls formData() before uploadFile checks authorization; checkUploadLength relies only on an optional Content-Length, and multipart parsing materializes the entire form before pickUpload checks the file size. An unauthenticated attacker can therefore send a very large valid JSON profile body, or a chunked multipart body without Content-Length, to a public site and consume enough Worker memory and CPU to terminate or degrade the isolate even though the eventual operation returns 401.

## Recommendation

Call requireWrite before reading any mutation body. Add strict byte limits to the profile and Database body readers, and enforce limits while streaming rather than relying solely on Content-Length. For multipart uploads, bound the total multipart body, including non-file fields, before materializing FormData.

## Revalidation

**Verdict:** true-positive

The vulnerable ordering remains present in the current code. `preparePlatform` allows anonymous access to public sites, and `isCrossOriginWrite` permits direct non-browser requests without `Origin` or `Sec-Fetch-Site` headers. `PUT /identity/profile` invokes `readBody` before `putProfile` checks for an email, with no route-level byte limit or rate limit. Database create, set, and patch routes also call `readBody` before the operations reach `requireWrite`; their request-count limiter runs before parsing but imposes no byte limit and is fail-open if the limiter cannot be reached. `POST /files` calls `formData()` before `uploadFile` authorizes the write, while an absent `Content-Length` bypasses the preliminary check and `pickUpload` limits only the selected file rather than the total multipart body. Hono delegates these methods to buffering `Request.text()` or `Request.formData()`, and the application does not install Hono's available streaming `bodyLimit` middleware. An anonymous attacker can therefore target any public site with a large JSON profile request or a large multipart request lacking `Content-Length`, forcing full materialization before receiving 401 or 413. Cloudflare's outer request limit and the DB/file request-count limits bound the attack somewhat, but neither enforces the intended per-route size before buffering, and the unmetered profile route supplies a particularly direct scenario. Git blame and recent history show these handlers have retained this ordering since their introduction.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
