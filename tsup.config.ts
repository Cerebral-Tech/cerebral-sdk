import { defineConfig, type Options } from 'tsup';

// `npm run build` empties dist/ first: with `clean`, each of the two would delete what the other wrote.
const shared: Options = { format: ['cjs', 'esm'], dts: true, sourcemap: true, target: 'es2022' };

// Two builds and not one of two entries, so that index.js stays one file that takes in nothing of devnet.js.
export default defineConfig([
  { ...shared, entry: ['src/index.ts'] },
  { ...shared, entry: ['src/devnet.ts'], platform: 'node', external: ['@cerebral/sdk'] },
]);
