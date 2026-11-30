import { DEFAULT_SERVER_ID, type RawConfig } from '../config/config.schema.js';
import { ENV_PREFIX, normalizeId, parseBool, type Env } from '../config/env.js';

/**
 * The new-mail watcher does not filter: every new message in the watched
 * folder becomes one `ox:new-mail` event. Whether it wakes the agent is the
 * host's gate rules' decision, made on the event's tags and text.
 */
export interface WatchConfig {
  enabled: boolean;
  folder: string;
  pollSeconds: number;
}

export const DEFAULT_POLL_SECONDS = 300;

type Field = 'ENABLED' | 'FOLDER' | 'POLL_SECONDS';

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

  const pollRaw = watchEnv(env, id, 'POLL_SECONDS');
  const pollSeconds = pollRaw === undefined ? (raw.pollSeconds ?? DEFAULT_POLL_SECONDS) : Number(pollRaw);
  if (!Number.isInteger(pollSeconds) || pollSeconds < 30 || pollSeconds > 3600) {
    throw new Error(`${where('POLL_SECONDS')} must be an integer from 30 to 3600`);
  }

  return {
    enabled,
    folder: watchEnv(env, id, 'FOLDER')?.trim() || raw.folder || 'INBOX',
    pollSeconds,
  };
}

/** Config view for status output (no secrets here). */
export function describeWatch(config: WatchConfig) {
  return { enabled: config.enabled, folder: config.folder, pollSeconds: config.pollSeconds };
}
