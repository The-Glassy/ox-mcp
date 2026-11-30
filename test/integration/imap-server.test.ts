/**
 * End-to-end against a real IMAP server with IDLE (we use Dovecot 2.4). Skipped
 * unless OX_MCP_IT_IMAP=host:port, OX_MCP_IT_USER and OX_MCP_IT_PASS name a
 * disposable mailbox reachable without TLS. The test appends and reads mail
 * there; it never sends mail.
 *
 * A TCP proxy between ox-mcp and the server lets the test drop connections the
 * way a provider does. The "host" is a minimal MCPL client on an in-memory
 * transport that grants ox.inbox and acknowledges push/event.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { buildContainer } from '../../src/container.js';
import { TYPES } from '../../src/core/types.js';
import type { OxMcpServer } from '../../src/server/mcp-server.js';
import type { InboxWatchManager } from '../../src/mail/inbox-watch-manager.js';

const target = process.env.OX_MCP_IT_IMAP;
const user = process.env.OX_MCP_IT_USER ?? '';
const pass = process.env.OX_MCP_IT_PASS ?? '';
const [imapHost, imapPort] = (target ?? ':').split(':');

type Msg = Record<string, unknown>;

const READ_TOOLS = ['LIST_FOLDERS', 'LIST', 'READ', 'SEARCH', 'LIST_ATTACHMENTS', 'GET_ATTACHMENT', 'WATCH_STATUS'];

/** Forwards to the IMAP server; `dropAll` cuts every live connection. */
async function startProxy(): Promise<{ port: number; dropAll: () => void; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = connect(Number(imapPort), imapHost);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => undefined);
    }
    client.pipe(upstream).pipe(client);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    dropAll: () => sockets.forEach((s) => s.destroy()),
    close: () => new Promise<void>((r) => {
      sockets.forEach((s) => s.destroy());
      server.close(() => r());
    }),
  };
}

function mime(subject: string, attachments: { name: string; type: string; body: Buffer }[]): string {
  const boundary = `b-${Math.random().toString(16).slice(2)}`;
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSECRET-BODY-TEXT\r\n`,
    ...attachments.map(
      (a) =>
        `--${boundary}\r\nContent-Type: ${a.type}; name="${a.name}"\r\nContent-Transfer-Encoding: base64\r\n` +
        `Content-Disposition: attachment; filename="${a.name}"\r\n\r\n${a.body.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`,
    ),
  ];
  return (
    `From: Kapitan <kapitan@aver.sk>\r\nTo: ${user}\r\nSubject: ${subject}\r\nDate: Mon, 30 Nov 2026 10:00:00 +0000\r\n` +
    `Message-ID: <${Math.random().toString(16).slice(2)}@it>\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join('')}--${boundary}--\r\n`
  );
}

async function direct<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const c = new ImapFlow({ host: imapHost, port: Number(imapPort), secure: false, auth: { user, pass }, logger: false });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => undefined);
  }
}

const append = (raw: string) =>
  direct(async (c) => {
    const res = await c.append('INBOX', raw);
    return res && typeof res === 'object' ? (res as { uid?: number }).uid : undefined;
  });
const flagsOf = (uid: number) =>
  direct(async (c) => {
    const lock = await c.getMailboxLock('INBOX', { readOnly: true });
    try {
      const msg = await c.fetchOne(String(uid), { flags: true }, { uid: true });
      return [...((msg && msg.flags) || [])];
    } finally {
      lock.release();
    }
  });

/** One ox-mcp instance plus a minimal MCPL host. */
async function startOx(home: string, proxyPort: number, extraEnv: Record<string, string>, mcpl = true) {
  await mkdir(join(home, '.ox-mcp'), { recursive: true });
  const configPath = join(home, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      defaultServer: 'office',
      servers: {
        office: {
          mail: {
            server: '127.0.0.1',
            transport: 'imap',
            imap: { host: '127.0.0.1', port: proxyPort, secure: false },
            smtp: { host: '127.0.0.1', port: 1, secure: false },
            auth: { type: 'basic', user, appPassword: pass },
          },
        },
      },
    }),
  );
  const env = {
    HOME: home,
    OX_MCP_LOG_LEVEL: 'silent',
    OX_MCP_STATE_DIR: join(home, 'state'),
    OX_MCP_ATTACHMENT_DIR: join(home, 'attachments'),
    OX_MCP_ATTACHMENT_MAX_BYTES: '200000',
    OX_MCP_MAIL_WATCH_POLL_SECONDS: '30',
    ...extraEnv,
  };
  const container = await buildContainer(env, { configPath });
  const ox = container.get<OxMcpServer>(TYPES.McpServer);
  const watch = container.get<InboxWatchManager>(TYPES.InboxWatchManager);
  const [hostSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = ox.create();
  await mcp.connect(ox.mcplTransport(serverSide));

  const events: Msg[] = [];
  const replies = new Map<unknown, (m: Msg) => void>();
  let id = 0;
  hostSide.onmessage = (raw) => {
    const m = raw as Msg;
    if (m.method === 'push/event') {
      events.push(m.params as Msg);
      void hostSide.send({ jsonrpc: '2.0', id: m.id, result: { accepted: true } } as JSONRPCMessage);
    } else if (m.id !== undefined && !m.method) {
      replies.get(m.id)?.(m);
    }
  };
  await hostSide.start();
  const request = (method: string, params: unknown) =>
    new Promise<Msg>((resolve) => {
      const rid = ++id;
      replies.set(rid, resolve);
      void hostSide.send({ jsonrpc: '2.0', id: rid, method, params } as JSONRPCMessage);
    });
  const init = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: mcpl ? { experimental: { mcpl: { version: '0.5' } } } : {},
    clientInfo: { name: 'it-host', version: '1' },
  });
  await hostSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCMessage);
  if (mcpl) await request('featureSets/update', { effectiveCapabilities: ['pushEvents'] });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await request('tools/call', { name, arguments: args })).result as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { isError: Boolean(res.isError), text: res.content[0].text };
  };
  const tools = async () =>
    ((await request('tools/list', {})).result as { tools: { name: string }[] }).tools.map((t) => t.name);
  return {
    init,
    events,
    call,
    tools,
    watch,
    stop: async () => {
      await hostSide.close();
      await watch.stopAll();
    },
  };
}

const until = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
};

const mode = async (ox: Awaited<ReturnType<typeof startOx>>) =>
  (ox.watch.status() as { accounts: { mode: string }[] }).accounts[0].mode;

describe.skipIf(!target)(`IMAP integration (${target ?? 'skipped: set OX_MCP_IT_IMAP'})`, { timeout: 30000 }, () => {
  let home: string;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let ox: Awaited<ReturnType<typeof startOx>>;
  const readOnlyEnv = {
    OX_MCP_ENABLE_MAIL: 'false',
    OX_MCP_ENABLE_CALDAV: 'false',
    OX_MCP_ENABLE_CARDDAV: 'false',
    ...Object.fromEntries(READ_TOOLS.map((t) => [`OX_MCP_ENABLE_EMAIL_${t}`, 'true'])),
  };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'ox-it-'));
    proxy = await startProxy();
    await append(mime('before start', [])); // must stay quiet
    ox = await startOx(home, proxy.port, readOnlyEnv);
  }, 30000);

  afterAll(async () => {
    await ox?.stop();
    await proxy?.close();
    await rm(home, { recursive: true, force: true });
  });

  it('negotiates MCPL and watches INBOX with IDLE', async () => {
    expect((ox.init.result as Msg).capabilities).toMatchObject({ experimental: { mcpl: { featureSets: { 'ox.inbox': {} } } } });
    await until(async () => (await mode(ox)) === 'idle');
    expect(ox.events).toEqual([]);
  });

  it('is read-only: no send tools, and email_send is refused', async () => {
    const tools = await ox.tools();
    expect(tools).toEqual(expect.arrayContaining(['email_list_attachments', 'email_get_attachment', 'email_watch_status']));
    expect(tools.filter((t) => /send|reply|draft|delete|move|flag|mark|archive|folder$|filter/.test(t))).toEqual([]);
    const res = await ox.call('email_send', { to: 'nobody@example.invalid', subject: 'x', text: 'x' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found|disabled/);
  });

  let invoiceUid = 0;
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3000, 7)]);

  it('pushes ox:new-mail for a new message, without the body, and leaves it unread', async () => {
    invoiceUid = (await append(
      mime('Faktúra 2026/11', [
        { name: 'faktura.pdf', type: 'application/pdf', body: pdf },
        { name: '../../../../evil.txt', type: 'text/plain', body: Buffer.from('owned') },
        { name: 'big.bin', type: 'application/octet-stream', body: Buffer.alloc(300000, 1) },
      ]),
    )) as number;
    await until(() => ox.events.length === 1);
    const [event] = ox.events as { tags: string[]; origin: Msg; payload: { content: { text: string }[] } }[];
    expect(event.tags).toEqual(
      expect.arrayContaining(['ox:new-mail', 'ox:account:office', 'ox:has-attachments', 'ox:from-domain:aver.sk', 'ox:from:kapitan@aver.sk']),
    );
    expect(event.origin).toMatchObject({
      account: 'office',
      uid: invoiceUid,
      from: 'Kapitan <kapitan@aver.sk>',
      subject: 'Faktúra 2026/11',
      hasAttachments: true,
      attachmentCount: 3,
    });
    expect(JSON.stringify(event)).not.toContain('SECRET-BODY-TEXT');
    expect(await flagsOf(invoiceUid)).not.toContain('\\Seen');
  });

  it('lists and saves attachments safely, under the cap, without marking read', async () => {
    const listed = JSON.parse((await ox.call('email_list_attachments', { uid: invoiceUid })).text);
    expect(listed.attachments.map((a: Msg) => [a.partId, a.filename, a.mimeType])).toEqual([
      ['2', 'faktura.pdf', 'application/pdf'],
      ['3', '../../../../evil.txt', 'text/plain'],
      ['4', 'big.bin', 'application/octet-stream'],
    ]);

    const saved = JSON.parse((await ox.call('email_get_attachment', { uid: invoiceUid, partId: '2' })).text);
    expect(saved.path).toBe(join(home, 'attachments', 'office', 'INBOX', String(invoiceUid), 'faktura.pdf'));
    expect(saved.size).toBe(pdf.length);
    expect(saved.sha256).toBe(createHash('sha256').update(pdf).digest('hex'));
    expect(saved.text).toBeUndefined();
    expect(await readFile(saved.path)).toEqual(pdf);

    const evil = JSON.parse((await ox.call('email_get_attachment', { uid: invoiceUid, partId: '3', includeText: true })).text);
    expect(evil.path).toBe(join(home, 'attachments', 'office', 'INBOX', String(invoiceUid), 'evil.txt'));
    expect(evil.text).toBe('owned');

    const big = await ox.call('email_get_attachment', { uid: invoiceUid, partId: '4' });
    expect(big.isError).toBe(true);
    expect(big.text).toMatch(/200000-byte limit/);
    expect((await readdir(join(home, 'attachments', 'office', 'INBOX', String(invoiceUid)))).sort()).toEqual([
      'evil.txt',
      'faktura.pdf',
    ]);
    expect((await ox.call('email_get_attachment', { uid: invoiceUid, partId: '9' })).text).toMatch(/no attachment part "9"/);
    expect(await flagsOf(invoiceUid)).not.toContain('\\Seen');
  });

  it('reconnects after the provider drops the connection and catches up', async () => {
    proxy.dropAll();
    await until(async () => (await mode(ox)) !== 'idle');
    await append(mime('after drop', []));
    await until(async () => (await mode(ox)) === 'idle', 20000);
    await until(() => ox.events.length === 2);
    expect((ox.events[1].origin as Msg).subject).toBe('after drop');
  }, 30000);

  it('survives a restart without replaying old mail', async () => {
    await ox.stop();
    await append(mime('while stopped', []));
    ox = await startOx(home, proxy.port, readOnlyEnv);
    await until(() => ox.events.length === 1);
    await until(async () => (await mode(ox)) === 'idle');
    expect(ox.events.map((e) => (e.origin as Msg).subject)).toEqual(['while stopped']);
  }, 30000);

  it('does nothing extra for a plain MCP client', async () => {
    const plainHome = await mkdtemp(join(tmpdir(), 'ox-it-plain-'));
    const plain = await startOx(plainHome, proxy.port, readOnlyEnv, false);
    try {
      expect((plain.init.result as Msg).capabilities).not.toHaveProperty('experimental');
      expect(await mode(plain)).toBe('stopped');
      expect(JSON.parse((await plain.call('email_list_folders')).text).map((f: Msg) => f.path)).toContain('INBOX');
      await append(mime('plain client', []));
      await new Promise((r) => setTimeout(r, 1000));
      expect(plain.events).toEqual([]);
      await expect(readdir(join(plainHome, 'state'))).rejects.toThrow(/ENOENT/);
    } finally {
      await plain.stop();
      await rm(plainHome, { recursive: true, force: true });
    }
  });
});
