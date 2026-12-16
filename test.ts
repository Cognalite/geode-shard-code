// The Native feature suite, run by Geode's `test:native` with GEODE_CHECKOUT set to a built checkout.
// Unit suites need only Bun; tests/journey.test.ts drives that checkout's real server and UI.
import { join, resolve } from 'node:path';

if (!process.env.GEODE_CHECKOUT) throw new Error('Set GEODE_CHECKOUT to the built Geode checkout (its geode/ directory).');
const checkout = resolve(process.env.GEODE_CHECKOUT);
if (!await Bun.file(join(checkout, 'dist/sdk/testing.js')).exists()) throw new Error('Build GEODE_CHECKOUT before running the feature suite.');
const files = process.argv.slice(2);
const child = Bun.spawn([process.execPath, 'test', '--preload', './tests/setup.ts', '--timeout', '240000', ...(files.length ? files : ['./tests'])], {
  cwd: import.meta.dir,
  env: { ...process.env, GEODE_CHECKOUT: checkout },
  stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exitCode = await child.exited;
