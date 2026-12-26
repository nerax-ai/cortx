import { inputReceiptLabel, type WebFollowUpAdmission } from '@cortx-ai/client';
import { formatNumber, translate, type DisplayLocale } from './display-locale.js';

export function localizeReceipt(item: WebFollowUpAdmission, locale: DisplayLocale): string {
  if (locale === 'en') return inputReceiptLabel(item);
  const t = (key: string, values?: Record<string, string | number>) => translate(locale, key, values);
  const status = item.delivery === 'included'
    ? t('inputs.included', { iteration: item.iteration ?? '?' })
    : t(`inputs.${item.delivery === 'accepted' || item.delivery === 'submitted' || item.delivery === 'rejected' || item.delivery === 'interrupted' || item.delivery === 'cancelled' ? item.delivery : 'unknown'}`);
  return t('inputs.run', { run: item.runId ?? '?', mode: t(item.mode === 'steer' ? 'inputs.steer' : 'inputs.followup'), status });
}

export function localizeContextTitle(title: string, locale: DisplayLocale): string {
  if (locale === 'en') return title;
  const match = /^(Estimated context|Latest input): (.+) tokens · window: (.+) · breakdown estimated$/.exec(title);
  if (!match) return title;
  const unknown = (value: string) => value === 'unknown' ? translate(locale, 'context.unknown') : /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? formatNumber(locale, Number(value)) : value;
  return translate(locale, match[1] === 'Estimated context' ? 'context.estimated' : 'context.latest', { used: unknown(match[2]), window: unknown(match[3]) });
}

export function localizeContextRow(row: string, locale: DisplayLocale): string {
  if (locale === 'en') return row;
  const match = /^#(\d+) · Run (\S+) · (.*)$/.exec(row);
  if (!match) return row;
  let label = match[3];
  const fixed: Record<string, string> = {
    'Context window exceeded': 'context.overflow', 'No safe reduction · shorten the input or fork earlier': 'context.noReduction',
    User: 'context.user', Steering: 'context.steering', Assistant: 'context.assistant',
  };
  const reduced = /^Request (\d+): (\d+) duplicates in messages (\d+)–(\d+) · (\d+) characters saved$/.exec(label);
  const summary = /^Summary through history message (\d+|\?) · (\d+) → (\d+|\?)$/.exec(label);
  if (fixed[label]) label = translate(locale, fixed[label]);
  else if (reduced) label = translate(locale, 'context.reduced', { iteration: reduced[1], count: formatNumber(locale, Number(reduced[2])), first: reduced[3], last: reduced[4], saved: formatNumber(locale, Number(reduced[5])) });
  else if (summary) label = translate(locale, 'context.summary', { through: summary[1], before: summary[2], after: summary[3] });
  else if (label.startsWith('Tool ')) label = translate(locale, 'context.tool', { id: label.slice(5) });
  return translate(locale, 'context.row', { sequence: match[1], run: match[2], label });
}
