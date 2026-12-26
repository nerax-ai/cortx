import type { InteractionRequest } from '@cortx-ai/sdk';
import { stableJson } from '../shared/stable-json.js';

/** Request identity is JSON content, not the field order chosen by a transport. */
export function interactionRequestKey(request: InteractionRequest | undefined): string {
  return stableJson(request ?? null);
}
