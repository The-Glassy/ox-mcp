import { describe, expect, it } from 'vitest';
import { configSchema } from '../../src/config/config.schema.js';
import { resolveWatchConfig } from '../../src/mail/watch-config.js';

const config = (watch?: unknown) =>
  configSchema.parse({ servers: { office: { mail: { server: 'm', transport: 'imap', ...(watch ? { watch } : {}) } } } });

describe('resolveWatchConfig', () => {
  it('defaults to watching INBOX and polling every 5 minutes', () => {
    expect(resolveWatchConfig(config(), {}, 'office')).toEqual({ enabled: true, folder: 'INBOX', pollSeconds: 300 });
  });

  it('reads config.json, then the shared env, then the per-account env', () => {
    const raw = config({ folder: 'Invoices', pollSeconds: 60 });
    expect(resolveWatchConfig(raw, {}, 'office')).toEqual({ enabled: true, folder: 'Invoices', pollSeconds: 60 });
    expect(resolveWatchConfig(raw, { OX_MCP_MAIL_WATCH_POLL_SECONDS: '120' }, 'office').pollSeconds).toBe(120);
    expect(
      resolveWatchConfig(raw, { OX_MCP_MAIL_WATCH_POLL_SECONDS: '120', OX_MCP_OFFICE_MAIL_WATCH_POLL_SECONDS: '90' }, 'office')
        .pollSeconds,
    ).toBe(90);
    expect(resolveWatchConfig(raw, { OX_MCP_OFFICE_MAIL_WATCH_ENABLED: 'false' }, 'office').enabled).toBe(false);
    expect(resolveWatchConfig(raw, { OX_MCP_MAIL_WATCH_FOLDER: 'INBOX' }, 'office').folder).toBe('INBOX');
  });

  it('does not imply an account from watch env vars', () => {
    const parsed = configSchema.parse({ servers: { office: { mail: { server: 'm' } } } });
    expect(Object.keys(parsed.servers)).toEqual(['office']);
  });

  it.each([
    [{ OX_MCP_MAIL_WATCH_ENABLED: 'maybe' }, /ENABLED must be true or false/],
    [{ OX_MCP_MAIL_WATCH_POLL_SECONDS: '5' }, /POLL_SECONDS/],
  ])('rejects %j', (env, error) => {
    expect(() => resolveWatchConfig(config(), env, 'office')).toThrow(error);
  });

  it('has no server-side wake filter: wake settings are unknown keys', () => {
    expect(() => config({ wake: 'rules' })).toThrow();
    expect(() => config({ wakeSubjectRegex: 'invoice' })).toThrow();
  });
});
