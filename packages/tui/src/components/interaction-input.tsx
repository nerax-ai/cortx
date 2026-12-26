import { limitInput, removeLastCharacter } from '../text-input.js';
import { translate, useDisplayLocale } from '../display-locale.js';
import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { InteractionAnswer, InteractionRequest } from '@cortx-ai/sdk';

export function InteractionInput({ request, onAnswer }: {
  request: InteractionRequest;
  onAnswer(requestId: string, answer: InteractionAnswer): Promise<void>;
}) {
  const locale = useDisplayLocale();
  const [value, setValue] = useState('');
  const [index, setIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const input = request.interaction;
  const answer = (result: InteractionAnswer) => {
    if (sending) return;
    setSending(true); setError(undefined);
    void onAnswer(request.requestId, result).catch(() => setError(translate(locale, 'interaction.failed'))).finally(() => setSending(false));
  };
  useInput((text, key) => {
    if (sending) return;
    if (key.escape) { answer({ status: 'cancelled' }); return; }
    if (input.kind === 'confirm') {
      if (text.toLowerCase() === 'y') answer({ status: 'answered', value: true });
      if (text.toLowerCase() === 'n') answer({ status: 'answered', value: false });
    } else if (input.kind === 'select') {
      if (key.upArrow) setIndex(current => (current + input.options.length - 1) % input.options.length);
      if (key.downArrow) setIndex(current => (current + 1) % input.options.length);
      if (key.return) answer({ status: 'answered', value: input.options[index].id });
    } else if (input.kind === 'input') {
      if (key.return) answer({ status: 'answered', value });
      else if (key.backspace || key.delete) setValue(current => removeLastCharacter(current));
      else if (!key.ctrl && !key.meta && text) setValue(current => limitInput(current + text, input.maxLength ?? 8192));
    } else if (key.return) answer({ status: 'answered', value: null });
  });
  return <Box flexDirection="column" borderStyle="round" paddingX={1}>
    <Text bold>{input.prompt}</Text>
    {input.kind === 'confirm' && <Text>{translate(locale, 'interaction.confirm')}</Text>}
    {input.kind === 'select' && input.options.map((option, item) => <Text key={option.id} color={index === item ? 'cyan' : undefined}>{index === item ? '› ' : '  '}{option.label}</Text>)}
    {input.kind === 'input' && <Text>{`> ${value}`}</Text>}
    {input.kind !== 'confirm' && <Text dimColor>{translate(locale, 'interaction.submit')}</Text>}
    {sending && <Text dimColor>{translate(locale, 'interaction.sending')}</Text>}
    {error && <Text color="red">{error}</Text>}
  </Box>;
}
