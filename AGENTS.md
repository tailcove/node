# AGENTS.md

Notes for coding assistants (Cursor, Claude Code, Copilot, Codex and others). The first part is for adding this
package to a Node.js app. The second is for working on the package itself.

## Adding Tailcove to a Node.js app

Requirements: Node.js 18 or newer.

1. Install it with the project's package manager:

   ```bash
   npm install @tailcove/node
   ```

2. Put the source's ingest token in an environment variable named `TAILCOVE_TOKEN`. Ask the person for the token if you
   don't have it; never invent one.

3. Hook it into the logger the app already uses. Pick one:

   **pino** (keeps the existing logger; the transport runs in pino's worker thread):

   ```ts
   const logger = pino({
       transport: { target: '@tailcove/node/pino', options: { token: process.env.TAILCOVE_TOKEN } },
   });
   ```

   **winston:**

   ```ts
   import { TailcoveTransport } from '@tailcove/node/winston';

   const logger = winston.createLogger({
       transports: [new TailcoveTransport({ token: process.env.TAILCOVE_TOKEN })],
   });
   ```

   **No logger yet:**

   ```ts
   import { Tailcove } from '@tailcove/node';

   export const tailcove = new Tailcove({ token: process.env.TAILCOVE_TOKEN! });

   tailcove.info('user signed up', { userId: 42 });
   ```

4. Send one test line and ask the person to check it arrives in Tailcove's Live tail.

### Rules

- Keep the token in the environment (`.env`, the platform's secret settings), never in code or git. Add
  `TAILCOVE_TOKEN=` without a value to `.env.example`.
- Keep the app's existing logging and add Tailcove next to it. With pino, add the Tailcove transport to the existing
  `transport.targets` list rather than replacing it.
- A script that exits right after logging should `await tailcove.flush()` before it ends. Long-running servers don't
  need to: the client flushes on `beforeExit` and `SIGTERM`.
- Keep the message the same every time and put the changing values in the context
  (`tailcove.info('order placed', { orderId })`, not `` `order ${orderId} placed` ``), so lines can be counted and
  searched.
- For a browser bundle use `@tailcove/browser` instead; this package is for server code.

The README lists every option (`batchSize`, `context`, `secretKeys`, `beforeSend` and the rest).

## Working on this package

```bash
npm install
npm test
npm run typecheck
npm run build
```

- Source is in `src/`, tests in `test/` (Vitest). Every change comes with a test.
- Supports Node.js 18 and up. pino and winston are optional peers; keep new runtime dependencies out unless there is no other way.
- Logging must never break the host app: a failed send goes to `onError` or is dropped, never thrown.
- Changes go through a pull request to `main`. A new version is tagged and published automatically after a green
  `main`.
