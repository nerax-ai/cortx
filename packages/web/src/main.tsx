import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyInitialTheme } from './design-system/theme';
import '@unocss/reset/tailwind.css';
import './theme.css';
import './design-system/tokens.css';
import 'virtual:uno.css';
import './design-system/workbench.css';

applyInitialTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
