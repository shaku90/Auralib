import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/inter/300.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import App from './App';
import { desktopBridge } from './services/desktopBridge';
import './index.css';

// Interceptar cualquier enlace externo (<a target="_blank" href="http...">) para abrirlo en el navegador predeterminado del SO
if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const target = (e.target as HTMLElement | null)?.closest?.('a');
    if (!target) return;
    const href = target.getAttribute('href') || '';
    if (
      desktopBridge.isDesktop() &&
      (href.startsWith('http://') ||
        href.startsWith('https://') ||
        href.startsWith('mailto:') ||
        href.startsWith('tel:'))
    ) {
      e.preventDefault();
      desktopBridge.openExternal(href);
    }
  });
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);