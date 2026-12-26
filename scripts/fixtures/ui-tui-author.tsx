import { createElement } from 'react';
import { Text } from 'ink';
import { TUI_RENDERER, TUI_VIEW, defineTuiContributionBinding, type TuiPlugin } from '@cortx-ai/tui';

export const plugin: TuiPlugin = {
  manifest: { manifestVersion: 1, id: 'public-ui-author', name: 'Public UI author', version: '1', runtime: { main: 'inline' }, contributes: {
    [TUI_VIEW]: [{ id: 'view', executable: true }], [TUI_RENDERER]: [{ id: 'message', executable: true }],
  } },
  setup(ctx) {
    ctx.bind(defineTuiContributionBinding(TUI_VIEW, 'view', () => ({ title: 'Ops', kind: 'panel', scope: 'application', render: () => createElement(Text, {}, 'Ops') })));
    ctx.bind(defineTuiContributionBinding(TUI_RENDERER, 'message', () => ({ eventType: 'text', render: event => createElement(Text, {}, event.type) })));
  },
};
