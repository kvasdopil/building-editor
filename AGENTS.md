Read README and /docs before starting on a new task.

Never commit anything to git unless explicitly asked by user. When asked, work on a branch and open a pull request. One pull request is one idea, unless the user asks otherwise: a new idea starts its own branch from `main`, and a pull request asked for with several says so in its description; before opening one, and before pushing more commits to an open one, run the `pr-review` subagent (`.claude/agents/pr-review.md`) on the branch and fix or answer what it reports: it checks that `memory/` still says what the code does and that every decision has an ADR, then the "Reviewing a pull request" checklist in CONTRIBUTING.md ([ADR 0013](memory/adr/0013-a-review-subagent-checks-the-memory-bank.md)).
Do not launch dev server yourself, ask user to do that instead

## Verification

Node 26 is required (`nvm use` reads `.nvmrc`); `yarn` refuses to run on any other major. Node 26 ships without yarn or corepack: after `nvm install`, run `npm i -g yarn@1.22.22` once.
Run `yarn lint:full` to check the project (oxlint with type checks, oxfmt, knip, jscpd, and `scripts/check-source.ts`).
Run `yarn typecheck` for TypeScript alone, `yarn test` for the offline unit tests, and `yarn build` to build the site.
Run `yarn format` after you're done with the code.

## Lint rules

`yarn lint` turns these into errors ([ADR 0011](memory/adr/0011-lint-rules-against-shortcuts.md)). When one fires, fix the code; don't silence it.

- `any`, or a value typed `any` (`JSON.parse`, `response.json()`, a database row): type it `unknown` and narrow it with a check, or give the call a type.
- A narrowing `as` (`no-unsafe-type-assertion`): check the value (`typeof`, `in`, `instanceof`, a type guard that throws on a bad shape) or fix the type where it comes from. Never `as unknown as`. Tests may assert. A value from outside (JSON, a form, a database row, an event's target) goes through one named guard where it comes in; add a guard beside its type rather than a cast. A discriminated union narrows by its tag.
- A floating promise (`no-floating-promises`): await it. `node:test`'s `test`, `describe`, `it` and `suite` calls are exempt in `.oxlintrc.json`, since the runner awaits them.
- `@ts-ignore`: never; `@ts-expect-error` with the reason after it.
- A lint directive (`oxlint-disable-next-line`): only for a rule that is wrong in that place, naming the rule, with `--` and why.
- An import cycle: move what both files need into a third, or pass it in.
- TODO, FIXME, HACK: finish the work, or name what is left in the pull request. Comments that explain why the code is so are welcome.
- TypeScript 7 ([ADR 0012](memory/adr/0012-typescript-7.md)): `import type` for types, no `enum` or parameter properties.
- The files listed in `.oxlintrc.json` `overrides` broke a rule before it was adopted. That list only shrinks: remove a file once it passes, and never add one.

## Memory Bank (SSoT)

The memory bank lives in `memory/` and is the single source of truth for requirements, decisions, and plans.

Annotated references:

- [memory/index.md](memory/index.md) — Main memory bank index (navigation to spec/plans/adr/mbb). Read to quickly find the SSoT for a topic and avoid creating orphan documents.
- [memory/mbb/index.md](memory/mbb/index.md) — Memory bank "bible": rules for SSoT, annotated links, duo pattern, and indexes. Read before creating new documents to follow standards and avoid duplicates.
- [memory/structure.md](memory/structure.md) — Repository structure by folders (apps/packages) and layer boundaries. Read to place code correctly and keep business logic out of UI/CLI.
- [memory/spec/index.md](memory/spec/index.md) — Specifications (WHAT). Read to implement domain rules and integrations correctly.
- [memory/adr/index.md](memory/adr/index.md) — ADRs (WHY). Read to avoid accidentally reversing decisions and to understand trade-offs.
- [memory/plans/index.md](memory/plans/index.md) — Epic/feature plans and scenarios. Read to deliver work as vertical slices with automated verification.

## Lessons Learned & Insights

During task execution, capture friction and undocumented knowledge as you go:

- **Lessons learned** (`xxx-lessons-learned.md`) — Log moments where you hit difficulties due to unclear, missing, or incorrect documentation. Anything you weren't prepared for.
- **Insights** (`xxx-insights.md`) — Log any task-relevant information that turned out to be important but wasn't documented anywhere.

Place these files in the task's working directory.

When the task is complete, process all lessons learned and insights files:

1. Identify what was undocumented, unclear, insufficiently detailed, or wrong.
2. Update the memory bank with the relevant findings.
3. Verify against MBB principles before merging — don't pull in noise, only meaningful improvements.

This creates a self-improving documentation cycle grounded in practice.

## Tools

Local cli tools like `gh`, `gcloud`, `vercel` and `supabase` are set up and configured. Use them when necessary.
