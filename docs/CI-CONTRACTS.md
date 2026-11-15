# API contracts in CI

The contract lockfile (`readback.lock.json`) records the response shape of every third-party API a project depends on. In CI, three commands keep the chain from the live API to your code checked:

| Command | Fails the build when |
|---|---|
| `readback types --check` | `readback-types.ts` no longer matches the lockfile (someone changed one without the other) |
| `readback lock scan <src> --check` | the lockfile's consumed fields differ from the fields your code actually reads |
| `readback lock verify` | a live API changed a field your code reads (or, with `--fail-on-sunset <days>`, announced that it stops working soon) |

## The example in this repository

[`examples/consumer`](../examples/consumer) is a small program (`morning.ts`) that calls four public APIs (GitHub, Open-Meteo, httpbin, YouTube oEmbed) through types generated from its lockfile. The lockfile was started from the shapes Readback's own live monitors had learned (`readback lock pull`), and its consumed fields were filled in from the code (`readback lock scan --write`).

[`.github/workflows/contracts.yml`](../.github/workflows/contracts.yml) runs the three checks on every change to the example or the engine, and every morning, because an API can change while this repository doesn't.

## In your own project

1. Record the APIs you call (or pull them from a running Readback):

   ```bash
   readback lock add "GitHub user" https://api.github.com/users/octocat
   readback lock add "Orders" https://shop.example.com/api/orders \
     --login-url https://shop.example.com/api/login \
     --login-body '{"user":"ci","password":"${SHOP_PASSWORD}"}' \
     --use 'Authorization: Bearer {body:$.token}'
   ```

   Credentials are always `${ENV}` references, including passwords inside a login request's body. A lockfile containing a plain-text credential is refused.

2. Generate the types and use them for every response:

   ```bash
   readback types            # writes readback-types.ts
   ```

   ```ts
   import type { GithubUser } from "./readback-types.ts";
   const user = (await res.json()) as GithubUser;
   ```

3. Record which fields your code reads, straight from the code:

   ```bash
   readback lock scan src --write
   ```

   The scan uses the TypeScript compiler to follow every property access that goes through a generated type (`user.login`, `const { name } = user`, `repos.map((r) => r.full_name)`), so `consumedPaths` is exact rather than hand-written. A change to any other field is reported but never fails the build.

4. Add a workflow. Readback isn't published to npm yet, so the job checks it out next to your code, pinned to a commit:

   ```yaml
   name: API contracts
   on:
     pull_request:
     schedule: [{ cron: "17 6 * * *" }]
   permissions: { contents: read }
   jobs:
     contracts:
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v4
         - uses: actions/checkout@v4
           with: { repository: <owner>/Readback, ref: <commit-sha>, path: .readback }
         - uses: actions/setup-node@v4
           with: { node-version: 24 }
         - run: npm ci --prefix .readback --omit=dev && npm ci
         - run: node .readback/src/cli.ts types --check
         - run: node .readback/src/cli.ts lock scan src --check
         - run: node .readback/src/cli.ts lock verify --fail-on-sunset 30
           env:
             SHOP_PASSWORD: ${{ secrets.SHOP_PASSWORD }}
   ```

   `lock scan` loads the TypeScript compiler from your project, so keep `typescript` in your dev dependencies.

## When a check fails

- **`lock verify` says BROKEN:** the API changed a field your code reads. If the change is intended, run `readback lock update <key>` and `readback types`; the compiler then points at every line that has to change.
- **`lock scan --check` fails:** your code started or stopped reading a field. Run `readback lock scan src --write` and commit the lockfile with the code change.
- **`types --check` fails:** run `readback types` and commit the result.
- **A SUNSET line:** the API announced it stops working on a date (Deprecation/Sunset headers). The line links to the provider's notice when they give one.

## Safety

`lock verify` reads URLs from a file that a pull request can edit, while CI holds secrets. So private and loopback addresses are refused unless `--allow-host` names them: a pull request can't aim your CI secrets at an internal service such as a cloud metadata endpoint. GitHub doesn't pass secrets to workflows from forks.
