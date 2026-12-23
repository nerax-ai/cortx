export type AppRoute =
  | { kind: 'home' }
  | { kind: 'project'; projectId: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'capabilities' }
  | { kind: 'settings' };

export function parseAppRoute(hash: string): AppRoute {
  const path = hash.replace(/^#\/?/, '').split('?')[0] ?? '';
  const [area, encodedId] = path.split('/');
  if (area === 'project' && encodedId) return { kind: 'project', projectId: decodeURIComponent(encodedId) };
  if ((area === 'session' || area === 'workbench') && encodedId) return { kind: 'session', sessionId: decodeURIComponent(encodedId) };
  if (area === 'capabilities' || area === 'plugins') return { kind: 'capabilities' };
  if (area === 'settings') return { kind: 'settings' };
  return { kind: 'home' };
}

export function appRouteHash(route: AppRoute): string {
  switch (route.kind) {
    case 'project': return `#/project/${encodeURIComponent(route.projectId)}`;
    case 'session': return `#/session/${encodeURIComponent(route.sessionId)}`;
    case 'capabilities': return '#/capabilities';
    case 'settings': return '#/settings';
    default: return '#/home';
  }
}

export function writeAppRoute(route: AppRoute): void {
  if (typeof window === 'undefined') return;
  const next = new URL(window.location.href);
  next.hash = appRouteHash(route).slice(1);
  window.history.pushState(window.history.state, '', next);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
