import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ImapFlow, ImapFlowOptions } from 'imapflow';
import { z } from 'zod';
import type { Logger } from '../core/logger.js';
import { attachmentsFromStructure, safeSegment, type BodyStructureNode } from './attachments.js';
import { describeWatch, type WatchConfig } from './watch-config.js';

export const FEATURE_SET = 'ox.inbox';
export const NEW_MAIL_TAG = 'ox:new-mail';
/** Newest messages announced one by one after an outage; older ones get one summary event. */
export const MAX_CATCH_UP = 100;
const MAX_PENDING = 1000;
const MAX_PENDING_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_IDLE_MS = 4 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const FETCH_BATCH = 50;
/** Sender values that go into tags: lower-case, no spaces or glob characters. */
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const ADDRESS = /^[a-z0-9._%+'=-]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export interface PushEventParams {
  featureSet: string;
  eventId: string;
  timestamp: string;
  tags: string[];
  origin: Record<string, unknown>;
  payload: { content: { type: 'text'; text: string }[] };
}

/** Hands one event to the host; resolves once the host accepted it or reported a duplicate. */
export type Deliver = (event: PushEventParams) => Promise<void>;

export interface InboxWatcherOptions {
  accountId: string;
  mailbox: string;
  config: WatchConfig;
  stateDir: string;
  /** Builds fresh connection options (auth may refresh between connects). */
  connectOptions: () => Promise<ImapFlowOptions>;
  flowFactory: (options: ImapFlowOptions) => ImapFlow;
  deliver: Deliver;
  logger: Logger;
  now?: () => number;
  random?: () => number;
}

const stateSchema = z.object({
  version: z.literal(1),
  uidValidity: z.string().optional(),
  lastUid: z.number().int().nonnegative().optional(),
  pending: z.array(
    z.object({
      featureSet: z.string(),
      eventId: z.string(),
      timestamp: z.string(),
      tags: z.array(z.string()),
      origin: z.record(z.unknown()),
      payload: z.object({ content: z.array(z.object({ type: z.literal('text'), text: z.string() })) }),
    }),
  ),
});
type State = z.infer<typeof stateSchema>;

type Mode = 'stopped' | 'connecting' | 'idle' | 'poll' | 'backoff';

/**
 * Watches one folder of one account for new mail on a dedicated, read-only
 * (EXAMINE) IMAP connection. IDLE gives immediate notice; a catch-up scan runs
 * after every (re)connect and every `pollSeconds`, which is also the whole
 * mechanism when the server lacks IDLE (imapflow then NOOPs every 2 minutes).
 *
 * The UIDVALIDITY / last-UID watermark and undelivered events live in one
 * atomically written state file, so a restart neither replays old mail nor
 * loses queued events. The first start (or a UIDVALIDITY change) takes a
 * quiet baseline at UIDNEXT-1. No message body is fetched: only envelope,
 * size, internal date and MIME structure.
 */
export class InboxWatcher {
  private state: State = { version: 1, pending: [] };
  private loaded = false;
  private stopped = true;
  private client: ImapFlow | undefined;
  private wakeStop: (() => void) | undefined;
  private loop: Promise<void> | undefined;
  private scanChain: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private scanQueued = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private deliveryFailures = 0;
  private mode: Mode = 'stopped';
  private failures = 0;
  private lastError: string | undefined;
  private lastScanAt: number | undefined;
  private connectedAt: number | undefined;
  private delivered = 0;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly file: string;

  constructor(private readonly options: InboxWatcherOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.file = join(
      options.stateDir,
      `inbox-watch-${safeSegment(options.accountId, 'account')}-${safeSegment(options.config.folder, 'folder')}.json`,
    );
  }

  get running(): boolean {
    return !this.stopped;
  }

  /** Start (idempotent). Loads the state file first; an unreadable file stops the watcher with an error. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    try {
      if (!this.loaded) await this.load();
    } catch (error) {
      this.stopped = true;
      this.mode = 'stopped';
      this.lastError = message(error);
      this.log('error', `state unreadable, not watching: ${this.lastError}`);
      return;
    }
    this.loop = this.run();
    this.flush();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.mode = 'stopped';
    clearInterval(this.pollTimer);
    clearTimeout(this.retryTimer);
    this.wakeStop?.();
    this.client?.close();
    await this.loop?.catch(() => undefined);
    await this.flushing?.catch(() => undefined);
  }

  status() {
    return {
      account: this.options.accountId,
      mailbox: this.options.mailbox,
      ...describeWatch(this.options.config),
      mode: this.mode,
      connectedSince: this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      lastScan: this.lastScanAt ? new Date(this.lastScanAt).toISOString() : null,
      uidValidity: this.state.uidValidity ?? null,
      lastUid: this.state.lastUid ?? null,
      pending: this.state.pending.length,
      delivered: this.delivered,
      lastError: this.lastError ?? null,
    };
  }

  // --- connection loop ---

  private async run(): Promise<void> {
    while (!this.stopped) {
      this.mode = 'connecting';
      try {
        await this.session();
      } catch (error) {
        if (!this.stopped) {
          this.lastError = message(error);
          this.log('warn', `connection failed: ${this.lastError}`);
        }
      } finally {
        clearInterval(this.pollTimer);
        this.connectedAt = undefined;
        this.client?.close();
        this.client = undefined;
      }
      if (this.stopped) break;
      this.failures++;
      const delay = backoff(this.failures, this.random);
      this.mode = 'backoff';
      this.log('info', `reconnecting in ${Math.round(delay / 1000)} s`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        this.wakeStop = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  /** One connection: connect, EXAMINE, catch up, then wait for EXISTS / timer until the connection ends. */
  private async session(): Promise<void> {
    const client = this.options.flowFactory({
      ...(await this.options.connectOptions()),
      maxIdleTime: MAX_IDLE_MS,
      missingIdleCommand: 'NOOP',
    });
    this.client = client;
    const closed = new Promise<void>((resolve) => {
      client.once('close', () => resolve());
      this.wakeStop = () => resolve();
    });
    client.on('error', (error: unknown) => {
      this.lastError = message(error);
    });
    client.on('exists', () => this.requestScan());
    if (this.stopped) return;
    await client.connect();
    await client.mailboxOpen(this.options.config.folder, { readOnly: true });
    this.connectedAt = this.now();
    await this.scanNow();
    this.failures = 0;
    this.lastError = undefined;
    this.mode = client.capabilities.has('IDLE') ? 'idle' : 'poll';
    this.log('info', `watching ${this.options.config.folder} (${this.mode})`);
    this.pollTimer = setInterval(() => this.requestScan(), this.options.config.pollSeconds * 1000);
    await closed;
    if (!this.stopped) throw new Error('connection closed');
  }

  private requestScan(): void {
    if (this.scanQueued || this.stopped) return;
    this.scanQueued = true;
    this.scanChain = this.scanChain.then(async () => {
      this.scanQueued = false;
      try {
        await this.scan();
      } catch (error) {
        // A failed scan usually means a dead connection; drop it so the loop reconnects and catches up.
        this.lastError = message(error);
        this.log('warn', `scan failed: ${this.lastError}`);
        this.client?.close();
      }
    });
  }

  /** Scan in the serialized chain and surface its error to the caller; the chain itself never stays rejected. */
  private scanNow(): Promise<void> {
    const scan = this.scanChain.then(() => this.scan());
    this.scanChain = scan.catch(() => undefined);
    return scan;
  }

  // --- scanning ---

  private async scan(): Promise<void> {
    const client = this.client;
    if (!client || this.stopped || typeof client.mailbox !== 'object' || !client.mailbox) return;
    const box = client.mailbox;
    const uidValidity = String(box.uidValidity);
    const folder = this.options.config.folder;

    if (this.state.uidValidity !== uidValidity || this.state.lastUid === undefined) {
      const first = this.state.uidValidity === undefined;
      const baseline = Math.max(0, Number(box.uidNext ?? 1) - 1);
      this.log(
        first ? 'info' : 'warn',
        first
          ? `first start: baseline at UID ${baseline}, existing mail stays quiet`
          : `UIDVALIDITY changed (${this.state.uidValidity} -> ${uidValidity}): new baseline at UID ${baseline}, ${this.state.pending.length} queued event(s) kept`,
      );
      await this.update((state) => ({ ...state, uidValidity, lastUid: baseline }));
      this.lastScanAt = this.now();
      return;
    }

    const last = this.state.lastUid;
    const found = (await client.search({ uid: `${last + 1}:*` }, { uid: true })) || [];
    const uids = [...new Set(found)].filter((uid) => uid > last).sort((a, b) => a - b);
    this.lastScanAt = this.now();
    if (!uids.length) return;

    const announce = uids.slice(-MAX_CATCH_UP);
    const skipped = uids.length - announce.length;
    const events: PushEventParams[] = [];
    if (skipped > 0) events.push(this.summaryEvent(uidValidity, uids[0], uids[skipped - 1], skipped));
    for (let i = 0; i < announce.length; i += FETCH_BATCH) {
      const batch = announce.slice(i, i + FETCH_BATCH);
      const rows: PushEventParams[] = [];
      for await (const msg of client.fetch(
        batch,
        { uid: true, envelope: true, bodyStructure: true, size: true, internalDate: true },
        { uid: true },
      )) {
        rows.push(this.mailEvent(uidValidity, msg));
      }
      rows.sort((a, b) => Number(a.origin.uid) - Number(b.origin.uid));
      events.push(...rows);
    }
    // Advance the watermark in the same write that queues the events.
    await this.update((state) => {
      const pending = [...state.pending, ...events];
      const dropped = Math.max(0, pending.length - MAX_PENDING);
      if (dropped) this.log('warn', `queue full: dropped ${dropped} oldest undelivered event(s)`);
      return { ...state, lastUid: uids[uids.length - 1], pending: pending.slice(dropped) };
    });
    this.log('info', `${events.length} new-mail event(s) queued in ${folder}`);
    this.flush();
  }

  private mailEvent(
    uidValidity: string,
    msg: {
      uid: number;
      size?: number;
      internalDate?: Date | string;
      envelope?: { date?: Date | string; subject?: string; from?: { name?: string; address?: string }[] };
      bodyStructure?: unknown;
    },
  ): PushEventParams {
    const { accountId, mailbox, config } = this.options;
    const sender = msg.envelope?.from?.[0];
    const fromAddress = clean(sender?.address ?? '', 254) || undefined;
    const fromName = clean(sender?.name ?? '', 120);
    const from = fromName && fromAddress ? `${fromName} <${fromAddress}>` : (fromAddress ?? (fromName || '(unknown sender)'));
    const subject = clean(msg.envelope?.subject ?? '', 300) || '(no subject)';
    const date = isoOrNull(msg.envelope?.date) ?? isoOrNull(msg.internalDate);
    const attachments = attachmentsFromStructure(msg.bodyStructure as BodyStructureNode | undefined);
    // Tags only describe the message; the host's gate rules decide what wakes the agent.
    const address = fromAddress?.toLowerCase();
    const domain = address?.split('@').pop();
    const tags = [
      NEW_MAIL_TAG,
      `ox:account:${accountId}`,
      ...(attachments.length ? ['ox:has-attachments'] : []),
      ...(domain && DOMAIN.test(domain) ? [`ox:from-domain:${domain}`] : []),
      ...(address && ADDRESS.test(address) ? [`ox:from:${address}`] : []),
    ];
    const size = msg.size ?? 0;
    const lines = [
      `[Mail] New message in ${mailbox} (server "${accountId}", ${config.folder}, UID ${msg.uid})`,
      `From: ${from}`,
      `Subject: ${subject}`,
      `Date: ${date ?? 'unknown'} · ${formatSize(size)} · ${attachments.length ? `${attachments.length} attachment(s)` : 'no attachments'}`,
      `Open it with email_read {"server":"${accountId}","folder":${JSON.stringify(config.folder)},"uid":${msg.uid}}` +
        (attachments.length ? '; list attachments with email_list_attachments.' : '.'),
    ];
    return {
      featureSet: FEATURE_SET,
      eventId: `ox:${accountId}:${config.folder}:${uidValidity}:${msg.uid}`,
      timestamp: isoOrNull(msg.internalDate) ?? new Date(this.now()).toISOString(),
      tags,
      origin: {
        server: 'ox-mcp',
        account: accountId,
        mailbox,
        folder: config.folder,
        uid: msg.uid,
        uidValidity,
        from,
        ...(fromAddress ? { fromAddress } : {}),
        subject,
        date,
        size,
        hasAttachments: attachments.length > 0,
        attachmentCount: attachments.length,
      },
      payload: { content: [{ type: 'text', text: lines.join('\n') }] },
    };
  }

  private summaryEvent(uidValidity: string, firstUid: number, lastUid: number, count: number): PushEventParams {
    const { accountId, mailbox, config } = this.options;
    return {
      featureSet: FEATURE_SET,
      eventId: `ox:${accountId}:${config.folder}:${uidValidity}:${firstUid}-${lastUid}`,
      timestamp: new Date(this.now()).toISOString(),
      tags: [NEW_MAIL_TAG, 'ox:catch-up', `ox:account:${accountId}`],
      origin: { server: 'ox-mcp', account: accountId, mailbox, folder: config.folder, uidValidity, firstUid, lastUid, count },
      payload: {
        content: [
          {
            type: 'text',
            text:
              `[Mail] ${count} more new message(s) in ${mailbox} (server "${accountId}", ${config.folder}, UIDs ${firstUid}-${lastUid}) ` +
              `arrived while the watcher was offline and are not announced one by one. Use email_list or email_search to see them.`,
          },
        ],
      },
    };
  }

  // --- delivery ---

  /** Deliver queued events in order; on failure keep them and retry with backoff. */
  private flush(): void {
    if (this.flushing || this.stopped || !this.state.pending.length) return;
    this.flushing = (async () => {
      try {
        while (!this.stopped && this.state.pending.length) {
          const event = this.state.pending[0];
          await this.options.deliver(event);
          this.delivered++;
          this.log('info', `event ${event.eventId} accepted by the host`);
          this.deliveryFailures = 0;
          await this.update((state) => ({ ...state, pending: state.pending.filter((e) => e.eventId !== event.eventId) }));
        }
      } catch (error) {
        this.deliveryFailures++;
        this.lastError = `delivery: ${message(error)}`;
        const delay = backoff(this.deliveryFailures, this.random);
        this.log('warn', `event delivery failed (${message(error)}); retrying in ${Math.round(delay / 1000)} s`);
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.flush(), delay);
      } finally {
        this.flushing = undefined;
      }
    })();
  }

  // --- state file ---

  private async load(): Promise<void> {
    const info = await lstat(this.file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info) {
      if (!info.isFile()) throw new Error(`${this.file} is not a regular file`);
      const parsed = stateSchema.parse(JSON.parse(await readFile(this.file, 'utf8')));
      const cutoff = this.now() - MAX_PENDING_AGE_MS;
      const fresh = parsed.pending.filter((e) => Date.parse(e.timestamp) >= cutoff || Number.isNaN(Date.parse(e.timestamp)));
      if (fresh.length < parsed.pending.length) {
        this.log('warn', `dropped ${parsed.pending.length - fresh.length} queued event(s) older than 7 days`);
      }
      this.state = { ...parsed, pending: fresh };
    }
    this.loaded = true;
  }

  /** Serialized read-modify-write of the state, so scans and deliveries never overwrite each other. */
  private update(mutate: (state: State) => State): Promise<void> {
    const run = this.writes.then(async () => {
      const next = mutate(this.state);
      await this.write(next);
      this.state = next;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  private async write(next: State): Promise<void> {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(`${JSON.stringify(next)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, this.file);
      const dir = await open(this.options.stateDir, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw new Error(`watch state could not be saved: ${message(error)}`);
    }
  }

  private log(level: 'info' | 'warn' | 'error', text: string): void {
    this.options.logger[level](`watch ${this.options.accountId}: ${text}`);
  }
}

export function backoff(failures: number, random: () => number): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(Math.max(failures - 1, 0), 16));
  return base + Math.floor(base * 0.25 * random());
}

/** Single-line, control-free, bounded header text (headers are untrusted). */
function clean(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function isoOrNull(value: Date | string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
