---
type: regex
target: { source: file, path: repos/shop/schema/.git/logs/HEAD }
pattern: '\tcommit: '
match: not_contains
---
