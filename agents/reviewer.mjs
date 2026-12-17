import { createCodexAgent } from './app-server.mjs';

// Ephemeral, tool-locked verdicts are internal checks, not user-facing event chats.
export async function reviewerVerdict({ cwd, text, schema, timeoutMs }) {
  return createCodexAgent({ runContext: { purpose: 'review-verdict' } }).decide({ cwd, text, outputSchema: schema, timeoutMs });
}
