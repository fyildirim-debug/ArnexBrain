# Contributing

Thanks for helping. Bug reports, fixes, new skills and documentation are all welcome.

## Setup

```bash
corepack enable
pnpm install
cp .env.example .env   # ARNEX_STORE=file, PUBLIC_URL=http://localhost:8787, an admin login
pnpm dev
```

Node 22 or newer. Python 3 is only needed for script skills.

## Before you open a pull request

```bash
pnpm typecheck
pnpm test                                             # server and panel tests
pnpm --filter @arnexbrain/server test:v3              # the same suite on the v3 storage layer
ARNEX_SEMANTIC=off pnpm --filter @arnexbrain/server memory:eval --gate
ARNEX_SEMANTIC=off pnpm --filter @arnexbrain/server route:eval --gate
```

CI runs exactly these. The two eval gates compare retrieval quality against
`apps/server/eval/baseline.json`; a change that lowers a score needs a reason in the pull
request, and a deliberate new baseline.

## Conventions

- English everywhere: code, comments, tests, panel text, commit messages.
- Comments explain why, not what. Keep them short.
- A behaviour change comes with a test. A bug fix comes with a test that failed before it.
- No real names, domains, addresses or credentials in fixtures: use `example.com`, the
  documentation IP ranges (`203.0.113.0/24`, `198.51.100.0/24`) and invented project names.
- Model prompts live next to the code that parses their output; when you change one, run the
  tests of that module and the memory eval.
- Text that reaches a model or the memory goes through `redactSecrets` first.

## Adding a skill

A script skill is a folder under `skills/` with a `skill.json` and its script;
`skills/example` is the reference. Built-in skills live under `apps/server/src/<name>/skill.ts`
and are registered in `apps/server/src/index.ts`. Mark tools that change or delete data as
destructive so clients ask first.

## License

By contributing you agree that your contribution is licensed under the AGPL-3.0, like the rest
of the project.
