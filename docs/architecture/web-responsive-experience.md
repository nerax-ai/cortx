# Web Small-Screen and Production Style Verification

Project → Session remains the only navigation hierarchy. Smaller screens change docking only and do not hide capabilities.

- Session header Panels retain an icon entry point on phones; files, Changes, terminal, and other panels use the same menu. The menu has bounded height and scrolls vertically.
- Home, Settings, and Capabilities retain Back to session at the top. Narrow screens allow navigation to wrap without clipping return or management entries.
- Sidebar width is determined by the layout container instead of being fixed internally at 270px. Overlay mode provides a touch-accessible Close; closing or pressing Escape returns focus to the expand button. Choosing another page or discovery entry in the sidebar closes the overlay, so the old sidebar does not obscure the session on return.
- The theme continues to use existing semantic variables and UnoCSS presetWind3 output, without adding a style framework or a second theme state.

## Automated verification

Run `bun --no-env-file run test:web-responsive`. The standard entry point builds all packages first, then starts Vite **preview** for the original App, not dev CSS or a separate test page. The test creates and cleans up an isolated Server, ProjectDomain, local controlled Provider, and browser; it does not connect to user services or call a paid model.

Reuse the four release-contract sizes and add 320×568. At each size verify:

1. DOM composition/isComposing/keyCode229 does not accidentally send Chinese input; after normal Enter, observe increments before the Provider finishes and actually cancel.
2. Panels → Files previews a real workspace file; buttons, inputs, and tree are inside the viewport; the overlay sidebar closes via touch and Escape and restores visible focus.
3. Home → Back to session works without refresh or a sidebar obstruction; Settings light/dark computed styles, preferences after refresh, system theme changes, and reduced-motion take effect.

Record code HEAD, tracked diff, dependency lock, official Workspace Provider digest, and actual dist artifact digests; save screenshots and assertion results for each size. Failure or cleanup failure exits nonzero. Do not start consumer tests in parallel before the build finishes. Running `.ts` directly is only for diagnostics with an explicitly pinned build; release evidence uses the standard build entry point.

These checks are not a full release gate and do not establish coverage of operating-system native input methods, real mobile soft keyboards, or all browser engines. Current automation covers Chromium's DOM composition compatibility path and controlled theme/layout behavior.
