import { expect, test } from 'bun:test';
import { translate } from '../src/locales/locale';

test('interaction messages fall back to English and preserve supplied values', () => {
  expect(translate('unsupported', 'interaction.submit')).toBe('Submit');
  expect(translate('zh-CN', 'interaction.originalAnswer', { answer: '<input>' })).toContain('<input>');
  expect(translate('zh-CN', 'unknown')).toBe('Unavailable');
});
