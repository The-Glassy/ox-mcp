import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImapFlow } from 'imapflow';
import { InboxWatcher, MAX_CATCH_UP, backoff, type PushEventParams } from '../../src/mail/inbox-watcher.js';
import { resolveWatchConfig, type WatchConfig } from '../../src/mail/watch-config.js';
import { configSchema } from '../../src/config/config.schema.js';
import { silentLogger } from '../tools/harness.js';

interface FakeMessage {
  uid: number;
  from: string;
  subject: string;
  attachment?: boolean;
}

/** Shared mailbox state across fake connections, like a real server. */
class FakeServer {
  uidValidity = 100n;
  messages: FakeMessage[] = [];
  connections: FakeFlow[] = [];
  idle = true;
  failConnects = 0;
  commands: string[] = [];

  get uidNext() {
    return (this.messages.at(-1)?.uid ?? 0) + 1;
  }

  add(m: Omit<FakeMessage, 'uid'>): number {
    const uid = this.uidNext;
    this.messages.push({ uid, ...m });
    for (const c of this.connections) if (c.open) c.emit('exists', { path: 'INBOX', count: this.messages.length });
    return uid;
  }

  factory = () => {
    const flow = new FakeFlow(this);
    this.connections.push(flow);
    return flow as unknown as ImapFlow;
  };
}

class FakeFlow extends EventEmitter {
  open = false;
  mailbox: false | { uidValidity: bigint; uidNext: number } = false;
  capabilities: Map<string, boolean>;
  constructor(private readonly server: FakeServer) {
    super();
    this.capabilities = new Map(server.idle ? [['IDLE', true]] : []);
  }
  async connect() {
    if (this.server.failConnects > 0) {
      this.server.failConnects--;
      throw new Error('connect ECONNREFUSED');
    }
    this.open = true;
  }
  async mailboxOpen(path: string, options: { readOnly?: boolean }) {
    this.server.commands.push(options.readOnly ? `EXAMINE ${path}` : `SELECT ${path}`);
    this.mailbox = { uidValidity: this.server.uidValidity, uidNext: this.server.uidNext };
  }
  async search(query: { uid: string }) {
    this.server.commands.push(`UID SEARCH ${query.uid}`);
    const from = Number(query.uid.split(':')[0]);
    const uids = this.server.messages.map((m) => m.uid);
    const hits = uids.filter((u) => u >= from);
    return hits.length ? hits : uids.slice(-1); // "n:*" always includes the highest UID
  }
  async *fetch(uids: number[], query: Record<string, boolean>) {
    this.server.commands.push(`UID FETCH ${uids.join(',')} ${Object.keys(query).sort().join(' ')}`);
    for (const m of this.server.messages.filter((x) => uids.includes(x.uid))) {
      yield {
        uid: m.uid,
        size: 2048,
        internalDate: new Date('2026-11-30T10:00:00Z'),
        envelope: { subject: m.subject, from: [{ name: 'Sender', address: m.from }], date: new Date('2026-11-30T09:59:00Z') },
        bodyStructure: m.attachment
          ? { type: 'multipart/mixed', childNodes: [{ part: '1', type: 'text/plain' }, { part: '2', type: 'application/pdf', size: 40, encoding: 'base64' }] }
          : { type: 'text/plain' },
      };
    }
  }
  close() {
    if (!this.open && !this.listenerCount('close')) return;
    this.open = false;
    this.emit('close');
  }
  /** Simulates the provider dropping the connection. */
  drop() {
    this.close();
  }
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

let dir: string;
let server: FakeServer;
let delivered: PushEventParams[];
let watchers: InboxWatcher[];
let failDelivery: boolean;

const watchConfig = (watch: Record<string, unknown> = {}): WatchConfig =>
  resolveWatchConfig(configSchema.parse({ servers: { office: { mail: { server: 'm', watch } } } }), {}, 'office');

function makeWatcher(config = watchConfig()) {
  const watcher = new InboxWatcher({
    accountId: 'office',
    mailbox: 'office@aver.sk',
    config,
    stateDir: dir,
    connectOptions: async () => ({ host: 'imap.invalid', port: 993, auth: { user: 'u', pass: 'p' } }),
    flowFactory: server.factory,
    deliver: async (e) => {
      if (failDelivery) throw new Error('host unavailable');
      delivered.push(e);
    },
    logger: silentLogger,
    random: () => 0,
  });
  watchers.push(watcher);
  return watcher;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ox-watch-'));
  server = new FakeServer();
  delivered = [];
  watchers = [];
  failDelivery = false;
});
afterEach(async () => {
  await Promise.all(watchers.map((w) => w.stop()));
  await rm(dir, { recursive: true, force: true });
});

const stateFile = () => join(dir, 'inbox-watch-office-INBOX.json');
const readState = async () => JSON.parse(await readFile(stateFile(), 'utf8'));

describe('InboxWatcher', () => {
  it('takes a quiet baseline, then announces new mail without the body', async () => {
    server.add({ from: 'old@x.sk', subject: 'old' });
    server.add({ from: 'old@x.sk', subject: 'older' });
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    expect(delivered).toEqual([]);
    expect(await readState()).toEqual({ version: 1, uidValidity: '100', lastUid: 2, pending: [] });
    if (process.platform !== 'win32') expect((await stat(stateFile())).mode & 0o777).toBe(0o600);

    server.add({ from: 'kapitan@aver.sk', subject: 'Faktúra\r\n12\u0007', attachment: true });
    await until(() => delivered.length === 1);
    const [event] = delivered;
    expect(event).toMatchObject({
      featureSet: 'ox.inbox',
      eventId: 'ox:office:INBOX:100:3',
      timestamp: '2026-11-30T10:00:00.000Z',
      tags: ['ox:new-mail', 'ox:account:office', 'ox:has-attachments', 'ox:from-domain:aver.sk', 'ox:from:kapitan@aver.sk'],
      origin: {
        account: 'office',
        mailbox: 'office@aver.sk',
        folder: 'INBOX',
        uid: 3,
        from: 'Sender <kapitan@aver.sk>',
        subject: 'Faktúra 12',
        date: '2026-11-30T09:59:00.000Z',
        size: 2048,
        hasAttachments: true,
        attachmentCount: 1,
      },
    });
    expect(event.payload.content[0].text).toContain('Subject: Faktúra 12');
    expect(event.payload.content[0].text).toContain('email_read {"server":"office","folder":"INBOX","uid":3}');
    // Only read-only commands, and never the message body.
    expect(server.commands.every((c) => /^(EXAMINE|UID SEARCH|UID FETCH)/.test(c))).toBe(true);
    expect(server.commands.filter((c) => c.startsWith('UID FETCH')).join()).not.toMatch(/source|body[^S]/i);
    expect((await readState()).lastUid).toBe(3);
    expect((await readState()).pending).toEqual([]);
  });

  it('does not replay old mail after a restart and announces what arrived while down', async () => {
    server.add({ from: 'a@x.sk', subject: '1' });
    const first = makeWatcher();
    await first.start();
    await until(() => first.status().mode === 'idle');
    await first.stop();
    server.add({ from: 'a@x.sk', subject: 'while down' });
    const second = makeWatcher();
    await second.start();
    await until(() => delivered.length === 1);
    expect(delivered.map((e) => e.origin.subject)).toEqual(['while down']);
    await until(() => second.status().mode === 'idle');
    expect(delivered).toHaveLength(1);
  });

  it('re-baselines quietly when UIDVALIDITY changes and keeps queued events', async () => {
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    failDelivery = true;
    server.add({ from: 'a@x.sk', subject: 'queued' });
    await until(() => w.status().pending === 1);
    await w.stop();
    server.uidValidity = 200n;
    server.add({ from: 'a@x.sk', subject: 'new epoch' });
    failDelivery = false;
    const again = makeWatcher();
    await again.start();
    await until(() => delivered.length === 1 && again.status().mode === 'idle');
    expect(delivered.map((e) => e.eventId)).toEqual(['ox:office:INBOX:100:1']);
    expect(await readState()).toMatchObject({ uidValidity: '200', lastUid: 2, pending: [] });
  });

  it('keeps an undelivered event across a restart and delivers it with the same id', async () => {
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    failDelivery = true;
    server.add({ from: 'a@x.sk', subject: 'retry me' });
    await until(() => w.status().pending === 1);
    expect(w.status().lastError).toMatch(/host unavailable/);
    await w.stop();
    expect((await readState()).pending.map((e: PushEventParams) => e.eventId)).toEqual(['ox:office:INBOX:100:1']);
    failDelivery = false;
    const again = makeWatcher();
    await again.start();
    await until(() => delivered.length === 1);
    expect(delivered[0].eventId).toBe('ox:office:INBOX:100:1');
    await until(() => again.status().pending === 0);
  });

  it('reconnects after a provider drop and catches up', async () => {
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    server.connections[0].drop();
    server.messages.push({ uid: 1, from: 'a@x.sk', subject: 'during drop' }); // no EXISTS: nobody connected
    await until(() => server.connections.length === 2 && w.status().mode === 'idle', 5000);
    await until(() => delivered.length === 1);
    expect(delivered[0].origin.subject).toBe('during drop');
  });

  it('retries a failed connect with backoff', async () => {
    server.failConnects = 1;
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'backoff');
    expect(w.status().lastError).toMatch(/ECONNREFUSED/);
    await until(() => w.status().mode === 'idle', 5000);
    expect(w.status().lastError).toBeNull();
  });

  it('polls when the server has no IDLE', async () => {
    server.idle = false;
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'poll');
  });

  it('announces every message, unfiltered, with sender tags for the host gate', async () => {
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    server.add({ from: 'Kapitan@Aver.SK', subject: 'hi' });
    server.add({ from: 'b@other.com', subject: 'Your invoice', attachment: true });
    server.add({ from: 'newsletter@spam.example', subject: 'newsletter' });
    server.add({ from: 'odd sender@x', subject: 'no clean address' });
    await until(() => delivered.length === 4);
    expect(delivered.map((e) => [e.origin.uid, e.tags])).toEqual([
      [1, ['ox:new-mail', 'ox:account:office', 'ox:from-domain:aver.sk', 'ox:from:kapitan@aver.sk']],
      [2, ['ox:new-mail', 'ox:account:office', 'ox:has-attachments', 'ox:from-domain:other.com', 'ox:from:b@other.com']],
      [3, ['ox:new-mail', 'ox:account:office', 'ox:from-domain:spam.example', 'ox:from:newsletter@spam.example']],
      [4, ['ox:new-mail', 'ox:account:office', 'ox:from-domain:x']],
    ]);
    expect(delivered.every((e) => !e.tags.some((t) => /^ox:(wake|quiet)$/.test(t)) && !('wake' in e.origin))).toBe(true);
    expect(delivered[1].payload.content[0].text).toContain('Subject: Your invoice');
    expect(delivered[1].origin).toMatchObject({ subject: 'Your invoice', fromAddress: 'b@other.com', hasAttachments: true, attachmentCount: 1 });
  });

  it('announces at most the newest MAX_CATCH_UP after an outage, plus one summary', async () => {
    const w = makeWatcher();
    await w.start();
    await until(() => w.status().mode === 'idle');
    await w.stop();
    for (let i = 0; i < MAX_CATCH_UP + 5; i++) server.messages.push({ uid: i + 1, from: 'a@x.sk', subject: `m${i}` });
    const again = makeWatcher();
    await again.start();
    await until(() => delivered.length === MAX_CATCH_UP + 1);
    expect(delivered[0]).toMatchObject({
      eventId: 'ox:office:INBOX:100:1-5',
      tags: ['ox:new-mail', 'ox:catch-up', 'ox:account:office'],
      origin: { count: 5, firstUid: 1, lastUid: 5 },
    });
    expect(delivered[1].origin.uid).toBe(6);
    expect(delivered.at(-1)?.origin.uid).toBe(MAX_CATCH_UP + 5);
  });

  it('refuses to start on a corrupt state file', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(stateFile(), '{"version":2}');
    const w = makeWatcher();
    await w.start();
    expect(w.running).toBe(false);
    expect(w.status().lastError).toBeTruthy();
    expect(server.connections).toHaveLength(0);
  });
});

describe('backoff', () => {
  it('doubles from 1 s to a 5 min ceiling with up to 25% jitter', () => {
    expect([1, 2, 3, 10, 50].map((n) => backoff(n, () => 0))).toEqual([1000, 2000, 4000, 300000, 300000]);
    expect(backoff(1, () => 0.999)).toBe(1249);
  });
});
