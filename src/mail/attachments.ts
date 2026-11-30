import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import type { Env } from '../config/env.js';

/** Default per-attachment cap: 25 MiB of decoded content. */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Largest text attachment returned inline when asked. */
export const INLINE_TEXT_MAX_BYTES = 32 * 1024;
const MAX_NAME_BYTES = 180;

export interface AttachmentInfo {
  /** IMAP BODYSTRUCTURE part id, e.g. "2" or "1.2". */
  partId: string;
  filename: string;
  mimeType: string;
  /** Approximate decoded size in bytes (base64 parts are estimated from the encoded size). */
  size: number;
  /** Encoded size reported by the server. */
  encodedSize: number;
  encoding?: string;
  disposition?: string;
  contentId?: string;
}

/** Subset of imapflow's MessageStructureObject that we read. */
export interface BodyStructureNode {
  part?: string;
  type?: string;
  parameters?: Record<string, string>;
  id?: string;
  encoding?: string;
  size?: number;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  childNodes?: BodyStructureNode[];
}

/**
 * Leaf parts that are attachments: anything with `Content-Disposition:
 * attachment`, any named part, and non-text leaves (images, PDFs, ...).
 * Unnamed text/plain and text/html leaves are the message body. An attached
 * message (message/rfc822) is one attachment; its inner parts are not listed.
 */
export function attachmentsFromStructure(root: BodyStructureNode | undefined): AttachmentInfo[] {
  const out: AttachmentInfo[] = [];
  const visit = (node: BodyStructureNode, isRoot: boolean) => {
    const type = (node.type ?? 'application/octet-stream').toLowerCase();
    if (type.startsWith('multipart/') && node.childNodes?.length) {
      for (const child of node.childNodes) visit(child, false);
      return;
    }
    // A single-part message has no part number; its body is part "1".
    const partId = node.part ?? (isRoot ? '1' : undefined);
    if (!partId) return;
    const disposition = node.disposition?.toLowerCase();
    const name = node.dispositionParameters?.filename ?? node.parameters?.name;
    const isBodyText = (type === 'text/plain' || type === 'text/html') && !name && disposition !== 'attachment';
    if (isBodyText) return;
    if (isRoot && !name && disposition !== 'attachment' && type.startsWith('text/')) return;
    const encodedSize = node.size ?? 0;
    const encoding = node.encoding?.toLowerCase();
    out.push({
      partId,
      filename: name ?? defaultName(partId, type),
      mimeType: type,
      size: encoding === 'base64' ? Math.floor((encodedSize * 3) / 4) : encodedSize,
      encodedSize,
      ...(encoding ? { encoding } : {}),
      ...(disposition ? { disposition } : {}),
      ...(node.id ? { contentId: node.id } : {}),
    });
  };
  if (root) visit(root, true);
  return out;
}

function defaultName(partId: string, type: string): string {
  const ext = type === 'message/rfc822' ? '.eml' : type === 'application/pdf' ? '.pdf' : '';
  return `part-${partId}${ext}`;
}

/**
 * A single path segment safe to create under the attachment directory: no
 * separators, control characters, Windows-reserved characters, leading dots
 * or `..`; at most 180 UTF-8 bytes with the extension preserved.
 */
export function safeSegment(raw: string, fallback: string): string {
  // Path parts are joined with "_" after dropping empty, "." and ".." parts.
  let name = raw
    .normalize('NFC')
    .split(/[\\/]/)
    .filter((part) => part.trim() !== '' && !/^\.+$/.test(part.trim()))
    .join('_');
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  name = name.replace(/[<>:"|?*]/g, '_');
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name || /^\.+$/.test(name)) name = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) name = `_${name}`;
  return truncateBytes(name, MAX_NAME_BYTES);
}

function truncateBytes(name: string, max: number): string {
  if (Buffer.byteLength(name) <= max) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const stem = Array.from(name.slice(0, name.length - ext.length));
  while (stem.length && Buffer.byteLength(stem.join('') + ext) > max) stem.pop();
  return stem.join('') + ext;
}

export interface SavedAttachment {
  path: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  text?: string;
}

export class AttachmentTooLargeError extends Error {}

/** Where attachments go and how large they may be. */
export class AttachmentStore {
  readonly dir: string;
  readonly maxBytes: number;

  constructor(env: Env, configDir: string) {
    const dir = env.OX_MCP_ATTACHMENT_DIR?.trim() || join(configDir, 'attachments');
    if (!isAbsolute(dir)) throw new Error('OX_MCP_ATTACHMENT_DIR must be an absolute path');
    this.dir = resolve(dir);
    const raw = env.OX_MCP_ATTACHMENT_MAX_BYTES?.trim();
    const max = raw === undefined || raw === '' ? DEFAULT_ATTACHMENT_MAX_BYTES : Number(raw);
    if (!/^\d+$/.test(raw ?? '0') || !Number.isSafeInteger(max) || max <= 0) {
      throw new Error('OX_MCP_ATTACHMENT_MAX_BYTES must be a positive integer');
    }
    this.maxBytes = max;
  }

  /** Refuse before downloading when the server-reported size is already over the cap. */
  checkDeclaredSize(info: AttachmentInfo): void {
    if (info.size > this.maxBytes) {
      throw new AttachmentTooLargeError(
        `Attachment "${info.filename}" is about ${info.size} bytes, over the ${this.maxBytes}-byte limit; not downloaded.`,
      );
    }
  }

  /** Directory for one message: <dir>/<account>/<folder>/<uid>. */
  messageDir(account: string, folder: string, uid: number): string {
    return join(this.dir, safeSegment(account, 'account'), safeSegment(folder, 'folder'), String(uid));
  }

  /**
   * Stream `content` to <dir>/<account>/<folder>/<uid>/<safe name>, with owner-only
   * permissions, through an exclusive temp file that never follows symlinks.
   * Stops and removes the partial file once more than `maxBytes` arrive.
   */
  async save(
    target: { account: string; folder: string; uid: number },
    info: AttachmentInfo,
    content: Readable,
    options: { includeText?: boolean } = {},
  ): Promise<SavedAttachment> {
    if (!Number.isSafeInteger(target.uid) || target.uid <= 0) throw new Error('Invalid UID');
    const filename = safeSegment(info.filename, `part-${safeSegment(info.partId, 'x')}`);
    const dir = await this.ensureMessageDir(target);
    const finalPath = join(dir, filename);
    const tempPath = join(dir, `.${randomUUID()}.part`);
    if (!finalPath.startsWith(this.dir + sep)) throw new Error('Refusing a path outside the attachment directory');

    const hash = createHash('sha256');
    const keep = options.includeText && isTextual(info.mimeType);
    const chunks: Buffer[] = [];
    let size = 0;
    const file = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        for await (const chunk of content) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          size += buf.length;
          if (size > this.maxBytes) {
            throw new AttachmentTooLargeError(
              `Attachment "${info.filename}" exceeds the ${this.maxBytes}-byte limit; download stopped and removed.`,
            );
          }
          hash.update(buf);
          if (keep && size <= INLINE_TEXT_MAX_BYTES) chunks.push(buf);
          await file.write(buf);
        }
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tempPath, finalPath);
    } catch (error) {
      content.destroy();
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      path: finalPath,
      filename,
      mimeType: info.mimeType,
      size,
      sha256: hash.digest('hex'),
      ...(keep && size <= INLINE_TEXT_MAX_BYTES ? { text: Buffer.concat(chunks).toString('utf8') } : {}),
    };
  }

  /** mkdir each level 0700 and refuse symlinks anywhere below the base directory. */
  private async ensureMessageDir(target: { account: string; folder: string; uid: number }): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const base = await realpath(this.dir);
    const segments = [safeSegment(target.account, 'account'), safeSegment(target.folder, 'folder'), String(target.uid)];
    let current = this.dir;
    for (const segment of segments) {
      current = join(current, segment);
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error('Refusing to write attachments through a non-directory or symlink');
      }
      await chmod(current, 0o700).catch(() => undefined);
    }
    const real = await realpath(current);
    if (real !== join(base, ...segments)) throw new Error('Refusing a path outside the attachment directory');
    return current;
  }
}

function isTextual(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    ['application/json', 'application/xml', 'application/csv', 'message/rfc822'].includes(mimeType)
  );
}
