# ADR 0011 - Lint rules against the shortcuts an agent takes

Status: Active (2026-12-08)

Adopts the `kvasdopil/nextjs` template's oxlint rules so a shortcut an agent takes fails `yarn lint`
instead of becoming the next agent's pattern, and records which existing files are exempt until
they are fixed.

Related documents:

- [ADR index](index.md): Lists every decision. Read this to find related ADRs before changing
  tooling.
- [AGENTS.md](../../AGENTS.md): The verification commands and the "Lint rules" guidance an agent
  follows. Read this before running or changing the checks.
- [TypeScript 7](0012-typescript-7.md): The compiler and module options the type-aware rules run
  on. Read this before changing `tsconfig.json`.

## Decision

- **No `any`, and nothing typed `any` is passed, returned, called or read**
  (`typescript/no-explicit-any`, `no-unsafe-argument`, `no-unsafe-assignment`, `no-unsafe-call`,
  `no-unsafe-member-access`, `no-unsafe-return`). A value of unknown shape is `unknown`, narrowed by
  a check.
- **No type assertion that narrows** (`typescript/no-unsafe-type-assertion`): `x as T` only where
  `x` already is a `T`; otherwise a type guard, a check that throws, or a better type at the
  source. Test files (`*.test.ts(x)`) may assert and assign the result (`no-unsafe-type-assertion`
  and `no-unsafe-assignment` are off there), to hand code a partial stub.
- **What comes from outside is checked where it comes in** (JSON, a form, a database row, an
  event's target), by one named guard per shape, never cast.
- **No `@ts-ignore` or `@ts-nocheck`**; `@ts-expect-error` only with a reason
  (`typescript/ban-ts-comment`).
- **A lint directive names its rule and says why** (`unicorn/no-abusive-eslint-disable`; the reason
  after `--` is checked by `scripts/check-source.ts`, `yarn lint:source`), and one that turns off
  nothing fails (`--report-unused-disable-directives` in `yarn lint`).
- **Floating promises are awaited** (`typescript/no-floating-promises`, in the correctness
  category), except `node:test`'s `test`, `describe`, `it` and `suite`, whose promises the runner
  awaits itself. They are exempt by name in `.oxlintrc.json` (`allowForKnownSafeCalls`), not by
  turning the rule off for test files, which would also hide a forgotten `await` inside a test. The
  rule began to reach the `.test.mjs` files when `@vercel/blob`'s declarations brought Node's types
  into their program (ADR 0014).
- **No import cycles** (`import/no-cycle`).
- **No TODO, FIXME, HACK or XXX comments** (`eslint/no-warning-comments`): finish it, or name what
  is left in the pull request so it can be a task.
- **Comments stay.** A comment says why the code is as it is; that is not banned.

## Why

An agent copies what the code already does, so a shortcut left in the code (a cast, a
`@ts-ignore`, a "for now" comment) becomes the next agent's pattern. A lint rule runs every time; a
line in AGENTS.md may not be read. The same rules run in every project made from the template, so a
habit learned in one holds in the others.

- **Rules, not a comment ban.** A comment that explains a choice is what an agent needs most; the
  harm is in the comment that covers a shortcut, and in the shortcut itself, and those are what the
  rules catch.
- **A reason, not a ban, on suppressions.** Banning every directive leads to `as unknown as`, the
  same hole without a mark; a directive with its reason can be reviewed.

## Trade-offs

- **A guard can claim more than it checks**; the claim is made once, by name, where the value comes
  in, instead of at every cast.
- **oxlint's messages can't be reworded**: what to do instead of each rule is in AGENTS.md ("Lint
  rules").

## Existing code

The rules arrived after most of this code was written. `.oxlintrc.json` therefore lists, in
`overrides`:

- **Plain JavaScript (`**/*.mjs`)** with the `no-unsafe-*` rules off: an untyped file has no types
  for them to check. That covers `scripts/` and its `node --test` suites. A script that needs them
  becomes a `.ts` file.
- **The TypeScript files that broke a `no-unsafe-*` rule** when the rules were adopted, with those
  rules off: mostly GeoJSON `properties` (typed `any` by `@types/geojson`) and OSM API JSON cast to
  a shape (`src/lib/osm/`, the OSM route handlers), IndexedDB results, `@flatten-js/core` faces and
  Three.js `userData` typed `any`, and the custom properties passed through React's `style`.
- **The components and hooks that broke `react/set-state-in-effect`, `react/refs`,
  `react/immutability` or `react/preserve-manual-memoization`**, React compiler rules the oxlint
  1.97 update added to the correctness category, with those rules off.

The lists only shrink: a file is removed once it passes, and a new file is never added. A new file
meets every rule. Next route folders such as `[z]/[x]/[y]` are written with escaped brackets
(`\\[z\\]`) in those globs, because an unescaped `[z]` is a character class and matches nothing.

## Unused code (knip)

`yarn lint:knip` counts an export as used only when another file imports it
(`ignoreExportsUsedInFile`), and the CLIs under `scripts/` and the `scripts/lib/*.test.mjs` suites
are entry points, so an export only a test or `yarn advice` reads is used. An export nothing imports
is dead code: delete it, or stop exporting it.
