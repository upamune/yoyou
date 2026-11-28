# [MEDIUM] Project-controlled symlinks can redirect init writes outside the project

**File:** [`packages/cli/src/init.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/packages/cli/src/init.ts#L60-L146) (lines 60, 65, 69, 88, 100, 110, 137, 146)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The init command reads and writes its target paths with readFile/writeFile without checking whether the target or any parent component is a symbolic link. A malicious repository can contain a symlink such as `.mcp.json` pointing to a writable JSON file outside the project. If that JSON does not already define `mcpServers.yoyou`, the force check at line 137 does not stop the operation, and line 146 rewrites the symlink target even without `--force`. Similarly, `--force` causes symlinked skill files to be overwritten at line 100. This violates the command's project-directory boundary and allows an attacker-controlled checkout to modify or corrupt arbitrary files accessible to the user running `yoyou init`.

## Recommendation

Resolve the project root and destination parent directories to real paths and verify that every destination remains beneath the resolved root. Reject symlinks in destination components using lstat. Write through a newly created temporary file in the verified parent directory and atomically rename it over the destination so an existing leaf symlink is replaced rather than followed. Recheck containment immediately before the rename to limit TOCTOU exposure.

## Revalidation

**Verdict:** true-positive

`initProject` constructs destinations with `path.join` and uses `readFile`, recursive `mkdir`, and `writeFile` without inspecting any component with `lstat` or resolving containment. An attacker-controlled checkout can therefore contain a leaf or parent symlink that directs these operations outside the requested project root. In particular, a `.mcp.json` symlink to an outside valid JSON object without `mcpServers.yoyou` passes the non-force checks and is rewritten with the added server entry. Existing skill-file symlinks are overwritten with `--force`, while dangling leaf symlinks or symlinked parent directories can also create files outside the project without requiring an existing destination. The `existing !== null` checks only protect content the command considers user-modified; they do not verify the destination's filesystem identity or location. `writeFile` follows the symlink and truncates the resolved target rather than atomically replacing the link itself. No current or historical follow-up adds containment, no-follow opening, or atomic rename protection.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
