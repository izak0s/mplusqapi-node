import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync('./package.json', 'utf8')) as { version: string };

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  define: {
    __PKG_VERSION__: JSON.stringify(pkg.version),
  },
  dts: {
    // tsup's dts worker injects baseUrl, which TypeScript 6 deprecates (TS5101)
    compilerOptions: { ignoreDeprecations: '6.0' },
  },
  sourcemap: false,
  clean: false, // npm run clean handles it
  target: 'es2020',
  outDir: 'dist',
});
