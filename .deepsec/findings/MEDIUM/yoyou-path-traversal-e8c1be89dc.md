# [MEDIUM] Deferred path-based reads permit symlink-swap file exfiltration

**File:** [`packages/cli/src/bundle.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/packages/cli/src/bundle.ts#L174-L394) (lines 174, 179, 181, 262, 266, 268, 271, 274, 277, 391, 392, 394)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

Directory entries and symlink targets are inspected during collection, but fileEntry stores a pathname and defers readFile until toFormData runs. For ordinary files, the stale Dirent type is trusted and the lstat result is not even checked again for isFile(). An attacker able to mutate the deployment directory can let a benign regular file pass enumeration and size validation, then replace it with a symlink to an outside secret before the deferred read. readFile follows the new symlink and uploads its contents. The same time-of-check/time-of-use gap also bypasses the per-file and total-size limits, potentially causing excessive memory use.

## Recommendation

Open each file with no-follow semantics while traversing, validate its type and size with fstat, and read from that same FileHandle into the immutable bundle rather than reopening by pathname. Directory traversal should likewise use descriptor-relative operations so parent components cannot be swapped. Recompute limits from the bytes actually captured.

## Revalidation

**Verdict:** true-positive

`collectDirectory` records each file as an `UploadEntry` whose `load` effect retains only a pathname and defers `readFile` until `toFormData`. For an ordinary file, the `Dirent` result is checked before `lstat`, but the returned `lstat` value is used only for its size and is not rechecked with `isFile()`. A concurrent writer can therefore replace the file with a symlink either before that `lstat` or at any point before the deferred load. Node's `readFile(path)` follows the replacement symlink, allowing a small outside secret readable by the CLI user to be uploaded under the original site path. Entries initially reached through allowed symlinks retain a canonical target pathname but remain vulnerable if that target or one of its parent components is replaced. Per-file and total validation uses the earlier sizes rather than the bytes loaded into each Blob, so the same race can also bypass local memory limits, even though server-side limits may later reject the request. The CLI and MCP deployment paths both use this collection-then-load design, and the relevant code remains unchanged since its introduction.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-15)
