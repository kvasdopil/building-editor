import type { FeatureCollection } from "geojson";
import { tagsOf } from "../buildings";
import { OsmBuildingLookup } from "./building-lookup";
import type { ChangesetPlan } from "./changeset";
import { CHANGESET_TAG_MAX_LENGTH, changesetTagLength } from "./changeset-tags";

export function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

interface StreetAddresses {
  street: string;
  houseNumbers: string[];
}

/** Tags of the tagged nodes on a building's boundary, or on one of its member ways. */
function boundaryNodeTags(way: unknown): Record<string, string>[] {
  if (typeof way !== "object" || way === null || !("node_tags" in way)) return [];
  const tagged = way.node_tags;
  if (typeof tagged !== "object" || tagged === null) return [];
  return Object.values(tagged).map((tags: unknown) => tagsOf({ tags }));
}

/** Street addresses of the parent buildings touched by modify entries. */
function modifiedBuildingAddresses(
  plan: ChangesetPlan,
  displayed: FeatureCollection,
): StreetAddresses[] {
  const lookup = new OsmBuildingLookup(displayed);
  const buildings = new Map(
    plan.entries
      .filter((entry) => entry.action === "modify")
      .flatMap((entry) => {
        const selection = lookup.select(entry.ref.split("#")[0]);
        return selection ? [[selection.building.id, selection.building] as const] : [];
      }),
  );
  const byStreet = new Map<string, Set<string>>();
  for (const building of buildings.values()) {
    const { properties } = building;
    const members: unknown[] = Array.isArray(properties.member_ways) ? properties.member_ways : [];
    for (const tags of [
      tagsOf(properties),
      ...[properties, ...members].flatMap(boundaryNodeTags),
    ]) {
      const street = tags["addr:street"]?.trim();
      if (!street) continue;
      const numbers = byStreet.get(street) ?? new Set<string>();
      const houseNumber = tags["addr:housenumber"]?.trim();
      if (houseNumber) numbers.add(houseNumber);
      byStreet.set(street, numbers);
    }
  }
  return [...byStreet]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([street, numbers]) => ({
      street,
      houseNumbers: [...numbers].sort((first, second) =>
        first.localeCompare(second, undefined, { numeric: true }),
      ),
    }));
}

/** One street with at most `limit` house numbers, and "…" when some are left out. */
function streetLine({ street, houseNumbers }: StreetAddresses, limit: number): string {
  if (houseNumbers.length === 0) return street;
  if (houseNumbers.length <= limit) return `${street} ${houseNumbers.join(", ")}`;
  return `${street} ${[...houseNumbers.slice(0, limit), "…"].join(", ")}`;
}

/**
 * The address lines above the change summary, shortened until the whole comment
 * fits in a changeset tag. Every street is worth more than every number on one
 * street, so house numbers go first, evenly from the longest lists, and whole
 * streets only once no numbers are left.
 */
function withAddresses(streets: StreetAddresses[], summary: string): string {
  const fits = (lines: string[]) =>
    changesetTagLength([...lines, summary].join("\n")) <= CHANGESET_TAG_MAX_LENGTH;
  const longest = Math.max(0, ...streets.map(({ houseNumbers }) => houseNumbers.length));
  for (let limit = longest; limit >= 0; limit--) {
    const lines = streets.map((address) => streetLine(address, limit));
    if (fits(lines)) return [...lines, summary].join("\n");
  }
  for (let kept = streets.length - 1; kept >= 0; kept--) {
    const left = pluralize(streets.length - kept, kept > 0 ? "more street" : "street");
    const lines = [
      ...streets.slice(0, kept).map((address) => streetLine(address, 0)),
      kept > 0 ? `… and ${left}` : left,
    ];
    if (fits(lines)) return [...lines, summary].join("\n");
  }
  return summary;
}

/**
 * A default multiline comment that says where and what changed, never longer
 * than OSM allows.
 */
export function suggestComment(plan: ChangesetPlan, displayed: FeatureCollection): string {
  const created = plan.entries.filter((entry) => entry.action === "create").length;
  const modified = plan.entries.filter((entry) => entry.action === "modify").length;
  const keys = [
    ...new Set(
      plan.entries
        .filter((entry) => entry.action === "modify")
        .flatMap((entry) => entry.tagChanges.map((change) => change.key)),
    ),
  ].sort();
  const parts: string[] = [];
  if (created > 0) parts.push(`Add ${pluralize(created, "building part")}`);
  if (modified > 0) {
    const tags = keys.slice(0, 3).join(", ");
    // A tag key may itself be 255 characters long, so naming keys can be too much.
    const named = `Update ${tags} on ${pluralize(modified, "building")}`;
    parts.push(
      keys.length > 0 &&
        changesetTagLength([...parts, named].join("\n")) <= CHANGESET_TAG_MAX_LENGTH
        ? named
        : `Update ${pluralize(modified, "building")}`,
    );
  }
  if (parts.length === 0) return "";
  return withAddresses(modifiedBuildingAddresses(plan, displayed), parts.join("\n"));
}
