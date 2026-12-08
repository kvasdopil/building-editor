// Rules on the source itself that oxlint has no rule for (the rest are in .oxlintrc.json; see
// memory/adr/0011-lint-rules-against-shortcuts.md). Run by `yarn lint:source`.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SOURCE = ["src", "scripts"];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(ts|tsx|js|jsx|mjs)$/.test(entry.name) ? [path] : [];
  });
}

// Every place a lint rule is turned off says why: `// oxlint-disable-next-line rule -- the reason`.
const bare = SOURCE.flatMap((dir) => files(join(ROOT, dir))).flatMap((path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line, i) =>
      /(?:oxlint|eslint)-disable/.test(line) && !/ -- \S/.test(line)
        ? [`${relative(ROOT, path)}:${i + 1}`]
        : [],
    ),
);

if (bare.length) {
  console.error(
    [
      "A lint rule is turned off without a reason:",
      ...bare.map((at) => `  ${at}`),
      "Fix the code so the rule passes. If the rule is wrong in that place, end the directive with ` -- ` and why.",
    ].join("\n"),
  );
  process.exit(1);
}
