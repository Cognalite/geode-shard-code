// Private attachment staging strictly inside <storage>/private/attachments/<threadId>/ (outside project trees).
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { ShardContext } from '@geode/shard-sdk/server';
import type { AttachmentRef } from '../shared/types';

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function safeSegment(value: string, fallback: string): string {
  const clean = basename(value).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return clean || fallback;
}

function safeThreadDir(storagePath: string, threadId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) throw new Error('Invalid thread id for attachment staging.');
  return resolve(storagePath, 'private', 'attachments', threadId);
}

export class AttachmentStore {
  constructor(private readonly storagePath: string) {}

  dirForThread(threadId: string): string {
    return safeThreadDir(this.storagePath, threadId);
  }

  /** Stage raw bytes directly into private thread attachment storage. */
  async stageBytes(threadId: string, name: string, mime: string, bytes: Uint8Array): Promise<AttachmentRef> {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment exceeds the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit.`);
    }
    const dir = this.dirForThread(threadId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const id = `att_${randomUUID()}`;
    const safeName = safeSegment(name, 'attachment');
    const localPath = join(dir, `${id}-${safeName}`);
    await writeFile(localPath, bytes, { mode: 0o600 });
    return {
      id,
      name: safeName,
      mime: mime || 'application/octet-stream',
      size: bytes.byteLength,
      image: mime.toLowerCase().startsWith('image/'),
      localPath,
    };
  }

  /** Read an uploaded Shard blob from `context.blobs` and stage it outside project trees. */
  async stageFromBlob(context: Pick<ShardContext, 'blobs'>, threadId: string, blobKey: string, name?: string): Promise<AttachmentRef> {
    const blob = await context.blobs.get(blobKey);
    if (!blob) throw new Error(`Uploaded blob not found: ${blobKey}`);
    if (blob.size > MAX_ATTACHMENT_BYTES) {
      await blob.body.cancel().catch(() => {});
      throw new Error(`Attachment exceeds the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB limit.`);
    }
    const buffer = new Uint8Array(await new Response(blob.body).arrayBuffer());
    return this.stageBytes(threadId, name ?? basename(blobKey), blob.contentType, buffer);
  }

  /** Resolve client-submitted attachment IDs strictly against files staged in this thread's private folder. */
  async resolveStaged(
    threadId: string,
    refs: readonly { id?: string; name?: string; mime?: string; size?: number; image?: boolean }[],
  ): Promise<AttachmentRef[]> {
    if (!refs.length) return [];
    const dir = this.dirForThread(threadId);
    let entries: string[];
    try { entries = await readdir(dir); } catch { entries = []; }
    const out: AttachmentRef[] = [];
    for (const ref of refs) {
      const id = typeof ref.id === 'string' ? ref.id.trim() : '';
      if (!/^att_[A-Za-z0-9-]+$/.test(id)) continue;
      const match = entries.find(file => file.startsWith(`${id}-`));
      if (!match) continue;
      const localPath = join(dir, match);
      const info = await stat(localPath).catch(() => null);
      if (!info?.isFile()) continue;
      const mime = typeof ref.mime === 'string' && ref.mime ? ref.mime : 'application/octet-stream';
      const name = typeof ref.name === 'string' && ref.name ? safeSegment(ref.name, 'attachment') : match.slice(id.length + 1) || 'attachment';
      out.push({
        id,
        name,
        mime,
        size: info.size,
        image: mime.toLowerCase().startsWith('image/'),
        localPath,
      });
    }
    return out;
  }

  /** Delete all staged attachments for a deleted thread. */
  async removeThread(threadId: string): Promise<void> {
    const dir = this.dirForThread(threadId);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
