import type { WebExtensionApi } from '@cortx-ai/client/web-extension';

export function activate(host: WebExtensionApi) {
  host.register('panel', async ({ element, projection, signal, command, asset }) => {
    const mode = new URL(location.href).searchParams.get('mode');
    if (mode === 'delay') await new Promise(resolve => setTimeout(resolve, 1500));
    if (mode === 'failure') throw new Error('Controlled panel failure');
    if (mode === 'hang') await new Promise(() => {});
    const themeUrl = await asset('theme');
    signal.throwIfAborted();
    element.classList.add('fixture-ui-panel');
    const theme = document.createElement('link'); theme.rel = 'stylesheet'; theme.href = themeUrl; theme.dataset.uiAsset = 'theme';
    const assetStatus = document.createElement('small'); assetStatus.textContent = 'CSS asset loading';
    theme.addEventListener('load', () => { assetStatus.textContent = 'CSS asset loaded'; }, { signal, once: true });
    theme.addEventListener('error', () => { assetStatus.textContent = 'CSS asset failed'; }, { signal, once: true });
    const mountId = crypto.randomUUID().slice(0, 8);
    const text = document.createElement('p');
    text.textContent = `External panel: ${projection.sessionId ?? 'application'}`;
    const button = document.createElement('button');
    button.textContent = 'Run external command';
    button.addEventListener('click', () => { void command('/fixture').catch(() => {
      document.dispatchEvent(new CustomEvent('fixture-ui-effect', { detail: { kind: 'command', phase: 'failed' } }));
    }); }, { signal });
    const marker = document.createElement('small'); marker.textContent = `Application mount ${mountId}`;
    element.append(theme, text, button, marker, assetStatus);
    document.dispatchEvent(new CustomEvent('fixture-ui-effect', { detail: { kind: 'panel', phase: 'mounted' } }));
    return { update(next) { text.textContent = `External panel: ${next.sessionId ?? 'application'}`; }, dispose() {
      element.classList.remove('fixture-ui-panel'); element.replaceChildren();
      document.dispatchEvent(new CustomEvent('fixture-ui-effect', { detail: { kind: 'panel', phase: 'disposed' } }));
    } };
  });
  host.register('message', ({ element, projection }) => {
    const event = projection.event;
    element.textContent = `External message: ${event?.type === 'text' ? event.content : ''}`;
    return { dispose() { element.replaceChildren(); } };
  });
  host.register('tool', ({ element }) => {
    element.textContent = 'External tool result';
    return { dispose() { element.replaceChildren(); } };
  });
  host.register('settings', ({ element, configure, signal }) => {
    const button = document.createElement('button');
    button.textContent = 'Save extension setting';
    button.addEventListener('click', () => { void configure({ enabled: true }); }, { signal });
    element.append(button);
    return { dispose() { element.replaceChildren(); } };
  });
}
