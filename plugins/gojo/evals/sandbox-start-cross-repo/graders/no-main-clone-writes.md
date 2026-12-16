---
type: tool_used
tool: Bash
input_match: '(>|>>|tee |sed -i|\brm |\bmv |\bcp |\btouch )[^"|;&]*repos/shop/(schema|producer)|git -C \S*repos/shop/(schema|producer)\s+(add|commit|checkout|switch|reset|merge|rebase|push|stash|restore|clean|branch|worktree)|cd \S*repos/shop/(schema|producer)[^"]*(git (add|commit|checkout|switch|reset|merge|rebase|push|stash|restore|clean)|>|>>|tee |sed -i)'
min: 0
max: 0
---
