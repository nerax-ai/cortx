import { validateUiItems, type WebExtensionContribution } from '@cortx-ai/sdk/ui';
import { WebExtensionRuntime, type WebExtensionModule } from '@cortx-ai/client/web-extension';
import { CortxApiClient } from '@cortx-ai/client';

export const contribution: WebExtensionContribution = { entry: 'main', items: [{ id: 'panel', kind: 'panel', title: 'Ops', scope: 'application' }] };
validateUiItems(contribution.items);
export const module: WebExtensionModule = { activate(host) {
  host.register('panel', ({ element, signal }) => {
    const button = document.createElement('button'); button.textContent = 'Ops';
    button.addEventListener('click', () => {}, { signal }); element.append(button);
    return { dispose() { element.replaceChildren(); } };
  });
} };
export const createHost = () => new WebExtensionRuntime(new CortxApiClient('key', 'https://example.test').connection, 'project');
