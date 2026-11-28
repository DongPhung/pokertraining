import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

/** PWA head tags (only in the installable multi-file build). */
const pwaHead = (): Plugin => ({
  name: 'pwa-head',
  transformIndexHtml(html) {
    return html.replace('</head>', `  <link rel="manifest" href="./manifest.webmanifest" />
  <link rel="icon" type="image/png" sizes="192x192" href="./icon-192.png" />
  <link rel="apple-touch-icon" href="./apple-touch-icon.png" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="GTO Trainer" />
</head>`);
  },
});

export default defineConfig(({ mode }) => (mode === 'pwa'
  ? {
    base: './',
    publicDir: 'pwa-public',
    plugins: [pwaHead()],
    build: { target: 'es2020', outDir: 'dist-pwa', emptyOutDir: true },
  }
  : {
    publicDir: false,
    plugins: [viteSingleFile()],
    build: { target: 'es2020' },
    test: { include: ['tests/**/*.test.ts'] },
  }) as any);
