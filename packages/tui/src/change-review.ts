import { formatNumber, translate, type DisplayLocale } from './display-locale.js';
import type { AgentChanges } from '@cortx-ai/client';

// No terminal escape sequences from filenames, call IDs or untrusted tools.
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '�');

export function formatChangeReview(review: AgentChanges, selection: RegExpExecArray, locale: DisplayLocale = 'en'): string {
  const [, run, call, page] = selection;
  const lines = review.files.flatMap(file => {
    const selected = call ? file.calls.filter(c => c.sequence === Number(call)) : file.calls;
    if (!selected.length) return [];
    return [
      clean(file.path) + ' · ' + file.status + (file.additions === undefined ? '' : ' +' + file.additions + ' −' + file.deletions),
      ...(!call ? file.diff ?? [] : []),
      ...selected.flatMap(c => [
        '  #' + c.sequence + ' ' + translate(locale, 'changes.run') + ' ' + c.runId + ' ' + c.tool + ' ' + c.id + (c.failed ? translate(locale, 'changes.failed') : '') + (c.clipped ? translate(locale, 'changes.clipped') : ''),
        ...(call ? (c.lines.length ? c.lines : [translate(locale, 'changes.noPatch')]) : []),
      ]),
    ];
  });
  const offset = Math.max(0, Number(page ?? 1) - 1) * 12;
  return [
    translate(locale, 'changes.title', { run: run ?? translate(locale, 'changes.session'), page: formatNumber(locale, offset / 12 + 1), total: formatNumber(locale, Math.max(1, Math.ceil(lines.length / 12))) }),
    ...(review.truncated ? [translate(locale, 'changes.truncated')] : []),
    ...(review.untrackedCommands ? [translate(locale, 'changes.untracked', { count: formatNumber(locale, review.untrackedCommands) })] : []),
    ...(lines.length > offset ? lines.slice(offset, offset + 12).map(clean) : [translate(locale, 'changes.empty')]),
    translate(locale, 'changes.help'),
  ].join('\n');
}
