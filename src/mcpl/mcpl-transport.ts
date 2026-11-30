import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage, MessageExtraInfo } from '@modelcontextprotocol/sdk/types.js';

/** MCPL 0.5 server manifest, returned in `initialize` under `capabilities.experimental.mcpl`. */
export interface McplManifest {
  version: string;
  pushEvents?: boolean;
  featureSets: Record<string, { description: string; uses: string[]; tagOntology?: unknown }>;
}

export interface McplOptions {
  manifest: McplManifest;
  /** Called with the feature sets this server may use after every grant change. */
  onGrant: (granted: ReadonlySet<string>) => void;
  /** Called once when the host side closes. */
  onClose?: () => void;
  requestTimeoutMs?: number;
}

type Json = Record<string, unknown>;

/**
 * Adds Connectome's MCPL 0.5 to an MCP stdio transport without touching the
 * MCP server. Only when the client's `initialize` carries
 * `capabilities.experimental.mcpl` does this layer advertise the manifest,
 * answer `featureSets/update` and `mcpl/manifest`, and allow `request()`
 * (e.g. `push/event`). For a plain MCP client every message passes through
 * unchanged, so the server behaves exactly as without MCPL.
 */
export class McplTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

  private clientMcpl = false;
  private initializeId: string | number | undefined;
  private granted = new Set<string>();
  private readonly pending = new Map<string, (reply: Json | undefined) => void>();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly inner: Transport,
    private readonly options: McplOptions,
  ) {}

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  /** Whether the client negotiated MCPL in `initialize`. */
  get negotiated(): boolean {
    return this.clientMcpl;
  }

  get grantedFeatureSets(): ReadonlySet<string> {
    return this.granted;
  }

  async start(): Promise<void> {
    this.inner.onmessage = (message, extra) => this.receive(message, extra);
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onclose = () => this.handleClose();
    await this.inner.start();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const m = message as Json;
    if (
      this.clientMcpl &&
      this.initializeId !== undefined &&
      m.id === this.initializeId &&
      m.result &&
      typeof m.result === 'object'
    ) {
      this.initializeId = undefined;
      const result = m.result as Json;
      const capabilities = { ...((result.capabilities as Json | undefined) ?? {}) };
      capabilities.experimental = {
        ...((capabilities.experimental as Json | undefined) ?? {}),
        mcpl: this.options.manifest,
      };
      return this.inner.send({ ...m, result: { ...result, capabilities } } as unknown as JSONRPCMessage, options);
    }
    return this.inner.send(message, options);
  }

  async close(): Promise<void> {
    await this.inner.close();
  }

  /** Send a request to the host (MCPL only). Resolves with its result; rejects on error, timeout or close. */
  async request(method: string, params: unknown): Promise<Json> {
    if (!this.clientMcpl || this.closed) throw new Error('MCPL is not active');
    const id = `ox-mcpl:${++this.sequence}`;
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      const finish = (reply: Json | undefined) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (!reply) return reject(new Error(`${method}: no reply from the host`));
        if (reply.error) {
          const error = reply.error as { code?: number; message?: string };
          return reject(new Error(`${method}: host error ${error.code ?? ''} ${error.message ?? ''}`.trim()));
        }
        resolve((reply.result as Json | undefined) ?? {});
      };
      this.pending.set(id, finish);
      this.inner
        .send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage)
        .catch(() => finish(undefined));
    });
  }

  private receive(message: JSONRPCMessage, extra?: MessageExtraInfo): void {
    const m = message as Json;
    const method = typeof m.method === 'string' ? m.method : undefined;

    if (!method) {
      // A reply to one of our requests never reaches the MCP server.
      const id = m.id;
      if (typeof id === 'string' && this.pending.has(id)) {
        this.pending.get(id)!(m);
        return;
      }
      this.onmessage?.(message, extra);
      return;
    }

    if (method === 'initialize' && m.id !== undefined) {
      const params = (m.params as Json | undefined) ?? {};
      const capabilities = (params.capabilities as Json | undefined) ?? {};
      const experimental = (capabilities.experimental as Json | undefined) ?? {};
      this.clientMcpl = Boolean(experimental.mcpl);
      this.initializeId = m.id as string | number;
      this.setGrant(new Set());
      this.onmessage?.(message, extra);
      return;
    }

    if (this.clientMcpl && method === 'featureSets/update') {
      const result = this.update((m.params as Json | undefined) ?? {}, m.id !== undefined);
      if (m.id !== undefined) this.reply(m.id as string | number, result);
      return;
    }

    if (this.clientMcpl && method === 'mcpl/manifest' && m.id !== undefined) {
      this.reply(m.id as string | number, this.options.manifest);
      return;
    }

    this.onmessage?.(message, extra);
  }

  /**
   * A request sets the grant; a notification can only narrow it. A feature
   * set is granted when it is selected (`enabled` absent or matching), not
   * `disabled`, and every capability in its `uses` is effective.
   */
  private update(params: Json, isRequest: boolean): Json {
    const effective = Array.isArray(params.effectiveCapabilities) ? (params.effectiveCapabilities as unknown[]) : undefined;
    const unavailable: Json[] = [];
    const next = new Set<string>();
    for (const [name, decl] of Object.entries(this.options.manifest.featureSets)) {
      const selected = params.enabled === undefined || matches(params.enabled, name);
      const disabled = matches(params.disabled, name);
      const missing = decl.uses.filter((cap) => !matches(effective, cap));
      const permitted = selected && !disabled && missing.length === 0;
      const allowed = isRequest
        ? permitted
        : this.granted.has(name) && (effective === undefined ? selected && !disabled : permitted);
      if (allowed) next.add(name);
      else if (selected && !disabled) unavailable.push({ featureSet: name, missingCapabilities: missing, effect: 'disabled' });
    }
    this.setGrant(next);
    return { accepted: true, notes: [], unavailableFeatures: unavailable };
  }

  private setGrant(next: Set<string>): void {
    const same = next.size === this.granted.size && [...next].every((n) => this.granted.has(n));
    this.granted = next;
    if (!same) this.options.onGrant(next);
  }

  private reply(id: string | number, result: unknown): void {
    this.inner.send({ jsonrpc: '2.0', id, result } as JSONRPCMessage).catch((error: unknown) => {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const finish of [...this.pending.values()]) finish(undefined);
    this.setGrant(new Set());
    this.options.onClose?.();
    this.onclose?.();
  }
}

/** Dotted-path glob match: `*` matches one whole segment. */
function matches(patterns: unknown, value: string): boolean {
  if (!Array.isArray(patterns)) return false;
  const segments = value.split('.');
  return patterns.some((pattern) => {
    if (typeof pattern !== 'string') return false;
    const parts = pattern.split('.');
    return parts.length === segments.length && parts.every((part, i) => part === '*' || part === segments[i]);
  });
}
