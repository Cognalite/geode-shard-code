// Resolve `@geode/shard-sdk/server` and `/testing` from the built GEODE_CHECKOUT for standalone tests and scripts.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.GEODE_CHECKOUT) throw new Error('Set GEODE_CHECKOUT to the built Geode checkout (its geode/ directory).');
const checkout = resolve(process.env.GEODE_CHECKOUT);
const sdk = { ...await import(pathToFileURL(join(checkout, 'dist/sdk/server.js')).href) };
const testing = { ...await import(pathToFileURL(join(checkout, 'dist/sdk/testing.js')).href) };
Bun.plugin({
  name: 'geode-sdk-server',
  setup(build) {
    build.module('@geode/shard-sdk/server', () => ({ exports: sdk, loader: 'object' }));
    build.module('@geode/shard-sdk/testing', () => ({ exports: testing, loader: 'object' }));
  },
});
