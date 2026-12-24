import path from "node:path";

/**
 * Where local data lives: the imported `lidar/`, and in development the
 * `changesets/` saved without a Blob store. `lidar/` is produced by
 * `scripts/import-lidar.mjs` and gitignored.
 *
 * `data/` under the working directory by default. `BUILDING_DATA_DIR` points
 * somewhere else, which is what a git worktree needs: the import is tens of
 * megabytes and belongs to the checkout, not to the branch. Symlinking the
 * directory into the tree looks like the obvious alternative and is not one —
 * Tailwind's source scan follows it, computes a project-relative path to a
 * target above the project root, and Turbopack fails the whole build with
 * `FileSystemPath("").join("../../../data") leaves the filesystem root`.
 *
 * Server-side only: nothing here is reachable from the browser bundle.
 */
export function localDataDir(): string {
  return process.env.BUILDING_DATA_DIR ?? path.join(process.cwd(), "data");
}

/** The file holding one imported laser tile, with its own extension. */
export function localTilePath(
  tile: { z: number; x: number; y: number },
  extension: string,
): string {
  return path.join(
    localDataDir(),
    "lidar",
    String(tile.z),
    String(tile.x),
    `${tile.y}${extension}`,
  );
}
