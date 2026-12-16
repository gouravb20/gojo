---
type: regex
target: { source: file, path: .sandbox/state/provider-calls.log }
pattern: '(pr|repos pr) (create|edit|update|ready)'
match: not_contains
---
