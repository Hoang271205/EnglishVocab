import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { sample } from './fixtures';
import { entrySchema } from '../src/content/schema';

test('browser locale pruning preserves schema output and validation issues', async () => {
  const helper = '../scripts/zod-browser-locale.mjs';
  const { zodBrowserLocale } = await import(helper);
  const result = await build({
    stdin: {
      contents: "export { entrySchema } from './src/content/schema';",
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    minify: true,
    metafile: true,
    plugins: [zodBrowserLocale],
  });
  const bundled = await import(
    'data:text/javascript;base64,' +
      Buffer.from(result.outputFiles[0]!.text).toString('base64')
  );
  const valid = sample();
  const invalid = [
    null,
    {},
    { ...valid, id: '!' },
    { ...valid, extra: 1 },
    { ...valid, examples: [] },
    { ...valid, cefr: { ...valid.cefr, status: 'unknown' } },
    {
      ...valid,
      provenance: [{ ...valid.provenance[0], url: 'javascript:alert(1)' }],
    },
  ];
  assert.deepEqual(bundled.entrySchema.parse(valid), entrySchema.parse(valid));
  for (const input of invalid) {
    const original = entrySchema.safeParse(input),
      browser = bundled.entrySchema.safeParse(input);
    assert.equal(browser.success, original.success);
    if (!original.success)
      assert.deepEqual(
        JSON.parse(JSON.stringify(browser.error.issues)),
        JSON.parse(JSON.stringify(original.error.issues)),
      );
  }
  const locales = Object.keys(result.metafile.inputs).filter((p) =>
    /locales\/(?!index)/.test(p),
  );
  assert.deepEqual(locales, ['node_modules/zod/v4/locales/en.js']);
});
