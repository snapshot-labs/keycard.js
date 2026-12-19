# Keycard.js

Client for [Keycard](https://github.com/snapshot-labs/keycard), the API key service of Snapshot. It reads the active keys of an app every 30 seconds and checks each request in memory, so Keycard is never on the request path. Requests are counted per key and reported in one call every 30 seconds.

## Install

```bash
npm install @snapshot-labs/keycard
```

Needs Node.js 18 or later. No dependencies.

## Usage

```ts
import { Keycard } from '@snapshot-labs/keycard';

const keycard = new Keycard({
  app: 'snapshot-hub',
  secret: process.env.KEYCARD_SECRET,
  URL: process.env.KEYCARD_URL // default: https://keycard.snapshot.org
});

app.use((req, res, next) => {
  const apiKey = req.get('x-api-key');
  // Until the keys were read once, keys are not checked
  if (!apiKey || !keycard.configured) return next();

  const { valid, rateLimited } = keycard.logReq(apiKey);
  if (!valid) return res.status(401).send('invalid api key');
  if (rateLimited) return res.status(429).send('rate limited');
  next();
});
```

Without a secret, Keycard is never called and `configured` stays `false`.

`logReq(key)` returns:

- `valid`: the key is active for this app
- `rateLimited`: the key passed its monthly limit
- `limit`, `remaining`, `reset`: the monthly limit, what is left of it and when it resets. A key without a limit has a `limit` of `0`
- `name`, `admin`: the name of the key and whether a Keycard admin owns it, like the keys of Snapshot's own services

The Keycard secret is also a valid key, without limit and not counted, for Snapshot APIs calling each other.

## Development

```bash
bun install
bun run test
bun run lint
bun run fmt
bun run check
bun run build
```

## Release

Bump `version` in `package.json`, then create a GitHub release: it publishes the package to npm through npm trusted publishing (no token). To retry, run the Publish workflow by hand.
