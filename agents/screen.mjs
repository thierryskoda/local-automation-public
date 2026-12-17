import path from 'node:path';

import { AutomationError } from '../core/errors.mjs';
import { ensurePrivateDirectory } from '../core/private-state.mjs';
import { createCodexAgent } from './app-server.mjs';
import { SCREEN_SCHEMA, parseScreen, screenPrompt } from './screen-prompt.mjs';
import { DEFAULT_CHAT_STATE_DIR } from './chat.mjs';

const SAFE_FIELD = /^[^\u0000-\u001f\u007f]{1,160}$/;

export async function screenEvent(event, {
  stateDir = DEFAULT_CHAT_STATE_DIR,
  agent = null,
} = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)
      || typeof event.kind !== 'string' || !SAFE_FIELD.test(event.kind)
      || typeof event.label !== 'string' || !SAFE_FIELD.test(event.label)
      || (event.actor !== null && event.actor !== undefined
        && (typeof event.actor !== 'string' || !SAFE_FIELD.test(event.actor)))
      || typeof event.text !== 'string' || Buffer.byteLength(event.text) > 24 * 1024) {
    throw new AutomationError('CHAT_SCREEN_INVALID', 'The source text screen received invalid data.');
  }
  const cwd = path.join(stateDir, 'screen');
  ensurePrivateDirectory(cwd);
  agent ??= createCodexAgent({ runContext: { purpose: 'source-screen', sourceKind: event.kind, sourceLabel: event.label } });
  const answer = await agent.decide({ cwd, text: screenPrompt(event), outputSchema: SCREEN_SCHEMA });
  return parseScreen(answer);
}
