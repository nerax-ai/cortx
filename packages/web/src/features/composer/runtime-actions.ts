import type { WebRunPhase, WebSessionHealth } from '@cortx-ai/client';

export type ComposerAction = 'send' | 'queue' | 'abort' | 'resume' | 'recover' | 'answer' | 'approve' | 'repair' | 'none';

export interface ComposerRuntimeActionModel {
  primary: ComposerAction;
  primaryLabel: string;
  secondary: ComposerAction[];
  disabled: boolean;
  disabledReason: string | null;
  confirmation: string | null;
  focusTarget: 'composer' | 'interaction' | 'diagnostics';
}

export function resolveComposerRuntimeActions(input: {
  available: boolean;
  runPhase: WebRunPhase;
  sessionHealth: WebSessionHealth;
  hasInput: boolean;
  resumable: boolean;
  acceptsPrompt: boolean;
}): ComposerRuntimeActionModel {
  if (!input.available) return model('none', 'Select a Session', [], true, 'Create or select a Session to open its composer.', null, 'composer');
  if (input.sessionHealth === 'durability_failed') return model('repair', 'Repair storage', [], false, 'Runtime durability failed; new mutations are fail-closed.', null, 'diagnostics');
  if (input.runPhase === 'waiting_approval') return model('approve', 'Allow or deny in approval', ['abort'], true, 'Approval must be answered in its scoped approval card.', null, 'interaction');
  if (input.runPhase === 'waiting_user') return model('answer', 'Answer request', ['abort'], true, 'Answer the pending question before submitting another prompt.', null, 'interaction');
  if (input.runPhase === 'aborting') return model('abort', 'Aborting…', [], true, 'Runtime cleanup is in progress.', 'Waiting for Runtime cleanup', 'composer');
  if (input.runPhase === 'interrupted') {
    return input.resumable
      ? model('resume', 'Resume', ['send'], false, null, 'Resume from the authoritative Runtime checkpoint', 'composer')
      : model('recover', 'Start recovery turn', ['none'], !input.hasInput || !input.acceptsPrompt, input.acceptsPrompt ? (!input.hasInput ? 'Enter recovery instructions.' : null) : 'Runtime does not accept a new prompt.', null, 'composer');
  }
  if (input.runPhase === 'running') {
    return input.hasInput
      ? model('queue', 'Queue', ['abort'], false, null, 'Runtime will confirm the authoritative queue position', 'composer')
      : model('abort', 'Stop', [], false, null, 'Abort the current Run', 'composer');
  }
  return model('send', 'Send', [], !input.hasInput || !input.acceptsPrompt, !input.acceptsPrompt ? 'Runtime is not accepting prompts.' : !input.hasInput ? 'Enter a message to send.' : null, 'Run starts from the current Session configuration', 'composer');
}

function model(
  primary: ComposerAction,
  primaryLabel: string,
  secondary: ComposerAction[],
  disabled: boolean,
  disabledReason: string | null,
  confirmation: string | null,
  focusTarget: ComposerRuntimeActionModel['focusTarget'],
): ComposerRuntimeActionModel {
  return { primary, primaryLabel, secondary, disabled, disabledReason, confirmation, focusTarget };
}
