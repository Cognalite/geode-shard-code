import { defineShard, type ShardContext } from '@geode/shard-sdk/server';
import { HarnessStatusCache, handleRoute, type Store } from './routes';

// Wave 1: settings and harness-status routes. Mark-scoped prompt/tools, delegation jobs, the
// git-status note and the composer/widgets are wired once the chat-mark and jobs seams land.
let context: ShardContext;
const harnesses = new HarnessStatusCache();
const store: Store = {
  get: (key, signal) => context.state.get(key, signal),
  set: (key, value, signal) => context.state.set(key, value, signal),
};

export default defineShard({
  start(value) { context = value; },
  routes: (input, signal) => handleRoute(input, store, harnesses, signal),
});
