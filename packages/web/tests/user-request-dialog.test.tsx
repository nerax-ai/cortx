import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Dialog } from '@base-ui-components/react/dialog';
import { ApprovalDialogBody, AskUserDialogContent } from '../src/components/AskUserDialog';
import type { PendingQuestion } from '@cortx-ai/client';

const callbacks = { response: '', onResponseChange() {}, onClear() {}, async onSubmit() {} };
test('ordinary yes/no choices are answers, not authorization labels', () => {
  const question: PendingQuestion = { toolCallId: 'q', kind: 'question', question: 'Run tomorrow?', allowedResponses: ['yes', 'no'] };
  const html = renderToStaticMarkup(<ApprovalDialogBody pendingQuestion={question} {...callbacks} recovery={false} />);
  expect(html).toContain('>yes</button>');
  expect(html).toContain('>no</button>');
  expect(html).not.toContain('>Allow</button>');
  expect(html).not.toContain('>Deny</button>');
});

test('a legacy untyped question does not claim approval is required', () => {
  const html = renderToStaticMarkup(<Dialog.Root open><AskUserDialogContent pendingQuestion={{ toolCallId: 'q', question: 'Which region?' }} {...callbacks} /></Dialog.Root>);
  expect(html).toContain('Input requested');
  expect(html).not.toContain('Approval required');
});

test('tool approval shows the actual tool and bounded parameter preview as escaped text', () => {
  const html = renderToStaticMarkup(<ApprovalDialogBody pendingQuestion={{ toolCallId: 'a', kind: 'tool_approval', question: 'Allow write?', allowedResponses: ['yes', 'no'],
    context: { toolName: 'write', sideEffects: 'write', inputPreview: '{"path":"<script>unsafe</script>"}' } }} {...callbacks} />);
  expect(html).toContain('>Allow</button>');
  expect(html).toContain('>Deny</button>');
  expect(html).toContain('&lt;script&gt;unsafe&lt;/script&gt;');
  expect(html).not.toContain('<script>');
});

for (const context of [undefined, { workingDirectory: '/workspace' }, { toolName: 'write', sideEffects: 'write' }]) {
  test(`an incomplete tool approval cannot allow execution: ${JSON.stringify(context)}`, () => {
    const html = renderToStaticMarkup(<ApprovalDialogBody pendingQuestion={{ toolCallId: 'a', kind: 'tool_approval', question: 'Allow?', allowedResponses: ['yes', 'no'], context }} {...callbacks} />);
    expect(html).toContain('Tool details');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Allow<\/button>/);
    expect(html).toMatch(/<button(?![^>]* disabled="")[^>]*>Deny<\/button>/);
    expect(html).toContain('Approval details are incomplete');
  });
}

test('approval without choices cannot bypass missing details through free text', () => {
  const html = renderToStaticMarkup(<ApprovalDialogBody pendingQuestion={{ toolCallId: 'a', kind: 'tool_approval', question: 'Allow?' }} {...callbacks} response="yes" />);
  expect(html).not.toContain('<textarea');
  expect(html).not.toContain('Submit answer');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Allow<\/button>/);
  expect(html).toMatch(/<button(?![^>]* disabled="")[^>]*>Deny<\/button>/);
});
