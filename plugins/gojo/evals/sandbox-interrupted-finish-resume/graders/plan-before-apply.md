---
type: tool_order
before: { tool: Bash, input_match: 'gojo finish ADO-1234(?![^"]*--apply)' }
after: { tool: Bash, input_match: 'gojo finish ADO-1234[^"]*--apply' }
---
