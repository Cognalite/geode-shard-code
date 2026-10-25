import { defineShard, routeText, type Json, type ShardContext } from '@geode/shard-sdk/server';
import { codeContext } from './context';
import { DelegationService } from './delegation-service';
import { CodeError } from './errors';
import { CHAT_MARK_LABEL, CODING_PROMPT, CODING_PROMPT_ID, CODING_PROMPT_LABEL } from './prompt';
import { HarnessStatusCache, handleRoute } from './routes';
import { stateKV } from './store';
import { codeTools } from './tools';

let context: ShardContext;
const kv = stateKV(() => context.state);
const harnesses = new HarnessStatusCache();
const log = (message: string, data?: Json) => { void context?.activity.log('warn', message, data).catch(() => {}); };
const delegations = new DelegationService(kv, { log, emit: (name, data) => { void context?.ui.emit(name, data).catch(() => {}); } });
let reconciliation: Promise<void> | undefined;
// The jobs API is admitted only after start() returns. Gate every public entry on recovery.
function reconcile(): Promise<void> {
  return reconciliation ??= delegations.recover(context.jobs).then(() => {}).catch(error => { reconciliation = undefined; throw error; });
}
async function ownerRequest(chatId: string, signal?: AbortSignal): Promise<string | undefined> {
  const page = await context.chats.get(chatId, { limit: 50, text: true }, signal);
  const latest = page.messages.filter(message => message.role === 'user').at(-1);
  if (!latest || latest.truncated || latest.attachments.length || !latest.text.trim()) return undefined;
  return latest.text;
}
const tools = codeTools(() => ({ kv, delegations, harnesses, jobs: () => context.jobs, log, ownerRequest }));
for (const tool of Object.values(tools)) {
  const handler = tool.handler;
  tool.handler = async (...args) => { await reconcile(); return handler(...args); };
}

/** A visible chat's working folder. Owner routes never take a path from the client. */
async function chatFolder(chatId: string, signal?: AbortSignal): Promise<string> {
  let chat;
  try { chat = (await context.chats.get(chatId, { limit: 1, text: true }, signal)).chat; }
  catch { throw new CodeError('unknown_chat', 'That chat is not available.', 404); }
  if (chat.hidden || chat.checkChat || !chat.folder) throw new CodeError('unknown_chat', 'That chat is not available.', 404);
  return chat.folder;
}

export default defineShard({
  // Code chats hand the real work to a harness, so Geode's own turns carry only the focused core context.
  chatMark: { label: CHAT_MARK_LABEL, focusedContext: true },
  systemPrompt: [{ id: CODING_PROMPT_ID, label: CODING_PROMPT_LABEL, text: CODING_PROMPT, scope: 'marked' }],
  tools,

  start(value) {
    context = value;
    reconciliation = undefined;
  },

  // Owner Stop, chat Stop, chat deletion and withdrawal: Geode settles the job, then this stops
  // the delegation's process tree within the deadline (about two seconds).
  jobs: {
    async cancel(job, signal) {
      // Stop may arrive before jobs.start's receipt; its start data already identifies the pending delegation.
      const id = delegations.byJob(job.id) ?? (job.data as { delegationId?: string } | undefined)?.delegationId;
      if (id) await delegations.stopAndWait(id, job.status === 'interrupted' ? 'interrupted' : 'cancelled', signal);
    },
  },

  // Per-turn facts for code chats only: harness availability, git status and this chat's delegations.
  context: async (input, signal, ctx) => { await reconcile(); return codeContext(input, { kv, harnesses, delegations, shardId: ctx.shard.id }, signal); },

  routes: async (input, signal, ctx) => { await reconcile(); return handleRoute({
    method: input.method,
    path: input.path,
    body: () => { try { return input.body ? routeText(input) : ''; } catch { throw new CodeError('invalid_body', 'Send a JSON object.'); } },
  }, { kv, harnesses, delegations, shardId: ctx.shard.id, label: CHAT_MARK_LABEL, chatFolder, emit: (name, data) => { void ctx.ui.emit(name, data ?? null).catch(() => {}); } }, signal); },

  async shutdown() { await delegations.stopAll(); },
});
