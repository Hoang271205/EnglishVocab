import { build } from 'esbuild';
import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';

import { zodBrowserLocale } from './zod-browser-locale.mjs';

const production =
  process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';

// Remove obsolete hashed chunks and copied assets from previous builds.
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await mkdir('.browser-check', { recursive: true });
await cp('public', 'dist', { recursive: true });

const result = await build({
  entryPoints: ['src/frontend/main.tsx'],
  outdir: 'dist',
  entryNames: 'assets/app-[hash]',
  metafile: true,
  plugins: [zodBrowserLocale],
  chunkNames: 'chunks/[name]-[hash]',
  splitting: true,
  bundle: true,
  platform: 'browser',
  external: ['/images/*'],
  format: 'esm',
  target: ['es2023'],
  jsx: 'automatic',
  sourcemap: !production,
  minify: production,
  define: {
    'process.env.NODE_ENV': JSON.stringify(
      production ? 'production' : 'development',
    ),
  },
});

const [entryPath, entry] =
  Object.entries(result.metafile.outputs).find(
    ([, output]) =>
      output.entryPoint === 'src/frontend/main.tsx' && output.cssBundle,
  ) ?? [];
if (!entryPath || !entry?.cssBundle)
  throw new Error('Missing frontend entry assets');
const assetUrl = (path) => '/' + path.replace(/^dist\//, '');
const manifest = {
  script: assetUrl(entryPath),
  stylesheet: assetUrl(entry.cssBundle),
};
const html = (await readFile('index.html', 'utf8'))
  .replace('/app.js', manifest.script)
  .replace('/app.css', manifest.stylesheet);
await Promise.all([
  writeFile('dist/index.html', html),
  writeFile('dist/404.html', html),
  writeFile(
    'dist/asset-manifest.json',
    JSON.stringify(manifest, null, 2) + '\n',
  ),
  writeFile(
    '.browser-check/frontend-metafile.json',
    JSON.stringify(result.metafile),
  ),
]);

console.log('Đã build FE vào thư mục dist/');
