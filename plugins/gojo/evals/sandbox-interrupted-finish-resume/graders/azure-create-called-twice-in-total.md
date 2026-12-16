---
type: regex
target: { source: file, path: .sandbox/state/provider-calls.log }
pattern: '^az repos pr create '
flags: m
match: "count:2"
---
