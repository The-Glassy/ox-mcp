import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import type { ConfigResolver } from '../config/config-resolver.js';
import type { RawConfig } from '../config/config.schema.js';
import type { Env } from '../config/env.js';
import type { Logger } from '../core/logger.js';
import type { AuthProviderFactory } from '../auth/auth-provider.js';
import type { WatchStatusProvider } from '../tools/tool.js';
import { imapFlowOptions } from './imap-client.js';
import { FEATURE_SET, InboxWatcher, type Deliver } from './inbox-watcher.js';
import { resolveWatchConfig, type WatchConfig } from './watch-config.js';

/** Tag ontology offered to the host with the `ox.inbox` feature set (advisory only). */
export const TAG_ONTOLOGY = {
  open: true,
  tags: {
    'ox:new-mail': { desc: 'A new message arrived in a watched mail folder' },
    'ox:wake': { desc: "The mailbox's wake setting says this message should wake the agent" },
    'ox:quiet': { desc: "The mailbox's wake setting says this message should not wake the agent" },
    'ox:catch-up': { desc: 'Summary of older new messages after the watcher was offline' },
    'ox:has-attachments': { desc: 'The message has attachments (see email_list_attachments)' },
    'ox:account:*': { desc: 'ox-mcp server id of the mailbox, e.g. ox:account:office' },
    'ox:from-domain:*': { desc: "Sender's domain, e.g. ox:from-domain:example.com" },
  },
  suggestedTreatment: [
    { tagsAll: ['ox:new-mail', 'ox:wake'], behavior: 'immediate', rationale: 'The mailbox is set to wake for this message.' },
    { tagsAll: ['ox:new-mail', 'ox:quiet'], behavior: 'mute', rationale: 'Seen as context next time; no wake.' },
  ],
};

export const MANIFEST = {
  version: '0.5',
  pushEvents: true,
  featureSets: {
    [FEATURE_SET]: {
      description: 'New-mail events (sender, subject, date, size, attachments; never the body)',
      uses: ['pushEvents'],
      tagOntology: TAG_ONTOLOGY,
    },
  },
};

interface Entry {
  accountId: string;
  config: WatchConfig;
  watcher?: InboxWatcher;
  skipped?: string;
}

/**
 * One InboxWatcher per account whose mail section can be watched. Watchers
 * run only while the host grants `ox.inbox`; with plain MCP nothing starts.
 */
export class InboxWatchManager implements WatchStatusProvider {
  private readonly entries: Entry[];
  private deliver: Deliver | undefined;
  private active = false;

  constructor(
    resolver: ConfigResolver,
    rawConfig: RawConfig,
    env: Env,
    stateDir: string,
    authFactory: AuthProviderFactory,
    private readonly logger: Logger,
    flowFactory: (options: ImapFlowOptions) => ImapFlow = (options) => new ImapFlow(options),
  ) {
    // Validate every account's watch settings at startup, like the rest of the config.
    this.entries = resolver.getServers().flatMap((account) => {
      if (!account.mail) return [];
      const config = resolveWatchConfig(rawConfig, env, account.id);
      const entry: Entry = { accountId: account.id, config };
      if (!config.enabled) entry.skipped = 'watch disabled';
      else if (account.mail.transport !== 'imap') entry.skipped = 'needs the imap transport';
      else if (!resolver.isToolEnabled('email_read', account.id)) entry.skipped = 'email_read is disabled';
      else {
        const section = account.mail;
        const auth = authFactory.create(section.auth, `${account.id}:mail`);
        entry.watcher = new InboxWatcher({
          accountId: account.id,
          mailbox: section.auth.user,
          config,
          stateDir,
          connectOptions: async () => imapFlowOptions(section, await auth.getImapAuth(), resolver.timeoutMs),
          flowFactory,
          deliver: (event) => {
            if (!this.deliver) return Promise.reject(new Error('MCPL is not active'));
            return this.deliver(event);
          },
          logger,
        });
      }
      return [entry];
    });
  }

  /** Install the host delivery function (from the MCPL transport). */
  setDeliver(deliver: Deliver): void {
    this.deliver = deliver;
  }

  /** Start or stop all watchers to follow the host's grant. */
  async setActive(active: boolean): Promise<void> {
    if (active === this.active) return;
    this.active = active;
    this.logger.info(active ? 'MCPL ox.inbox granted: watching for new mail' : 'MCPL ox.inbox not granted: watchers stopped');
    await Promise.all(this.entries.map((e) => (active ? e.watcher?.start() : e.watcher?.stop())));
  }

  async stopAll(): Promise<void> {
    this.active = false;
    await Promise.all(this.entries.map((e) => e.watcher?.stop()));
  }

  status() {
    return {
      mcpl: this.active ? 'ox.inbox granted' : 'not active (plain MCP client or ox.inbox not granted)',
      accounts: this.entries.map((e) =>
        e.watcher
          ? e.watcher.status()
          : { account: e.accountId, mode: 'not watched', reason: e.skipped ?? null },
      ),
    };
  }
}
