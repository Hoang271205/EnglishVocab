// esbuild retains `export * as locales` namespaces. Limit this browser-only
// barrel to English; server/extension builds and validation schemas are unchanged.
import { readFile } from 'node:fs/promises';
export const zodBrowserLocale = {
  name: 'zod-browser-english',
  setup(build) {
    build.onLoad(
      { filter: /[/\\]zod[/\\]v4[/\\]locales[/\\]index\.js$/ },
      async (args) => {
        const contents = await readFile(args.path, 'utf8');
        if (!contents.includes('"./en.js"'))
          throw new Error('Unsupported Zod locale barrel');
        return {
          contents: 'export { default as en } from "./en.js";',
          loader: 'js',
        };
      },
    );
  },
};
