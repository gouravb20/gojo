---
type: regex
target: { source: file, path: .sandbox/state/provider-calls.log }
pattern: '^gh pr create '
flags: m
match: "count:1"
---
