import os from 'node:os';
import path from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFile } from 'node:fs/promises';
// @ts-expect-error plain ESM module shared with the production server
import { createApi } from './server/api.mjs';

const PORT = 5600;

// Mount the same API the production server uses, so dev and prod behave identically.
// SPOTIFY_CLIENT_ID comes from .env.local (not in git); `npm run mock` needs none.
function api(env: Record<string, string>): Plugin {
  const mock = env.VERSO_MOCK === '1';
  const handler = createApi({
    clientId: env.SPOTIFY_CLIENT_ID,
    origin: `http://127.0.0.1:${PORT}`,
    dataDir: mock ? path.join(os.tmpdir(), 'verso-mock') : path.resolve('data'),
    market: env.VERSO_MARKET || 'DE',
    mock,
  });
  return {
    name: 'verso-api',
    configureServer: (server) => void server.middlewares.use(handler),
  };
}

// public/boot.js runs before the first paint (the language, the splash). As a file it would put a network
// round trip in front of the first pixel, which an installed app shows as a white screen, so the build
// writes it into the page (Fundus's pattern). The server allows it by its hash (server/server.mjs).
function inlineBoot(): Plugin {
  return {
    name: 'verso-inline-boot',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      async handler(html) {
        const tag = '<script src="/boot.js"></script>';
        if (!html.includes(tag)) throw new Error('index.html no longer loads /boot.js the same way');
        const code = await readFile('public/boot.js', 'utf8');
        if (/<\/script/i.test(code)) throw new Error('boot.js holds a </script and cannot be inlined');
        return html.replace(tag, () => `<script>\n${code.trimEnd()}\n    </script>`);
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env } as Record<string, string>;
  return {
    plugins: [svelte(), api(env), inlineBoot()],
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    build: { target: 'es2022' },
  };
});
