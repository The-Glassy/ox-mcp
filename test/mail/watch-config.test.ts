import { describe, expect, it } from 'vitest';
import { configSchema } from '../../src/config/config.schema.js';
import { resolveWatchConfig, shouldWake } from '../../src/mail/watch-config.js';

const config = (watch?: unknown) =>
  configSchema.parse({ servers: { office: { mail: { server: 'm', transport: 'imap', ...(watch ? { watch } : {}) } } } });

describe('resolveWatchConfig', () => {
  it('defaults to watching INBOX, waking for all, polling every 5 minutes', () => {
    expect(resolveWatchConfig(config(), {}, 'office')).toEqual({
      enabled: true,
      folder: 'INBOX',
      wake: 'all',
      wakeFromDomains: [],
      pollSeconds: 300,
    });
  });

  it('reads config.json, then the shared env, then the per-account env', () => {
    const raw = config({ wake: 'rules', wakeFromDomains: ['a.sk'], pollSeconds: 60 });
    expect(resolveWatchConfig(raw, {}, 'office')).toMatchObject({ wake: 'rules', wakeFromDomains: ['a.sk'], pollSeconds: 60 });
    expect(resolveWatchConfig(raw, { OX_MCP_MAIL_WATCH_WAKE: 'none' }, 'office').wake).toBe('none');
    expect(
      resolveWatchConfig(raw, { OX_MCP_MAIL_WATCH_WAKE: 'none', OX_MCP_OFFICE_MAIL_WATCH_WAKE: 'ALL' }, 'office').wake,
    ).toBe('all');
    const env = { OX_MCP_OFFICE_MAIL_WATCH_WAKE_FROM_DOMAINS: ' @Aver.sk, example.com ', OX_MCP_OFFICE_MAIL_WATCH_WAKE_SUBJECT_REGEX: 'fakt[uú]ra' };
    const resolved = resolveWatchConfig(raw, env, 'office');
    expect(resolved.wakeFromDomains).toEqual(['aver.sk', 'example.com']);
    expect(resolved.wakeSubject?.test('FAKTÚRA 12')).toBe(true);
    expect(resolveWatchConfig(raw, { OX_MCP_OFFICE_MAIL_WATCH_ENABLED: 'false' }, 'office').enabled).toBe(false);
  });

  it('does not imply an account from watch env vars', () => {
    const parsed = configSchema.parse({ servers: { office: { mail: { server: 'm' } } } });
    expect(Object.keys(parsed.servers)).toEqual(['office']);
  });

  it.each([
    [{ OX_MCP_MAIL_WATCH_WAKE: 'sometimes' }, /WAKE must be one of/],
    [{ OX_MCP_MAIL_WATCH_ENABLED: 'maybe' }, /ENABLED must be true or false/],
    [{ OX_MCP_MAIL_WATCH_POLL_SECONDS: '5' }, /POLL_SECONDS/],
    [{ OX_MCP_MAIL_WATCH_WAKE_SUBJECT_REGEX: '(' }, /not a valid regular expression/],
    [{ OX_MCP_MAIL_WATCH_WAKE_FROM_DOMAINS: 'not a domain' }, /is not a domain/],
  ])('rejects %j', (env, error) => {
    expect(() => resolveWatchConfig(config(), env, 'office')).toThrow(error);
  });

  it('rejects unknown keys in config.json', () => {
    expect(() => config({ wake: 'all', wakeup: true })).toThrow();
  });
});

describe('shouldWake', () => {
  const base = resolveWatchConfig(config(), {}, 'office');
  const rules = resolveWatchConfig(
    config({ wake: 'rules', wakeFromDomains: ['aver.sk'], wakeSubjectRegex: '^(invoice|faktúra)\\b' }),
    {},
    'office',
  );

  it('all / none', () => {
    expect(shouldWake(base, 'x@y.z', 's')).toBe(true);
    expect(shouldWake({ ...base, wake: 'none' }, 'boss@aver.sk', 'Invoice')).toBe(false);
  });

  it('rules: sender domain or its subdomain, or subject', () => {
    expect(shouldWake(rules, 'kapitan@aver.sk', 'hi')).toBe(true);
    expect(shouldWake(rules, 'a@mail.aver.sk', 'hi')).toBe(true);
    expect(shouldWake(rules, 'a@notaver.sk', 'hi')).toBe(false);
    expect(shouldWake(rules, 'a@other.com', 'Faktúra 2026/11')).toBe(true);
    expect(shouldWake(rules, 'a@other.com', 'Re: invoice')).toBe(false);
    expect(shouldWake(rules, undefined, 'hello')).toBe(false);
  });
});
