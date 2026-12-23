import { describe, expect, test } from 'bun:test';
import { en, zhCN, resolveLocale, translate, formatNumber } from '../display-locale.js';

describe('display locale', () => {
  test('defaults to English and falls back for unsupported locales and missing keys', () => {
    expect(resolveLocale(undefined)).toBe('en');
    expect(resolveLocale('fr')).toBe('en');
    expect(translate('fr', 'interaction.confirm')).toBe(en['interaction.confirm']);
    expect(translate('zh-CN', 'missing', {}, { en: { missing: 'English fallback' }, 'zh-CN': {} })).toBe('English fallback');
  });

  test('resources have matching keys and named placeholders', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
      expect(placeholders(zhCN[key])).toEqual(placeholders(en[key]));
    }
  });

  test('formats numbers and preserves interpolated Unicode data', () => {
    const original = zhCN['interaction.confirm'];
    expect(translate('zh-CN', 'message.withValue', { value: original })).toContain(original);
    expect(formatNumber('zh-CN', 1234.5)).toBe(new Intl.NumberFormat('zh-CN').format(1234.5));
  });
});

test('recognizes only explicit locale commands', async () => {
  const { parseLocaleCommand } = await import('../display-locale.js');
  expect(parseLocaleCommand('/locale zh-CN')).toEqual({ locale: 'zh-CN' });
  expect(parseLocaleCommand('/locale en')).toEqual({ locale: 'en' });
  expect(parseLocaleCommand('/locale fr')).toEqual({ error: true });
  expect(parseLocaleCommand('/locale-extra en')).toBeNull();
  expect(parseLocaleCommand('ordinary input')).toBeNull();
});

test('never exposes an unknown message key', () => {
  expect(translate('zh-CN', 'unknown.message')).not.toBe('unknown.message');
  expect(translate('zh-CN', 'unknown.message').length).toBeGreaterThan(0);
});

test('localizes built-in command help while retaining contributed descriptions', async () => {
  const { commandDescription } = await import('../plugins/command-plugin.js');
  expect(commandDescription('/help', 'List all available commands', 'zh-CN')).not.toBe('List all available commands');
  expect(commandDescription('/external', 'Original description', 'zh-CN')).toBe('Original description');
});

test('localizes status and formats display numbers without changing values', async () => {
  const { statusBadge, formatTokenUsage } = await import('../components/session-header.js');
  expect(statusBadge('running', true, 'zh-CN').label).not.toBe(statusBadge('running', true, 'en').label);
  expect(formatTokenUsage({ inputTokens: 12345, outputTokens: 11 }, 'zh-CN')).toContain('12.3');
});

test('formats display dates according to the selected locale', async () => {
  const { formatDate } = await import('../display-locale.js');
  const date = new Date('2020-05-12T12:00:00Z');
  const options = { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' } as const;
  expect(formatDate('zh-CN', date, options)).toBe(new Intl.DateTimeFormat('zh-CN', options).format(date));
});

test('change review localizes its own labels and preserves filenames and evidence', async () => {
  const { formatChangeReview } = await import('../change-review.js');
  const review = { files: [], runs: [], truncated: true, untrackedCommands: 0 };
  const selection = /^()$/.exec('')!;
  expect(formatChangeReview(review, selection, 'zh-CN')).not.toContain('Agent history');
  expect(formatChangeReview(review, selection, 'zh-CN')).toContain(zhCN['changes.truncated']);
});

test('inspection labels keep identifiers and user content intact', async () => {
  const { localizeContextRow, localizeReceipt } = await import('../display-inspection.js');
  const identifier = 'tool-abc-17';
  const row = `#42 · Run 99 · Tool ${identifier}`;
  expect(localizeContextRow(row, 'zh-CN')).toContain(identifier);
  expect(localizeContextRow(row, 'zh-CN')).not.toContain('Run');
  const item = { inputId: identifier, message: zhCN['picker.title'], acceptedAt: 0, admissionSequence: 1, state: 'queued', runId: 99, mode: 'steer', delivery: 'accepted' } as const;
  expect(localizeReceipt(item, 'zh-CN')).not.toContain('Queued');
  expect(localizeReceipt(item, 'zh-CN')).toContain('99');
  expect(item.message).toBe(zhCN['picker.title']);
});

test('localizes tagged TUI errors without rewriting upstream errors', async () => {
  const { TuiDisplayError, displayErrorMessage } = await import('../display-error.js');
  const original = new Error('E123 original');
  expect(displayErrorMessage(original, 'zh-CN')).toBe('E123 original');
  expect(displayErrorMessage(new TuiDisplayError('host.closed', 'TUI session authority is closed'), 'zh-CN')).toBe(zhCN['host.closed']);
});

test('formats context counts for display while preserving event identifiers', async () => {
  const { localizeContextRow } = await import('../display-inspection.js');
  const output = localizeContextRow('#12345 · Run 99 · Request 7: 12345 duplicates in messages 1–2 · 23456 characters saved', 'zh-CN');
  expect(output).toContain('#12345');
  expect(output).toContain(new Intl.NumberFormat('zh-CN').format(12345));
  expect(output).toContain(new Intl.NumberFormat('zh-CN').format(23456));
});

test('inherited keys are not messages', () => {
  expect(translate('en', 'toString')).toBe(en['message.unavailable']);
});
