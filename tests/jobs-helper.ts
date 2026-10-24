import type { ShardJob } from '@geode/shard-sdk/server';
import type { Jobs } from '../server/handoff';

export function fakeJobs(chatId = 'chat-a') {
  const records = new Map<string, ShardJob>();
  const completions: string[] = [];
  const running = (id: string) => {
    const job = records.get(id);
    if (!job) throw Object.assign(new Error('Missing job'), { code: 'job_not_found' });
    if (job.status !== 'running') throw Object.assign(new Error('Job settled'), { code: 'job_settled' });
    return job;
  };
  const api: Jobs = {
    async start(input) {
      const id = `job-${records.size + 1}`;
      records.set(id, { ...input, id, shardId: 'code', chatId, status: 'running', background: false, createdAt: Date.now(), updatedAt: Date.now() });
      return { id };
    },
    async progress(id, value) {
      if (Buffer.byteLength(JSON.stringify(value.data ?? null)) > 4096) throw Error('Progress too large');
      running(id).progress = { ...value, at: Date.now() };
      return records.get(id)!;
    },
    async complete(id, value) {
      if (Buffer.byteLength(JSON.stringify(value.data ?? null)) > 16384) throw Error('Completion too large');
      const job = running(id);
      completions.push(id);
      job.status = value.error ? 'failed' : 'completed';
      job.result = { text: value.text, data: value.data };
      job.settledAt = Date.now();
      return structuredClone(job);
    },
    async get(id) { return structuredClone(records.get(id) ?? null); },
    async list(chat) { return [...records.values()].filter(job => !chat || chat === job.chatId).map(job => structuredClone(job)); },
  };
  return { api, records, completions };
}
