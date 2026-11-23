// Resolve `@geode/shard-sdk/server` from the built GEODE_CHECKOUT for standalone tests and scripts.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.GEODE_CHECKOUT) throw new Error('Set GEODE_CHECKOUT to the built Geode checkout (its geode/ directory).');
const sdk = { ...await import(pathToFileURL(join(resolve(process.env.GEODE_CHECKOUT), 'dist/sdk/server.js')).href) };
Bun.plugin({
  name: 'geode-sdk-server',
  setup(build) {
    build.module('@geode/shard-sdk/server', () => ({ exports: sdk, loader: 'object' }));
  },
});
