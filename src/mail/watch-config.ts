import { DEFAULT_SERVER_ID, WAKE_MODES, type RawConfig, type WakeMode } from '../config/config.schema.js';
import { ENV_PREFIX, normalizeId, parseBool, type Env } from '../config/env.js';

export { WAKE_MODES, type WakeMode };

export interface WatchConfig {
  enabled: boolean;
  folder: string;
  wake: WakeMode;
  wakeFromDomains: string[];
  wakeSubject?: RegExp;
  pollSeconds: number;
}

export const DEFAULT_POLL_SECONDS = 300;

type Field = 'ENABLED' | 'FOLDER' | 'WAKE' | 'WAKE_FROM_DOMAINS' | 'WAKE_SUBJECT_REGEX' | 'POLL_SECONDS';

/**
 * `OX_MCP_<ID>_MAIL_WATCH_<FIELD>` for one account, then `OX_MCP_MAIL_WATCH_<FIELD>`
 * for every account. These names are not section fields, so setting them
 * never implies an account.
 */
function watchEnv(env: Env, id: string, field: Field): string | undefined {
  const indexed = id === DEFAULT_SERVER_ID ? undefined : env[`${ENV_PREFIX}${normalizeId(id)}_MAIL_WATCH_${field}`];
  return indexed ?? env[`${ENV_PREFIX}MAIL_WATCH_${field}`];
}

/** Env beats config, as for every other ox-mcp setting. Invalid values throw at startup. */
export function resolveWatchConfig(config: RawConfig, env: Env, id: string): WatchConfig {
  const raw = config.servers?.[id]?.mail?.watch ?? {};
  const where = (field: Field) => `OX_MCP_${id === DEFAULT_SERVER_ID ? '' : `${normalizeId(id)}_`}MAIL_WATCH_${field}`;

  const enabledRaw = watchEnv(env, id, 'ENABLED');
  const enabled = enabledRaw === undefined ? (raw.enabled ?? true) : parseBool(enabledRaw);
  if (enabled === undefined) throw new Error(`${where('ENABLED')} must be true or false`);

  const wakeRaw = watchEnv(env, id, 'WAKE')?.trim().toLowerCase() ?? raw.wake ?? 'all';
  if (!(WAKE_MODES as readonly string[]).includes(wakeRaw)) {
    throw new Error(`${where('WAKE')} must be one of ${WAKE_MODES.join(', ')}`);
  }

  const domainsRaw = watchEnv(env, id, 'WAKE_FROM_DOMAINS');
  const domains = (domainsRaw !== undefined ? domainsRaw.split(',') : (raw.wakeFromDomains ?? []))
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  for (const d of domains) {
    if (!/^[a-z0-9*]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(d)) {
      throw new Error(`${where('WAKE_FROM_DOMAINS')}: "${d}" is not a domain`);
    }
  }

  const subjectRaw = watchEnv(env, id, 'WAKE_SUBJECT_REGEX') ?? raw.wakeSubjectRegex;
  let wakeSubject: RegExp | undefined;
  if (subjectRaw) {
    try {
      wakeSubject = new RegExp(subjectRaw, 'iu');
    } catch (cause) {
      throw new Error(`${where('WAKE_SUBJECT_REGEX')} is not a valid regular expression`, { cause });
    }
  }

  const pollRaw = watchEnv(env, id, 'POLL_SECONDS');
  const pollSeconds = pollRaw === undefined ? (raw.pollSeconds ?? DEFAULT_POLL_SECONDS) : Number(pollRaw);
  if (!Number.isInteger(pollSeconds) || pollSeconds < 30 || pollSeconds > 3600) {
    throw new Error(`${where('POLL_SECONDS')} must be an integer from 30 to 3600`);
  }

  return {
    enabled,
    folder: watchEnv(env, id, 'FOLDER')?.trim() || raw.folder || 'INBOX',
    wake: wakeRaw as WakeMode,
    wakeFromDomains: domains,
    ...(wakeSubject ? { wakeSubject } : {}),
    pollSeconds,
  };
}

/**
 * Whether a new message should wake the agent. `rules` wakes when the sender's
 * domain is listed (exact or a subdomain; `*` matches any) or the subject matches.
 */
export function shouldWake(config: WatchConfig, fromAddress: string | undefined, subject: string): boolean {
  if (config.wake === 'all') return true;
  if (config.wake === 'none') return false;
  const domain = fromAddress?.split('@').pop()?.toLowerCase() ?? '';
  if (domain && config.wakeFromDomains.some((d) => d === '*' || domain === d || domain.endsWith(`.${d}`))) {
    return true;
  }
  return config.wakeSubject?.test(subject) ?? false;
}

/** Config view for status output (no secrets here). */
export function describeWatch(config: WatchConfig) {
  return {
    enabled: config.enabled,
    folder: config.folder,
    wake: config.wake,
    ...(config.wake === 'rules'
      ? { wakeFromDomains: config.wakeFromDomains, wakeSubjectRegex: config.wakeSubject?.source ?? null }
      : {}),
    pollSeconds: config.pollSeconds,
  };
}
