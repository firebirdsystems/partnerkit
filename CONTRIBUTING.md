# Contributing

Bug reports and pull requests are welcome. For a security problem, follow
[SECURITY.md](SECURITY.md) and do not open a public issue.

## Setup

You need Node 22 or later.

```sh
npm install
npm test                  # unit tests, on Node with an in-memory SQLite
npm run test:integration  # the Worker in the real Workers runtime
npm run test:browser      # the pages, in Chromium: npx playwright install chromium
npm run test:install      # the template, installed from the packed package
npm run typecheck
npm run lint
npm run format            # Prettier; CI checks it
```

`npm run dev` runs the Worker locally with the made-up program in
`program.config.ts`. Copy `.dev.vars.example` to `.dev.vars` first.

`npm run test:mutation` runs the mutation tests. They take several minutes,
so CI runs them weekly.

## Layout

| Path        | What it holds                                                                       |
| ----------- | ----------------------------------------------------------------------------------- |
| `src/`      | The package. `index.ts` is the Worker entry, `site.ts` the helper for product sites |
| `bin/`      | The `partnerkit` command, in plain JavaScript                                       |
| `docs/`     | Reference pages the template's README links to                                      |
| `schema/`   | The database schema, applied in file order                                          |
| `spec/`     | The feed and the public documents, with JSON Schemas                                |
| `template/` | The starter a new install copies                                                    |
| `examples/` | Usage examples, type-checked in CI                                                  |
| `tests/`    | Unit tests, and a folder each for `integration/`, `browser/` and `install/`         |

The root `worker.ts`, `program.config.ts` and `wrangler.jsonc` are a made-up
deployment for the tests and local development. They are not published.

## Rules that are easy to break

- **Never edit a released file in `schema/`.** Installs record each file as
  applied and do not run it again. Change the schema by adding the next
  numbered file, and add its hash to `tests/schema.test.ts`.
- **Once a release that adds a schema file is tagged,** run
  `node scripts/capture-old-installs.mjs v<version>`. It keeps a database that
  release would leave, and `tests/upgrade.test.ts` upgrades it from then on.
- **The feed's `v1` responses are fixed.** No field is added, changed or
  removed. A change is a new version under `/feed/v2/`.
- **No customer details** in the portal, the feed or logs.
- **Commissions follow Stripe's signed events** and nothing else. A change to
  how a sale, refund or dispute is recorded needs a test for events arriving
  in any order and more than once.
- Keep `template/` working: `tests/template.test.ts` checks it against the
  package.

## Pull requests

Keep each one to a single change, with tests for the behaviour it adds or
fixes, and a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) if a
user would notice it. CI must pass.
