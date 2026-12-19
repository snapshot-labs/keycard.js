import { setTimeout as sleep } from 'node:timers/promises';

const INTERVAL = 30e3;
const TIMEOUT = 5e3;

type KeycardParams = {
  app: string;
  secret?: string;
  URL?: string | URL;
};

type KeyData = {
  tier: number;
  month: number;
  name: string;
  /** Owned by a Keycard admin, like the keys of Snapshot's own services */
  admin: boolean;
};

type AppKeys = {
  key_counts: Record<string, KeyData>;
  limits: Record<string, { monthly: number }>;
  reset: number;
};

type ReqData = {
  valid: boolean;
  rateLimited?: boolean;
  remaining?: number;
  reset?: number;
  /** 0 when the key has no limit */
  limit?: number;
  name?: string;
  admin?: boolean;
};

const log = (err: Error) => console.log('[keycard]', err.message);

export class Keycard {
  app: string;
  URL: string | URL;
  /** True once the keys were read: until then, callers skip the check */
  configured = false;
  private secret?: string;
  private keys: AppKeys = { key_counts: {}, limits: {}, reset: 0 };
  /** Requests per key since the last report */
  private counts = new Map<string, number>();

  constructor({ app, secret, URL = 'https://keycard.snapshot.org' }: KeycardParams) {
    this.app = app;
    this.secret = secret;
    this.URL = URL;
    if (!secret) {
      console.log('[keycard] No secret provided, skipping keycard.');
      return;
    }
    console.log('[keycard] Initializing keycard...');
    this.run();
  }

  private async run() {
    for (;;) {
      // Report first, so the keys read next include every request counted so far
      await this.flush().catch(log);
      await this.getKeys().catch(log);
      // Never keeps the process alive on its own
      await sleep(INTERVAL, undefined, { ref: false });
    }
  }

  /** Reads the active keys. On a failure, the last keys read stay. */
  async getKeys(): Promise<AppKeys> {
    const keys = (await this.call('get_keys'))[this.app];
    if (!keys) throw new Error(`get_keys has no keys for ${this.app}`);
    this.keys = keys;
    this.configured = true;
    return keys;
  }

  /** Checks a key and counts the request, reported to Keycard every 30 seconds. */
  logReq(key: string): ReqData {
    if (typeof key !== 'string' || !key) return { valid: false };
    // Snapshot APIs calling each other with the secret: unlimited and not counted
    if (key === this.secret) {
      return { valid: true, rateLimited: false, remaining: 0, reset: 0, limit: 0 };
    }

    const { key_counts, limits, reset } = this.keys;
    if (!Object.hasOwn(key_counts, key)) return { valid: false };
    const keyData = key_counts[key]!;
    const { name, admin } = keyData;
    keyData.month++;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);

    const limit = limits[keyData.tier]?.monthly;
    if (limit === undefined) {
      return { valid: true, rateLimited: false, remaining: 0, reset, limit: 0, name, admin };
    }
    return {
      valid: true,
      rateLimited: keyData.month > limit,
      remaining: Math.max(0, limit - keyData.month),
      reset,
      limit,
      name,
      admin
    };
  }

  /** Sends the requests counted per key. A failed report is dropped, not sent again. */
  async flush() {
    if (!this.counts.size) return;
    const counts = Object.fromEntries(this.counts);
    this.counts.clear();
    await this.call('log_reqs', { counts });
  }

  private async call(method: string, params = {}) {
    const res = await fetch(this.URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        secret: this.secret ?? ''
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params: { app: this.app, ...params } }),
      // Covers reading the body too
      signal: AbortSignal.timeout(TIMEOUT)
    });
    const json: { result?: any; error?: { data?: string } } | null = await res
      .json()
      .catch(() => null);
    if (!json?.result) {
      throw new Error(`${method} failed: ${res.status} ${json?.error?.data ?? ''}`.trim());
    }
    return json.result;
  }
}
