# Contributing

`main` always builds and passes `yarn lint:full`. Work on a branch and open a pull request.

## Reviewing a pull request

What `yarn lint:full` (and the tests, where the project has them) check is not repeated here: CI must be green before
review starts. The list is for what only a reader catches. An agent's pull request is reviewed the same way, from the
diff, not its description.

**The pull request**

- One idea, so each change can be judged and undone on its own, unless the user asked for several together and
  the description says so.
- It says what changed and why.
- What it says it checked is in the diff: a test for "tested", a screenshot or the steps for "checked in the browser".

**The fix, not a patch over it**

- The cause is fixed where it is. Watch for a special case, a flag or an early return that steps round a problem, a
  `try` that swallows an error, and a helper copied in rather than shared.
- A comment says why the code is as it is. One that explains a workaround ("needed because …", "for now") asks for the
  fix instead.
- A new lint directive or `@ts-expect-error` has a reason you agree with, not just a reason.
- A guard that a value from outside goes through checks what its readers rely on, not merely what makes the types pass
  ([ADR 0011](memory/adr/0011-lint-rules-against-shortcuts.md)).

**Behaviour**

- A change in behaviour has a test that fails without it; a bug fix, a test that shows the bug.
- A test checks the code it names, not a stub of it.
- A change to what is stored still reads what was saved before it.
- Anything the page shows was looked at in a browser, on a phone's width too.
- Secrets stay out of the repository and out of anything the browser loads; every server function checks who is
  calling.

**Decisions and docs**

- A change that goes against an ADR comes with a new ADR that says so; one that makes a new decision, with its own.
  The `pr-review` subagent (`.claude/agents/pr-review.md`) asks the same before a pull request goes up; its report is
  advice, so these are still the reviewer's to check.
- The spec in `memory/spec/` says what the code now does; `AGENTS.md` changes when an agent working here needs to
  know.
