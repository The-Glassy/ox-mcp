import { ContainerModule } from 'inversify';
import { TYPES } from '../core/types.js';
import { DailySendLimit } from '../mail/daily-send-limit.js';
import type { Env } from '../config/env.js';
import type { PathProvider } from '../platform/path-provider.js';
import { ToolRegistry } from './registry.js';
import { AttachmentStore } from '../mail/attachments.js';
import { InboxWatchManager } from '../mail/inbox-watch-manager.js';
import type { ConfigResolver } from '../config/config-resolver.js';
import type { RawConfig } from '../config/config.schema.js';
import type { AuthProviderFactory } from '../auth/auth-provider.js';
import type { Logger } from '../core/logger.js';
import { join } from 'node:path';

export const toolsModule = new ContainerModule((bind) => {
  bind<DailySendLimit>(TYPES.DailySendLimit)
    .toDynamicValue(({ container }) => new DailySendLimit(
      container.get<Env>(TYPES.Env),
      container.get<PathProvider>(TYPES.PathProvider).configDir(),
    ))
    .inSingletonScope();
  bind<AttachmentStore>(TYPES.AttachmentStore)
    .toDynamicValue(({ container }) => new AttachmentStore(
      container.get<Env>(TYPES.Env),
      container.get<PathProvider>(TYPES.PathProvider).configDir(),
    ))
    .inSingletonScope();
  bind<InboxWatchManager>(TYPES.InboxWatchManager)
    .toDynamicValue(({ container }) => {
      const env = container.get<Env>(TYPES.Env);
      return new InboxWatchManager(
        container.get<ConfigResolver>(TYPES.ConfigResolver),
        container.get<RawConfig>(TYPES.RawConfig),
        env,
        // Same directory as the daily send limit.
        env.OX_MCP_STATE_DIR ?? join(container.get<PathProvider>(TYPES.PathProvider).configDir(), 'state'),
        container.get<AuthProviderFactory>(TYPES.AuthProviderFactory),
        container.get<Logger>(TYPES.Logger),
      );
    })
    .inSingletonScope();
  bind<InboxWatchManager>(TYPES.WatchStatus).toService(TYPES.InboxWatchManager);
  bind<ToolRegistry>(TYPES.ToolRegistry).to(ToolRegistry).inSingletonScope();
});
