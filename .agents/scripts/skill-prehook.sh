#!/usr/bin/env bash
set -e

# Read Antigravity context from stdin
INPUT=$(cat)

# Extract invocation number if available
INVOCATION_NUM=1
if command -v jq >/dev/null 2>&1; then
  INVOCATION_NUM=$(echo "$INPUT" | jq -r '.invocationNum // 1' 2>/dev/null || echo 1)
fi

# Only inject on the initial turn of a request (invocationNum <= 1)
if [ "$INVOCATION_NUM" -le 1 ]; then
  cat << 'JSON'
{
  "injectSteps": [
    {
      "ephemeralMessage": "Before addressing any task or non-trivial request, check the available skills catalog and consult using-agent-skills to select the right workflow."
    }
  ]
}
JSON
else
  cat << 'JSON'
{
  "injectSteps": []
}
JSON
fi
