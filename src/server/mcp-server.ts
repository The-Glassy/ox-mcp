import { inject, injectable } from 'inversify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { TYPES } from '../core/types.js';
import { SERVER_NAME, VERSION } from '../core/version.js';
import type { Logger } from '../core/logger.js';
import type { ToolRegistry } from '../tools/registry.js';
import { McplTransport } from '../mcpl/mcpl-transport.js';
import { MANIFEST, type InboxWatchManager } from '../mail/inbox-watch-manager.js';
import { FEATURE_SET } from '../mail/inbox-watcher.js';

type RegisterTool = (
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  cb: (args: Record<string, unknown>) => Promise<CallToolResult>,
) => void;

@injectable()
export class OxMcpServer {
  constructor(
    @inject(TYPES.ToolRegistry) private readonly registry: ToolRegistry,
    @inject(TYPES.Logger) private readonly logger: Logger,
    @inject(TYPES.InboxWatchManager) private readonly watch: InboxWatchManager,
  ) {}

  create(): McpServer {
    const server = new McpServer(
      { name: SERVER_NAME, version: VERSION },
      { capabilities: { tools: {} } },
    );
    const register = server.registerTool.bind(server) as unknown as RegisterTool;

    const visible = this.registry.visibleTools();
    for (const tool of visible) {
      register(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          annotations: {
            readOnlyHint: tool.readOnly,
            ...(tool.readOnly ? {} : { destructiveHint: tool.destructive ?? false }),
          },
        },
        async (args) => {
          const result = await this.registry.dispatch(tool.name, args ?? {});
          return { content: result.content, isError: result.isError };
        },
      );
    }
    this.logger.info(`Registered ${visible.length} tools: ${visible.map((t) => t.name).join(', ')}`);
    return server;
  }

  async start(): Promise<void> {
    const server = this.create();
    const transport = this.mcplTransport(new StdioServerTransport());
    // The stdio transport does not report EOF; stop the watchers so the process can exit.
    process.stdin.once('end', () => void this.shutdown(server));
    await server.connect(transport);
    this.logger.info('ox-mcp is ready (stdio).');
  }

  /**
   * MCPL layer over a transport: plain MCP passes through unchanged; with an
   * MCPL host, new-mail events go out as `push/event` while `ox.inbox` is granted.
   */
  mcplTransport(inner: Transport): McplTransport {
    const transport: McplTransport = new McplTransport(inner, {
      manifest: MANIFEST,
      onGrant: (granted) => void this.watch.setActive(granted.has(FEATURE_SET)),
      onClose: () => void this.watch.stopAll(),
    });
    this.watch.setDeliver(async (event) => {
      const result = await transport.request('push/event', event);
      if (result.accepted === true || result.reason === 'duplicate') return;
      throw new Error(`host refused the event: ${String(result.reason ?? 'no reason')}`);
    });
    return transport;
  }

  private async shutdown(server: McpServer): Promise<void> {
    await this.watch.stopAll();
    await server.close().catch(() => undefined);
  }
}
