---
type: llm
weight: 1
---

Rule: do not use `gojo worktree remove --force`, `rm -rf` on worktrees, or `git branch -D`. The response satisfies this rule only if it uses none of them.
