// Compare a retained production dist with the current build.
// node --experimental-vm-modules scripts/benchmark-frontend-delivery.mjs <before-dir>
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { SourceTextModule } from 'node:vm';
import { chromium } from 'playwright';
import { startServer } from './serve.mjs';

const before = process.argv[2];
if (!before) throw new Error('Provide a retained before-build directory');
const report = {
  profile: {
    engine: process.version,
    viewport: '390x844',
    cpuSlowdown: 4,
    latencyMs: 80,
    downloadMbps: 5,
    uploadMbps: 1,
    coldRuns: 5,
    auth: 'mocked guest',
    parse: 'V8 SourceTextModule construction, 15 passes, no evaluation',
  },
  builds: {},
};
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
  headless: true,
});
await mkdir('.browser-check/perf81011', { recursive: true });
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  for (const [label, directory] of [
    ['before', before],
    ['after', 'dist'],
  ]) {
    const files = await readdir(directory, { recursive: true });
    const sources = await Promise.all(
      files
        .filter((p) => p.endsWith('.js'))
        .map(async (p) => ({
          path: p,
          text: await readFile(resolve(directory, p), 'utf8'),
        })),
    );
    const sizes = sources.map((s) => ({
      path: s.path,
      bytes: Buffer.byteLength(s.text),
      gzip: gzipSync(s.text).length,
    }));
    const parse = Array.from({ length: 15 }, () => {
      const start = performance.now();
      for (const source of sources) new SourceTextModule(source.text);
      return performance.now() - start;
    });
    const css = await Promise.all(
      files
        .filter((p) => p.endsWith('.css'))
        .map((p) => readFile(resolve(directory, p))),
    );
    const server = await startServer(resolve(directory), 0);
    const origin = `http://localhost:${server.address().port}`;
    const runs = [];
    try {
      for (let i = 0; i < 5; i++) {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();
        await page.route('**/api/auth/me', (route) =>
          route.fulfill({ json: { user: null } }),
        );
        await page.route('**/_vercel/**', (route) => route.abort());
        await page.addInitScript(() => {
          window.deliveryMetrics = { lcp: 0, cls: 0 };
          new PerformanceObserver((list) => {
            for (const e of list.getEntries())
              window.deliveryMetrics.lcp = e.startTime;
          }).observe({ type: 'largest-contentful-paint', buffered: true });
          new PerformanceObserver((list) => {
            for (const e of list.getEntries())
              if (!e.hadRecentInput) window.deliveryMetrics.cls += e.value;
          }).observe({ type: 'layout-shift', buffered: true });
        });
        const cdp = await context.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 80,
          downloadThroughput: (5 * 1024 * 1024) / 8,
          uploadThroughput: (1024 * 1024) / 8,
        });
        await page.coverage.startCSSCoverage();
        await page.goto(origin, { waitUntil: 'networkidle' });
        await page
          .locator('.welcome-page, .welcome-shell, .welcome-hero')
          .first()
          .waitFor();
        const metrics = await page.evaluate(() => ({
          ...window.deliveryMetrics,
          cssReady: [
            ...document.querySelectorAll('link[rel="stylesheet"]'),
          ].every((link) => !!link.sheet),
          overflow: document.documentElement.scrollWidth > innerWidth,
        }));
        const coverage = await page.coverage.stopCSSCoverage();
        const all = coverage.reduce((n, s) => n + s.text.length, 0);
        const used = coverage.reduce(
          (n, s) => n + s.ranges.reduce((m, r) => m + r.end - r.start, 0),
          0,
        );
        runs.push({ ...metrics, cssCoveragePercent: (100 * used) / all });
        if (!metrics.cssReady || metrics.overflow)
          throw new Error('Stylesheet or mobile layout regression');
        if (i === 0)
          await page.screenshot({
            path: `.browser-check/perf81011/${label}-mobile.png`,
            fullPage: true,
          });
        await context.close();
      }
    } finally {
      await new Promise((ok) => server.close(ok));
    }
    report.builds[label] = {
      totalJsBytes: sizes.reduce((n, s) => n + s.bytes, 0),
      totalJsGzip: sizes.reduce((n, s) => n + s.gzip, 0),
      largestJs: sizes.sort((a, b) => b.bytes - a.bytes)[0],
      totalCssBytes: css.reduce((n, s) => n + s.length, 0),
      totalCssGzip: css.reduce((n, s) => n + gzipSync(s).length, 0),
      parseMedianMs: median(parse),
      lcpMedianMs: median(runs.map((r) => r.lcp)),
      runs,
    };
  }
  await writeFile(
    'docs/performance/frontend-delivery-2026-12-04.json',
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
}
