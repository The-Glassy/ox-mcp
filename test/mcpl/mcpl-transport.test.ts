import { describe, expect, it, vi } from 'vitest';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { McplTransport } from '../../src/mcpl/mcpl-transport.js';
import { MANIFEST } from '../../src/mail/inbox-watch-manager.js';

type Msg = Record<string, unknown>;

/** Inner transport double: `fromHost` injects a message, `sent` records what went to the host. */
function setup() {
  const sent: Msg[] = [];
  const inner: Transport = {
    start: async () => undefined,
    send: async (m) => {
      sent.push(m as Msg);
    },
    close: async () => inner.onclose?.(),
  };
  const grants: string[][] = [];
  const onClose = vi.fn();
  const transport = new McplTransport(inner, {
    manifest: MANIFEST,
    onGrant: (g) => grants.push([...g]),
    onClose,
    requestTimeoutMs: 50,
  });
  const toServer: Msg[] = [];
  transport.onmessage = (m) => toServer.push(m as Msg);
  const fromHost = (m: Msg) => inner.onmessage?.({ jsonrpc: '2.0', ...m } as JSONRPCMessage);
  return { transport, inner, sent, toServer, grants, onClose, fromHost };
}

const initialize = (mcpl: boolean) => ({
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: mcpl ? { experimental: { mcpl: { version: '0.5' } } } : {}, clientInfo: { name: 'h', version: '1' } },
});
const initResult = { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ox-mcp', version: '1' } } };

describe('McplTransport with a plain MCP client', () => {
  it('passes every message through unchanged', async () => {
    const t = setup();
    await t.transport.start();
    t.fromHost(initialize(false));
    await t.transport.send(initResult as JSONRPCMessage);
    expect(t.sent[0]).toEqual(initResult);
    t.fromHost({ id: 2, method: 'featureSets/update', params: { effectiveCapabilities: ['pushEvents'] } });
    t.fromHost({ id: 3, method: 'mcpl/manifest' });
    // Left to the MCP server, which answers "method not found" as before.
    expect(t.toServer.map((m) => m.method)).toEqual(['initialize', 'featureSets/update', 'mcpl/manifest']);
    expect(t.grants).toEqual([]);
    expect(t.transport.negotiated).toBe(false);
    await expect(t.transport.request('push/event', {})).rejects.toThrow(/not active/);
  });
});

describe('McplTransport with an MCPL host', () => {
  async function negotiated() {
    const t = setup();
    await t.transport.start();
    t.fromHost(initialize(true));
    await t.transport.send(initResult as JSONRPCMessage);
    return t;
  }

  it('advertises the manifest in the initialize result only', async () => {
    const t = await negotiated();
    expect(t.sent[0]).toMatchObject({ id: 1, result: { capabilities: { tools: {}, experimental: { mcpl: MANIFEST } } } });
    await t.transport.send({ jsonrpc: '2.0', id: 1, result: {} } as JSONRPCMessage);
    expect(t.sent[1]).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('answers mcpl/manifest and featureSets/update itself', async () => {
    const t = await negotiated();
    t.fromHost({ id: 'm', method: 'mcpl/manifest' });
    t.fromHost({ id: 'g', method: 'featureSets/update', params: { effectiveCapabilities: ['pushEvents'], enabled: ['ox.inbox'] } });
    await Promise.resolve();
    expect(t.toServer.map((m) => m.method)).toEqual(['initialize']);
    expect(t.sent.slice(1)).toEqual([
      { jsonrpc: '2.0', id: 'm', result: MANIFEST },
      { jsonrpc: '2.0', id: 'g', result: { accepted: true, notes: [], unavailableFeatures: [] } },
    ]);
    expect(t.grants).toEqual([['ox.inbox']]);
  });

  it('reports a missing capability and grants nothing', async () => {
    const t = await negotiated();
    t.fromHost({ id: 'g', method: 'featureSets/update', params: { effectiveCapabilities: ['channels.incoming'] } });
    await Promise.resolve();
    expect(t.sent[1]).toMatchObject({
      result: { accepted: true, unavailableFeatures: [{ featureSet: 'ox.inbox', missingCapabilities: ['pushEvents'] }] },
    });
    expect(t.grants).toEqual([]);
  });

  it('lets a notification narrow but never widen the grant', async () => {
    const t = await negotiated();
    t.fromHost({ method: 'featureSets/update', params: { effectiveCapabilities: ['pushEvents'] } });
    expect(t.grants).toEqual([]);
    t.fromHost({ id: 'g', method: 'featureSets/update', params: { effectiveCapabilities: ['*'] } });
    expect(t.grants).toEqual([['ox.inbox']]);
    t.fromHost({ method: 'featureSets/update', params: { disabled: ['ox.*'] } });
    expect(t.grants).toEqual([['ox.inbox'], []]);
  });

  it('routes replies to its own requests and keeps them from the MCP server', async () => {
    const t = await negotiated();
    const pending = t.transport.request('push/event', { eventId: 'e1' });
    const out = t.sent[1];
    expect(out).toMatchObject({ method: 'push/event', params: { eventId: 'e1' } });
    expect(String(out.id)).toMatch(/^ox-mcpl:/);
    t.fromHost({ id: out.id, result: { accepted: true } });
    await expect(pending).resolves.toEqual({ accepted: true });
    t.fromHost({ id: 99, result: {} });
    expect(t.toServer.at(-1)).toMatchObject({ id: 99 });
  });

  it('rejects on a host error, a timeout and close', async () => {
    const t = await negotiated();
    const failing = t.transport.request('push/event', {});
    t.fromHost({ id: t.sent[1].id, error: { code: -32003, message: 'feature set disabled' } });
    await expect(failing).rejects.toThrow(/-32003 feature set disabled/);
    await expect(t.transport.request('push/event', {})).rejects.toThrow(/no reply/);
    t.fromHost({ id: 'g', method: 'featureSets/update', params: { effectiveCapabilities: ['pushEvents'] } });
    const open = t.transport.request('push/event', {});
    await t.inner.close();
    await expect(open).rejects.toThrow(/no reply/);
    expect(t.grants.at(-1)).toEqual([]);
    expect(t.onClose).toHaveBeenCalledOnce();
  });
});
