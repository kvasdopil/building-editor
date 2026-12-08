# ADR 0012 - TypeScript 7, with the strict module options

Status: Active (2026-12-08)

Moves the project to the native TypeScript 7 compiler and the module options of the
`kvasdopil/nextjs` template, with Node stripping types for the scripts and tests.

Related documents:

- [ADR index](index.md): Lists every decision. Read this to find related ADRs before changing
  tooling.
- [AGENTS.md](../../AGENTS.md): The verification commands and the "Lint rules" guidance an agent
  follows. Read this before running or changing the checks.
- [Lint rules against shortcuts](0011-lint-rules-against-shortcuts.md): The type-aware rules that
  run on this compiler. Read this before silencing one.

## Decision

- **TypeScript 7** (`typescript` 7.0.2, the native compiler), checked by `yarn typecheck` and, with
  the lint rules that need types, by `yarn lint` (oxlint with `oxlint-tsgolint`).
- **Versions are pinned exactly** in `package.json`, the same across projects made from the
  template, and moved together.
- **Node 26** (`engines` `26.x` in `package.json`, `.nvmrc`; raised from `>=22.18` on
  2026-12-08): 26 is the current LTS line, and the one mapgen uses. `yarn test`, `yarn advice` and
  `yarn lint:source` rely on type stripping without a flag, which needs 22.18 or newer. The exact major also stops Vercel from overriding its project
  setting: with a range like `>=22.18` it ignores that setting and builds on the newest major.
  Yarn refuses to install or run scripts on any other major. Yarn is pinned to 1.22.22
  (`packageManager`).
- **The module options TypeScript 7 expects**: `verbatimModuleSyntax` (a type-only import says
  `import type`), `erasableSyntaxOnly` (no `enum`, `namespace` or parameter properties, so Node can
  run a `.ts` file as it is), `allowImportingTsExtensions`, `noUnusedLocals` and
  `noUnusedParameters`.
- **`types: ["node"]`** is listed: since TypeScript 6 no `@types` package is included unless named.

## Why

TypeScript 7 checks many times faster, which keeps `yarn lint` (type-aware) quick enough to run
after every change. Erasable syntax lets Node run the app's own modules from `scripts/` without a
build step.

## Trade-offs

- A package that ships only TypeScript 5 types for its own build tooling may need a newer version.
- `enum` and parameter properties are out; a union of strings and plain fields do the same.

## Consequences here

- TypeScript 7's npm package has no JavaScript API, so `ts.transpileModule` is gone.
  `scripts/lib/ts-hooks.mjs` used it as a fallback `load` hook for the syntax Node cannot strip;
  that hook is removed, and the file now only resolves what the bundler accepts and Node does not:
  extensionless relative imports, the `@/` alias, and package subpaths without an exports map, such
  as `next/server`, retried with `.js` (added for ADR 0014's tests). A `.ts` module that Node refuses to strip
  (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) is now a type error first, under `erasableSyntaxOnly`.
- `package.json` is `"type": "module"`, so Node reads every `.ts` file as ESM and `yarn advice` no
  longer needs `--disable-warning=MODULE_TYPELESS_PACKAGE_JSON`.
- The parameter properties of `UpstreamUnavailableError` (`src/lib/osm/limiter.ts`) and
  `UploadError` (`src/lib/osm/upload.ts`) became plain fields.
