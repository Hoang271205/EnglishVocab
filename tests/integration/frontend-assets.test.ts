import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  readFile,
  cp,
  mkdir,
  mkdtemp,
  symlink,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('built HTML references hashed assets and immutable caching excludes HTML', async () => {
  const manifest = JSON.parse(
    await readFile('dist/asset-manifest.json', 'utf8'),
  );
  const html = await readFile('dist/index.html', 'utf8');
  for (const asset of [manifest.script, manifest.stylesheet]) {
    assert.match(asset, /^\/assets\/app-[A-Z0-9]+\.(js|css)$/);
    assert.ok(html.includes(`"${asset}"`));
    await readFile('dist' + asset);
  }
  assert.ok(!html.includes('"/app.js"') && !html.includes('"/app.css"'));
  assert.equal(await readFile('dist/404.html', 'utf8'), html);
  const config = JSON.parse(await readFile('vercel.json', 'utf8'));
  assert.deepEqual(
    config.headers
      .filter((r: { headers: Array<{ value: string }> }) =>
        r.headers.some((h) => h.value.includes('immutable')),
      )
      .map((r: { source: string }) => r.source),
    ['/assets/:path*', '/chunks/:path*'],
  );
});

test(
  'repeated builds keep asset URLs stable and CSS changes update HTML atomically',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'englishvocab-assets-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'scripts'));
    for (const path of [
      'src',
      'public',
      'index.html',
      'scripts/build-frontend.mjs',
      'scripts/zod-browser-locale.mjs',
    ]) {
      await cp(path, join(root, path), { recursive: true });
    }
    await symlink(resolve('node_modules'), join(root, 'node_modules'));
    const run = async () => {
      await promisify(execFile)(
        process.execPath,
        ['scripts/build-frontend.mjs'],
        { cwd: root, env: { ...process.env, NODE_ENV: 'production' } },
      );
      return JSON.parse(
        await readFile(join(root, 'dist/asset-manifest.json'), 'utf8'),
      );
    };
    const first = await run(),
      repeated = await run();
    assert.deepEqual(repeated, first);
    const cssFile = join(root, 'src/frontend/styles.css');
    await writeFile(
      cssFile,
      (await readFile(cssFile, 'utf8')) +
        '\n.cache-version-probe { color: #123456; }\n',
    );
    const changed = await run();
    assert.notEqual(changed.stylesheet, first.stylesheet);
    const html = await readFile(join(root, 'dist/index.html'), 'utf8');
    assert.ok(html.includes(changed.stylesheet));
    assert.ok(!html.includes(first.stylesheet));
    await readFile(join(root, 'dist' + changed.stylesheet));
    await readFile(join(root, 'dist' + changed.script));
    t.diagnostic(JSON.stringify({ first, repeated, changed }));
  },
);
