# [MEDIUM] Workspace containment can be raced before directory collection

**File:** [`packages/cli/src/mcp.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/packages/cli/src/mcp.ts#L382-L415) (lines 382, 383, 384, 386, 390, 413, 414, 415)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

resolveDirectory canonicalizes the requested directory and confirms it is under the workspace, but then returns only its path string. deployHandler passes that string to collectDirectory, which resolves and opens the path again. A process able to modify the workspace can rename the checked directory and replace it with a symlink to an outside directory between these operations. The second resolution then treats the outside directory as the bundle root, allowing files such as SSH keys or credentials to be deployed. This defeats the explicit prompt-injection confinement boundary.

## Recommendation

Make workspace containment part of collection itself and preserve filesystem object identity across validation and use. Traverse from an opened workspace/root directory using descriptor-relative operations with no-follow semantics, or otherwise stage an immutable snapshot while verifying every opened object remains beneath the allowed root. Do not pass a previously validated path string to code that resolves it again.

## Revalidation

**Verdict:** true-positive

`resolveDirectory` canonicalizes the workspace and requested directory and correctly rejects a target whose resolved path is already outside the workspace. It then returns only the resolved pathname string, with no open descriptor or filesystem identity carried into collection. A concurrent process can rename the checked directory and place a symlink at the same pathname before `collectDirectory` performs its own `realpath`. That second resolution accepts the outside directory as the new bundle root because `collectDirectory` has no workspace parameter or containment check. Files such as `id_rsa` or `credentials` do not begin with a dot and can then survive the bundle exclusions, be read by `toFormData`, and be deployed. Although exploitation requires concurrent workspace mutation, the code explicitly presents this check as the MCP prompt-injection confinement boundary, so such a swap defeats a security guarantee rather than merely changing normal input. The implementation has remained structurally unchanged since the MCP deployment feature was introduced.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
