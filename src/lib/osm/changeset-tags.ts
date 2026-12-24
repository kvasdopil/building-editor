import { issue, type Issue } from "./issues";

/**
 * Longest value OSM stores in a changeset tag. Its `ChangesetTag` model counts
 * characters (code points, so an emoji is one), newlines included, and refuses
 * the whole changeset when one value is over.
 */
export const CHANGESET_TAG_MAX_LENGTH = 255;

/**
 * Shortest changeset comment worth having. Long enough that "ok" or a stray
 * keystroke does not pass as a description of what changed.
 */
const COMMENT_MIN_LENGTH = 5;

/** The length OSM will count: trimmed, and each line break sent as one character. */
export function changesetTagLength(value: string): number {
  return Array.from(value.trim().replace(/\r\n/g, "\n")).length;
}

function tooLong(name: string, value: string): string | null {
  const length = changesetTagLength(value);
  return length > CHANGESET_TAG_MAX_LENGTH
    ? `The ${name} is ${length} characters long; OpenStreetMap allows ${CHANGESET_TAG_MAX_LENGTH}. Shorten it by ${length - CHANGESET_TAG_MAX_LENGTH}.`
    : null;
}

/**
 * What is wrong with the comment and the source, kept apart from
 * `validateChangeset` because they are the only findings that change while
 * somebody types. Folding them in would mean re-running boolean geometry over
 * every part on each keystroke.
 *
 * Shared by both review dialogs and the upload route, so they cannot disagree.
 */
export function changesetTagProblems(input: { comment: string; source?: string }): {
  comment: string | null;
  source: string | null;
} {
  return {
    comment:
      changesetTagLength(input.comment) < COMMENT_MIN_LENGTH
        ? `A changeset needs a comment of at least ${COMMENT_MIN_LENGTH} characters saying what changed.`
        : tooLong("changeset comment", input.comment),
    source: tooLong("source", input.source ?? ""),
  };
}

/** The same problems as findings for the review's list of checks. */
export function changesetTagIssues(input: { comment: string; source?: string }): Issue[] {
  const problems = changesetTagProblems(input);
  const issues: Issue[] = [];
  if (problems.comment) {
    const check =
      changesetTagLength(input.comment) > CHANGESET_TAG_MAX_LENGTH
        ? "changeset-comment-too-long"
        : "changeset-comment-missing";
    issues.push(issue("error", check, problems.comment, []));
  }
  if (problems.source) {
    issues.push(issue("error", "changeset-source-too-long", problems.source, []));
  }
  return issues;
}
