export type ResponsiveLayoutMode = 'wide' | 'standard' | 'compact' | 'single-pane';

export interface ResponsiveWorkbenchLayout {
  mode: ResponsiveLayoutMode;
  navigationRailDocked: boolean;
  sidePaneDocked: boolean;
  conversationMinimum: number;
  compactTargets: boolean;
}

export function resolveResponsiveLayout(width: number, sidePaneOpen: boolean): ResponsiveWorkbenchLayout {
  if (width >= 1440) {
    return { mode: 'wide', navigationRailDocked: true, sidePaneDocked: sidePaneOpen, conversationMinimum: 560, compactTargets: false };
  }
  if (width >= 1120) {
    return { mode: 'standard', navigationRailDocked: true, sidePaneDocked: sidePaneOpen, conversationMinimum: 520, compactTargets: false };
  }
  if (width >= 768) {
    return { mode: 'compact', navigationRailDocked: false, sidePaneDocked: false, conversationMinimum: 440, compactTargets: false };
  }
  return { mode: 'single-pane', navigationRailDocked: false, sidePaneDocked: false, conversationMinimum: 0, compactTargets: true };
}

export function topTransientLayer(
  layout: ResponsiveWorkbenchLayout,
  navigationRailOpen: boolean,
  sidePaneOpen: boolean,
): 'side-pane' | 'navigation-rail' | null {
  if (sidePaneOpen && !layout.sidePaneDocked) return 'side-pane';
  if (navigationRailOpen && !layout.navigationRailDocked) return 'navigation-rail';
  return null;
}
