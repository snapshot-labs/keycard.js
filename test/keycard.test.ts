import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Keycard } from '../src';

type Call = { method: string; params: Record<string, unknown>; secret: string | null };

const SECRET = 'app-secret';
const RESET = 1798761600;
const KEYS = {
  key_counts: {
    free: { tier: 0, month: 10, name: 'my app', admin: false },
    full: { tier: 1, month: 2000, name: 'big app', admin: false },
    service: { tier: 9, month: 5, name: 'mana', admin: true }
  },
  limits: { 0: { monthly: 1000 }, 1: { monthly: 2000 } },
  reset: RESET
};

const calls: Call[] = [];
let answer: (call: Call) => Response | 'hang';

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.json();
    const call = { method: body.method, params: body.params, secret: req.headers.get('secret') };
    calls.push(call);
    const res = answer(call);
    return res === 'hang' ? new Promise<Response>(() => {}) : res;
  }
});
const URL = server.url.href;

const ok = (call: Call) =>
  call.method === 'get_keys'
    ? Response.json({ result: { 'snapshot-hub': structuredClone(KEYS) } })
    : Response.json({ result: { success: true } });
const fail = (status: number, data: string) => () => Response.json({ error: { data } }, { status });

async function ready(keycard: Keycard) {
  for (let i = 0; i < 100 && !keycard.configured; i++) await Bun.sleep(10);
  calls.length = 0;
  return keycard;
}

beforeEach(() => {
  calls.length = 0;
  answer = ok;
});

afterAll(() => server.stop(true));

describe('without a secret', () => {
  it('never calls Keycard and finds no key', async () => {
    const keycard = new Keycard({ app: 'snapshot-hub', URL });
    await Bun.sleep(50);

    expect(keycard.configured).toBe(false);
    expect(keycard.logReq('free')).toEqual({ valid: false });
    expect(calls).toEqual([]);
  });

  it('uses the Keycard API by default', () => {
    expect(new Keycard({ app: 'snapshot-hub' }).URL).toBe('https://keycard.snapshot.org');
  });
});

describe('with a secret', () => {
  let keycard: Keycard;

  beforeEach(async () => {
    answer = ok;
    keycard ??= new Keycard({ app: 'snapshot-hub', secret: SECRET, URL });
    await ready(keycard);
    await keycard.getKeys();
    await keycard.flush();
    calls.length = 0;
  });

  it('reads the keys of its app with the secret', async () => {
    expect(keycard.configured).toBe(true);
    expect(await keycard.getKeys()).toEqual(KEYS);
    expect(calls).toEqual([
      { method: 'get_keys', params: { app: 'snapshot-hub' }, secret: SECRET }
    ]);
  });

  it('checks a key under its limit', () => {
    expect(keycard.logReq('free')).toEqual({
      valid: true,
      rateLimited: false,
      remaining: 989,
      reset: RESET,
      limit: 1000,
      name: 'my app',
      admin: false
    });
    expect(keycard.logReq('free')).toMatchObject({ remaining: 988 });
  });

  it('rate limits a key over its limit', () => {
    expect(keycard.logReq('full')).toMatchObject({ valid: true, rateLimited: true, remaining: 0 });
  });

  it('gives no limit to a key whose tier has none', () => {
    expect(keycard.logReq('service')).toEqual({
      valid: true,
      rateLimited: false,
      remaining: 0,
      reset: RESET,
      limit: 0,
      name: 'mana',
      admin: true
    });
  });

  it('gives no limit to the secret, and does not count it', async () => {
    expect(keycard.logReq(SECRET)).toEqual({
      valid: true,
      rateLimited: false,
      remaining: 0,
      reset: 0,
      limit: 0
    });
    await keycard.flush();
    expect(calls).toEqual([]);
  });

  it.each(
    [
      'unknown',
      '',
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      ['free'],
      undefined
    ].map(key => [key])
  )('refuses %p, and does not count it', async key => {
    expect(keycard.logReq(key as string)).toEqual({ valid: false });
    await keycard.flush();
    expect(calls).toEqual([]);
  });

  it('reports the requests of each key once, in one call', async () => {
    keycard.logReq('free');
    keycard.logReq('free');
    keycard.logReq('service');

    await keycard.flush();
    await keycard.flush();

    expect(calls).toEqual([
      {
        method: 'log_reqs',
        params: { app: 'snapshot-hub', counts: { free: 2, service: 1 } },
        secret: SECRET
      }
    ]);
  });

  it('drops a report Keycard refused, and fails', async () => {
    keycard.logReq('free');
    answer = fail(400, 'Invalid counts');

    await expect(keycard.flush()).rejects.toThrow('log_reqs failed: 400 Invalid counts');
    calls.length = 0;
    await keycard.flush();
    expect(calls).toEqual([]);
  });

  it('keeps the last keys when Keycard answers an error', async () => {
    answer = fail(401, 'Wrong secret');

    await expect(keycard.getKeys()).rejects.toThrow('get_keys failed: 401 Wrong secret');
    expect(keycard.logReq('free')).toMatchObject({ valid: true });
  });

  it('fails on an answer that is not JSON', async () => {
    answer = () => new Response('<html>Bad gateway</html>', { status: 502 });

    await expect(keycard.getKeys()).rejects.toThrow('get_keys failed: 502');
  });

  it('fails on an answer without the keys of its app', async () => {
    answer = () => Response.json({ result: { 'score-api': KEYS } });

    await expect(keycard.getKeys()).rejects.toThrow('get_keys has no keys for snapshot-hub');
    expect(keycard.logReq('free')).toMatchObject({ valid: true });
  });

  it('gives up on a Keycard that hangs after 5 seconds', async () => {
    answer = () => 'hang';
    const started = Date.now();

    await expect(keycard.getKeys()).rejects.toThrow(/timed out|abort/i);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4900);
  }, 10e3);
});

describe('when Keycard refuses the app at start', () => {
  it('stays not configured, so callers do not check keys', async () => {
    answer = fail(401, 'App is not allowed');
    const keycard = new Keycard({ app: 'snapshot-hub', secret: SECRET, URL });
    await Bun.sleep(100);

    expect(calls.map(c => c.method)).toEqual(['get_keys']);
    expect(keycard.configured).toBe(false);
  });
});

describe('when Keycard is unreachable', () => {
  it('fails', async () => {
    const keycard = new Keycard({ app: 'snapshot-hub', URL: 'http://127.0.0.1:9' });

    await expect(keycard.getKeys()).rejects.toThrow();
  });
});
