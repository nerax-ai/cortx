import { translate } from '../src/locales/locale';
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { ResponsiveWorkbenchFrame } from '../src/design-system/ResponsiveWorkbenchFrame';
import { SUPPORTED_SURFACE_STATES, SurfaceState } from '../src/design-system/SurfaceState';
import { resolveResponsiveLayout, topTransientLayer } from '../src/design-system/responsive';
import { applyTheme, normalizeThemePreference, resolveTheme } from '../src/design-system/theme';

function cssBlock(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`Missing CSS block: ${selector}`);
  return match[1];
}

function cssToken(block: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
  if (!match) throw new Error(`Missing CSS token: ${name}`);
  return match[1].trim();
}

function contrastRatio(first: string, second: string): number {
  const luminance = (value: string) => {
    const channels = [1, 3, 5].map((index) => Number.parseInt(value.slice(index, index + 2), 16) / 255);
    return channels
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
  };
  const values = [luminance(first), luminance(second)].sort((left, right) => right - left);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function perceivedLightness(value: string): number {
  const [red, green, blue] = [1, 3, 5].map((index) => Number.parseInt(value.slice(index, index + 2), 16));
  return Math.sqrt(0.299 * red ** 2 + 0.587 * green ** 2 + 0.114 * blue ** 2);
}

function isNeutralColor(value: string): boolean {
  if (value.startsWith('#')) {
    const [red, green, blue] = [1, 3, 5].map((index) => value.slice(index, index + 2));
    return red === green && green === blue;
  }
  const channels = value.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)/);
  return Boolean(channels && channels[1] === channels[2] && channels[2] === channels[3]);
}

function webSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return webSourceFiles(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

describe('U15 design system and experience closure', () => {
  test('four responsive states preserve the plan breakpoints and top-layer hierarchy', () => {
    expect(resolveResponsiveLayout(1440, true)).toMatchObject({ mode: 'wide', navigationRailDocked: true, sidePaneDocked: true });
    expect(resolveResponsiveLayout(1120, true)).toMatchObject({ mode: 'standard', navigationRailDocked: true, sidePaneDocked: true });
    expect(resolveResponsiveLayout(768, true)).toMatchObject({ mode: 'compact', navigationRailDocked: false, sidePaneDocked: false });
    expect(resolveResponsiveLayout(390, true)).toMatchObject({ mode: 'single-pane', navigationRailDocked: false, sidePaneDocked: false });
    expect(resolveResponsiveLayout(320, false).conversationMinimum).toBe(0);
    expect(topTransientLayer(resolveResponsiveLayout(900, false), true, true)).toBe('side-pane');
    expect(topTransientLayer(resolveResponsiveLayout(900, false), true, false)).toBe('navigation-rail');
  });

  test('responsive frame exposes named landmarks and suspends a hidden heavy pane', () => {
    const html = renderToStaticMarkup(<ResponsiveWorkbenchFrame
      initialWidth={390}
      rail={<div>Sessions</div>}
      header={<div>Session header</div>}
      conversation={<div>Conversation</div>}
      sidePane={<div>Expensive files pane</div>}
      railOpen={false}
      sidePaneOpen={false}
      onRailOpenChange={() => undefined}
      onSidePaneOpenChange={() => undefined}
    />);
    expect(html).toContain('data-layout-mode="single-pane"');
    expect(html).toContain('aria-label="Conversation workbench"');
    expect(html).toContain('aria-label="Projects and sessions"');
    expect(html).toContain('aria-label="Workspace details"');
    expect(html).not.toContain('Expensive files pane');
  });

  test('product navigation exposes exactly Project and Session without a Task compatibility layer', () => {
    const productShell = readFileSync(new URL('../src/app/ProductShell.tsx', import.meta.url), 'utf8');
    const desktopWorkspace = readFileSync(new URL('../src/components/DesktopWorkspace.tsx', import.meta.url), 'utf8');
    const sessionSidebar = readFileSync(new URL('../src/components/SessionSidebar.tsx', import.meta.url), 'utf8');
    const workspaceHeader = readFileSync(new URL('../src/components/WorkspaceHeader.tsx', import.meta.url), 'utf8');

    expect(productShell).not.toContain('function GlobalRail');
    expect(productShell).not.toContain('md:grid-cols-[64px_minmax(0,1fr)]');
    expect(productShell).toContain('renderWorkbench');
    expect(productShell).toContain('openSession(sessionId: string)');
    expect(productShell).toContain("route.kind === 'session'");
    expect(desktopWorkspace).not.toContain('onSelectProject: (projectId: string) => void | Promise<void>;');
    expect(desktopWorkspace).not.toMatch(/\btask(Id|sByProject|Context)?\b/i);
    expect(desktopWorkspace).toContain('onSessionCreated={(sessionId) => { setOrchestrationOpen(false); return navigation.openSession(sessionId); }}');
    expect(desktopWorkspace).toContain("value: 'planning', label: t('panel.planning')");
    expect(translate('en', 'panel.planning')).toBe('Planning');
    expect(desktopWorkspace).toContain("value: 'agents', label: t('panel.agents')");
    expect(translate('en', 'panel.agents')).toBe('Agents');
    expect(desktopWorkspace).not.toContain('Delegate child task · parallel work stays in an independent conversation');
    expect(sessionSidebar).toContain('sessionsByProject');
    expect(sessionSidebar).toContain('productSession.sessionId');
    expect(sessionSidebar).toContain('props.renderSessionActions(productSession)');
    expect(sessionSidebar).not.toMatch(/\bTask\b/);
    expect(sessionSidebar).not.toContain('Project setup · Templates · Workflows · Automations');
    expect(sessionSidebar).not.toContain('activeTaskId');
    expect(workspaceHeader).toContain('relative z-30');
    expect(workspaceHeader).toContain('Workspace');
    expect(workspaceHeader).toContain('Tools');
  });

  test('surface states share accessible status, safe-content and recovery semantics', () => {
    expect(SUPPORTED_SURFACE_STATES).toEqual(['loading', 'empty', 'partial', 'stale', 'offline', 'denied', 'incompatible', 'failed', 'completed']);
    const html = renderToStaticMarkup(<SurfaceState
      state="offline"
      title="Connection interrupted"
      detail="Live updates are paused."
      safeContent="The durable transcript and draft remain available."
      action={<button type="button">Reconnect</button>}
    />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Connection interrupted');
    expect(html).toContain('The durable transcript and draft remain available.');
    expect(html).toContain('Reconnect');
  });

  test('theme preference is deterministic for light, dark and system modes', () => {
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('unknown')).toBe('system');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
  });

  test('theme is projected before React mounts so loading and failure surfaces use the resolved palette', () => {
    const target = { documentElement: { dataset: {} as DOMStringMap, style: { colorScheme: '' } } };
    expect(applyTheme(target, 'system', true)).toBe('dark');
    expect(target.documentElement.dataset).toEqual({ theme: 'dark', themePreference: 'system' });
    expect(target.documentElement.style.colorScheme).toBe('dark');

    const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    expect(main).toContain('applyInitialTheme();');
    expect(main.indexOf('applyInitialTheme();')).toBeLessThan(main.indexOf('createRoot('));
    expect(html).toContain("cortx.ui.theme.v1:default");
    expect(html).toContain('document.documentElement.dataset.theme = resolvedTheme');
    expect(html.indexOf('document.documentElement.dataset.theme = resolvedTheme')).toBeLessThan(html.indexOf('src="/src/main.tsx"'));
    expect(tokens).not.toContain(':root:not([data-theme])');
  });

  test('semantic tokens cover themes, status, Diff, terminal, focus, reflow and reduced motion without Tailwind', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
    const uno = readFileSync(new URL('../uno.config.ts', import.meta.url), 'utf8');
    const vite = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    const packageJson = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    expect(tokens).toContain("[data-theme='dark']");
    expect(tokens).toContain('--cortx-status-attention');
    expect(tokens).toContain('--cortx-diff-added');
    expect(tokens).toContain('--cortx-terminal-bg');
    expect(tokens).toContain('prefers-reduced-motion');
    expect(tokens).toContain('max-width: 767px');
    expect(main).toContain("import './design-system/tokens.css';");
    expect(uno).toContain('presetWind3()');
    expect(vite).toContain('manualChunks');
    expect(vite).toContain('react-vendor');
    expect(vite).toContain('host: resolveLoopbackDevHost(process.env)');
    expect(packageJson).not.toContain('tailwindcss');
  });

  test('semantic tokens own translucent surfaces, interaction states and status colors without utility reinterpretation', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const compactTokens = tokens.replace(/\s+/g, ' ');

    expect(compactTokens).toContain('--cortx-surface-panel-95: color-mix(in srgb, var(--cortx-surface-panel) 95%, transparent);');
    expect(compactTokens).toContain('--cortx-status-attention-soft:');
    expect(compactTokens).toContain('--cortx-status-success-soft:');
    expect(compactTokens).toContain('--cortx-status-danger-soft:');
    expect(compactTokens).toContain('--cortx-status-info-soft:');
    expect(compactTokens).toContain('.cortx-action-primary.cortx-action-primary {');
    expect(compactTokens).toContain('.cortx-selected.cortx-selected {');
    expect(compactTokens).toContain('.cortx-brand.cortx-brand {');
    expect(compactTokens).toContain('.cortx-terminal-surface.cortx-terminal-surface {');
  });

  test('dark theme preserves surface and text hierarchy instead of flattening legacy utilities', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const compactTokens = tokens.replace(/\s+/g, ' ');
    const dark = cssBlock(tokens, "[data-theme='dark']");

    expect(cssToken(dark, '--cortx-surface-page')).not.toBe(cssToken(dark, '--cortx-surface-main'));
    expect(cssToken(dark, '--cortx-surface-canvas')).toBe(cssToken(dark, '--cortx-surface-main'));
    expect(cssToken(dark, '--cortx-surface-panel')).not.toBe(cssToken(dark, '--cortx-surface-main'));
    const railDelta = Math.abs(
      perceivedLightness(cssToken(dark, '--cortx-surface-rail')) - perceivedLightness(cssToken(dark, '--cortx-surface-main')),
    );
    const panelDelta = Math.abs(
      perceivedLightness(cssToken(dark, '--cortx-surface-panel')) - perceivedLightness(cssToken(dark, '--cortx-surface-main')),
    );
    expect(railDelta).toBeGreaterThanOrEqual(2);
    expect(railDelta).toBeLessThanOrEqual(6);
    expect(panelDelta).toBeGreaterThanOrEqual(6);
    expect(panelDelta).toBeLessThanOrEqual(10);

    const textRoles = [
      '--cortx-text-primary',
      '--cortx-text-secondary',
      '--cortx-text-tertiary',
      '--cortx-text-faint',
    ].map((name) => cssToken(dark, name));
    expect(new Set(textRoles).size).toBe(4);

    expect(compactTokens).not.toContain("[data-theme='dark'] .bg-white");
    expect(compactTokens).not.toContain("[data-theme='dark'] :is(.text-zinc-");
    expect(compactTokens).not.toContain("[data-theme='dark'] .border-zinc-");
    expect(compactTokens).toContain('.cortx-selected.cortx-selected { border-color: var(--cortx-selection-border); background-color: var(--cortx-surface-selected); color: var(--cortx-text-primary); }');

    expect(
      contrastRatio(cssToken(dark, '--cortx-border-strong'), cssToken(dark, '--cortx-surface-panel')),
    ).toBeGreaterThanOrEqual(2.5);
  });

  test('semantic colors have one token source and components do not depend on dark utility reinterpretation', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const baseTheme = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
    const sourceRoot = fileURLToPath(new URL('../src', import.meta.url));
    const fixedPaletteUtility = /(?:bg|text|border|from|via|to)-(?:black|white|slate-\d{2,3}|gray-\d{2,3}|zinc-\d{2,3}|neutral-\d{2,3}|stone-\d{2,3}|red-\d{2,3}|orange-\d{2,3}|amber-\d{2,3}|yellow-\d{2,3}|lime-\d{2,3}|green-\d{2,3}|emerald-\d{2,3}|teal-\d{2,3}|cyan-\d{2,3}|sky-\d{2,3}|blue-\d{2,3}|indigo-\d{2,3}|violet-\d{2,3}|purple-\d{2,3}|fuchsia-\d{2,3}|pink-\d{2,3}|rose-\d{2,3})(?:\/\d+)?/g;
    const malformedSemanticUtility = /(?:bg|text|border)-\[var\(--cortx-[^)]+\)\]\d+/g;
    const fixedColorLiteral = /(?:#[0-9a-fA-F]{3,8}\b|rgba?\()/g;
    const offenders = webSourceFiles(sourceRoot).flatMap((path) => {
      if (path.endsWith('/design-system/tokens.css')) return [];
      const source = readFileSync(path, 'utf8');
      const matches = [
        ...[...source.matchAll(fixedPaletteUtility)].map((match) => match[0]),
        ...[...source.matchAll(malformedSemanticUtility)].map((match) => match[0]),
        ...[...source.matchAll(fixedColorLiteral)].map((match) => match[0]),
      ];
      return matches.length > 0 ? [`${path.replace(`${sourceRoot}/`, '')}: ${[...new Set(matches)].join(', ')}`] : [];
    });

    expect(baseTheme).not.toMatch(/--cortx-surface-[\w-]+\s*:/);
    expect(baseTheme).not.toMatch(/--cortx-text[\w-]*\s*:/);
    expect(tokens).not.toContain("[data-theme='dark'] .bg-white");
    expect(tokens).not.toContain("[data-theme='dark'] :is(.text-zinc-");
    expect(tokens).not.toContain("[data-theme='dark'] .border-zinc-");
    expect(tokens).toContain('.cortx-action-danger.cortx-action-danger {');
    expect(offenders).toEqual([]);
  });

  test('light and dark palettes keep solid surfaces separate from translucent interaction states', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const compactTokens = tokens.replace(/\s+/g, ' ');
    const light = cssBlock(tokens, "[data-theme='light']");
    const dark = cssBlock(tokens, "[data-theme='dark']");

    expect(cssToken(light, '--cortx-surface-page')).toBe('#f0f0f0');
    expect(cssToken(light, '--cortx-surface-main')).toBe('#ffffff');
    expect(cssToken(light, '--cortx-surface-rail')).toBe('#f4f5f8');
    expect(cssToken(light, '--cortx-surface-panel')).toBe('#ffffff');
    expect(cssToken(light, '--cortx-surface-input')).toBe('#f3f3f3');
    expect(cssToken(light, '--cortx-surface-hover')).toBe('rgb(13 13 13 / 0.05)');
    expect(cssToken(light, '--cortx-surface-active')).toBe('rgb(13 13 13 / 0.08)');
    expect(cssToken(light, '--cortx-surface-selected')).toBe('rgb(13 13 13 / 0.1)');
    expect(cssToken(light, '--cortx-action-primary')).toBe('#394fc4');
    expect(cssToken(light, '--cortx-action-primary-text')).toBe('#ffffff');

    expect(cssToken(dark, '--cortx-surface-page')).toBe('#161616');
    expect(cssToken(dark, '--cortx-surface-main')).toBe('#181818');
    expect(cssToken(dark, '--cortx-surface-rail')).toBe('#161616');
    expect(cssToken(dark, '--cortx-surface-panel')).toBe('#202020');
    expect(cssToken(dark, '--cortx-surface-input')).toBe('#2b2b2b');
    expect(cssToken(dark, '--cortx-surface-hover')).toBe('rgb(255 255 255 / 0.05)');
    expect(cssToken(dark, '--cortx-surface-active')).toBe('rgb(255 255 255 / 0.08)');
    expect(cssToken(dark, '--cortx-surface-selected')).toBe('rgb(255 255 255 / 0.1)');
    expect(cssToken(dark, '--cortx-surface-hover')).not.toBe(cssToken(dark, '--cortx-surface-input'));
    expect(cssToken(dark, '--cortx-surface-selected')).not.toBe(cssToken(dark, '--cortx-progress-track'));
    expect(cssToken(dark, '--cortx-border')).toBe('rgb(255 255 255 / 0.1)');
    expect(cssToken(dark, '--cortx-border-strong')).toBe('#666666');
    expect(cssToken(dark, '--cortx-brand-bg')).toBe('#000000');
    expect(cssToken(dark, '--cortx-action-primary')).toBe('#f8f8f8');
    expect(cssToken(dark, '--cortx-action-primary-text')).toBe('#000000');
    expect(cssToken(dark, '--cortx-status-success')).toBe('#46bf72');
    expect(cssToken(dark, '--cortx-status-attention')).toBe('#ff8a30');
    expect(cssToken(dark, '--cortx-status-danger')).toBe('#ff5c5c');
    expect(cssToken(dark, '--cortx-status-info')).toBe('#4099ff');

    for (const [foreground, background] of [
      ['--cortx-status-success', '--cortx-status-success-soft'],
      ['--cortx-status-attention', '--cortx-status-attention-soft'],
      ['--cortx-status-danger', '--cortx-status-danger-soft'],
      ['--cortx-status-info', '--cortx-status-info-soft'],
    ]) {
      expect(contrastRatio(cssToken(dark, foreground), cssToken(dark, background))).toBeGreaterThanOrEqual(4.5);
    }

    for (const role of [
      '--cortx-surface-page',
      '--cortx-surface-main',
      '--cortx-surface-canvas',
      '--cortx-surface-rail',
      '--cortx-surface-panel',
      '--cortx-surface-input',
      '--cortx-surface-soft',
      '--cortx-surface-hover',
      '--cortx-surface-active',
      '--cortx-surface-selected',
      '--cortx-text-primary',
      '--cortx-text-secondary',
      '--cortx-text-tertiary',
      '--cortx-text-faint',
    ]) {
      expect(isNeutralColor(cssToken(dark, role))).toBe(true);
    }

    for (const theme of [light, dark]) {
      const main = cssToken(theme, '--cortx-surface-main');
      const accent = cssToken(theme, '--cortx-accent');
      for (const surface of [main, cssToken(theme, '--cortx-surface-rail'), cssToken(theme, '--cortx-accent-soft')]) {
        expect(contrastRatio(accent, surface)).toBeGreaterThanOrEqual(4.5);
      }
      for (const role of [
        '--cortx-text-primary',
        '--cortx-text-secondary',
        '--cortx-text-tertiary',
        '--cortx-text-faint',
      ]) {
        expect(contrastRatio(cssToken(theme, role), main)).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatio(cssToken(theme, '--cortx-action-primary'), cssToken(theme, '--cortx-action-primary-text')),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(cssToken(theme, '--cortx-action-danger'), cssToken(theme, '--cortx-action-danger-text')),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(cssToken(theme, '--cortx-focus'), main)).toBeGreaterThanOrEqual(3);
      expect(
        contrastRatio(cssToken(theme, '--cortx-border-strong'), cssToken(theme, '--cortx-surface-panel')),
      ).toBeGreaterThanOrEqual(2.5);
    }

    expect(compactTokens).toContain('.cortx-action-primary.cortx-action-primary { border-color: var(--cortx-action-primary); background-color: var(--cortx-action-primary); color: var(--cortx-action-primary-text); }');
    expect(compactTokens).toContain(
      "[data-theme='dark'] :is( input:not(:is([type='checkbox'], [type='radio'], [type='file'], [type='range'], [type='color'], [type='hidden'], [type='button'], [type='submit'], [type='reset'], [type='image'])), textarea, select ):not([class~='bg-transparent']) { background-color: var(--cortx-surface-input);",
    );
  });

  test('navigation selection and composer borders use their intended visual roles', () => {
    const productShell = readFileSync(new URL('../src/app/ProductShell.tsx', import.meta.url), 'utf8');
    const promptInput = readFileSync(new URL('../src/components/PromptInput.tsx', import.meta.url), 'utf8');
    const sessionSidebar = readFileSync(new URL('../src/components/SessionSidebar.tsx', import.meta.url), 'utf8');

    expect(productShell).not.toContain("active ? 'cortx-selected'");
    expect(productShell).toContain(
      "aria-current={route.kind === 'home' ? 'page' : undefined}",
    );
    expect(promptInput).toContain(
      'rounded-[18px] border border-[var(--cortx-border)] bg-[var(--cortx-surface-panel)]',
    );
    expect(promptInput).toContain('focus-within:border-[var(--cortx-border-strong)]');
    expect(sessionSidebar).toContain("active ? 'cortx-selected'");
    expect(sessionSidebar).toContain("data-selected={selected}");
  });

  test('empty planning and agent actions do not occupy permanent conversation rows', () => {
    const desktopWorkspace = readFileSync(new URL('../src/components/DesktopWorkspace.tsx', import.meta.url), 'utf8');
    const orchestrationHub = readFileSync(new URL('../src/features/orchestration/OrchestrationHub.tsx', import.meta.url), 'utf8');

    expect(desktopWorkspace).not.toContain('Delegate child task · parallel work stays in an independent conversation');
    expect(orchestrationHub).toContain('return null');
    expect(orchestrationHub).not.toContain(
      'border-b border-[var(--cortx-border)] bg-[var(--cortx-surface-soft)] px-4 py-2',
    );
  });

  test('text-control surface rules do not restyle checkbox, file or other native input controls', () => {
    const tokens = readFileSync(new URL('../src/design-system/tokens.css', import.meta.url), 'utf8');
    const compactTokens = tokens.replace(/\s+/g, ' ');

    expect(compactTokens).not.toContain(":is(input, textarea, select):not([class~='bg-transparent'])");
    expect(compactTokens).toContain(
      ":is( input:not(:is([type='checkbox'], [type='radio'], [type='file'], [type='range'], [type='color'], [type='hidden'], [type='button'], [type='submit'], [type='reset'], [type='image'])), textarea, select ):not([class~='bg-transparent'])",
    );
  });

  test('route and workbench roots use the main surface instead of reinterpreted zinc utilities', () => {
    const productShell = readFileSync(new URL('../src/app/ProductShell.tsx', import.meta.url), 'utf8');
    const reviewPane = readFileSync(new URL('../src/features/review/ReviewPane.tsx', import.meta.url), 'utf8');
    const changesView = readFileSync(new URL('../src/features/changes/ChangesView.tsx', import.meta.url), 'utf8');

    expect(productShell).not.toContain('overflow-y-auto bg-zinc-100');
    expect(productShell).not.toContain('overflow-y-auto bg-zinc-50');
    expect(productShell).not.toContain('place-items-center bg-zinc-50');
    expect(reviewPane).not.toContain('flex h-full min-h-0 flex-col bg-zinc-50');
    expect(changesView).not.toContain('flex h-full min-h-0 flex-col bg-zinc-50');
    expect(productShell).toContain('bg-[var(--cortx-surface-main)]');
    expect(reviewPane).toContain('bg-[var(--cortx-surface-main)]');
    expect(changesView).toContain('bg-[var(--cortx-surface-main)]');
  });

  test('filter and settings selections expose state so dark theme does not mistake them for primary actions', () => {
    const capabilityCenter = readFileSync(new URL('../src/features/capabilities/CapabilityCenter.tsx', import.meta.url), 'utf8');
    const settingsCenter = readFileSync(new URL('../src/features/settings/SettingsCenter.tsx', import.meta.url), 'utf8');

    expect(capabilityCenter).toContain("<select aria-label={t('dialogs.capabilities.CapabilityCenter.filter.by.type')} value={filter}");
    expect(settingsCenter).toContain("<select aria-label={t('activity.override.section')} disabled={busy} value={section}");
  });
});
