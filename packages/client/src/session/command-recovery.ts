import { CortxApiError } from './api-client.js';
import { RemoteRuntimeError } from './remote-runtime-client.js';
import { ClientCommandNotSentError } from '../profile/runtime.js';

// One transient UI choice, not a receipt or an authorization. Dedicated
// interaction answers and proposal approvals deliberately have no variant here.
export type RecoverableSessionCommand =
  | { readonly action: 'prompt' | 'follow-up' | 'steer'; readonly message: string }
  | { readonly action: 'resume' | 'abort' };

export interface SessionCommandRecovery {
  readonly sessionId: string;
  readonly generation: number;
  readonly command: RecoverableSessionCommand;
}

export type CommandRecoveryChoice = 'retry' | 'new-confirmed' | 'cancel';

export function commandOutcomeUnknown(error: unknown): boolean {
  if (error instanceof ClientCommandNotSentError) return false;
  if (error instanceof CortxApiError || error instanceof RemoteRuntimeError) {
    return error.status >= 500 || error.details?.reason === 'command_receipt_unavailable'
      || error.details?.expectedRuntimeIncarnation !== undefined;
  }
  // Called only around an attempted remote command, not validation or UI setup.
  return true;
}
