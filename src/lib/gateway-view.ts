import { alignmentInfo } from "./scene-ground";
import { Vector3 } from "three";
import type { Analysis } from "./gateway-analysis";
import type { GatewayOperation } from "./gateway-edits";
import { building, objectSchema, operations, revision } from "./gateway-schema";
import { comparisonGeometry, comparisonReturns } from "./gateway-view-geometry";
import { colours, metresPerPixel, panelLayout, rasterComparison } from "./gateway-view-raster";
import { boundsCenter, elementBounds } from "./geometry";
import { initializeHippedRoofGeometry } from "./roofs";

const views = {
  top: { bearingDeg: 0, elevationDeg: 90 },
  north: { bearingDeg: 0, elevationDeg: 35 },
  east: { bearingDeg: 90, elevationDeg: 35 },
  south: { bearingDeg: 180, elevationDeg: 35 },
  west: { bearingDeg: 270, elevationDeg: 35 },
} as const;

type View = keyof typeof views;
const defaultViews: View[] = ["top", "north", "east", "south", "west"];

export interface ComparisonViewInput {
  building: string;
  revision?: string;
  operations?: GatewayOperation[];
  views?: View[];
}

export const renderComparisonSchema = objectSchema(
  {
    building,
    revision,
    operations,
    views: {
      type: "array",
      items: { enum: defaultViews },
      minItems: 1,
      maxItems: defaultViews.length,
      uniqueItems: true,
      default: defaultViews,
      description: "North-up plan and oblique views from the four cardinal directions.",
    },
  },
  ["building"],
);

function isView(value: unknown): value is View {
  return typeof value === "string" && Object.hasOwn(views, value);
}

export async function renderComparison(context: Analysis, input: ComparisonViewInput) {
  const names = input.views === undefined ? defaultViews : input.views;
  if (
    !Array.isArray(names) ||
    !names.length ||
    names.length > defaultViews.length ||
    !names.every(isView) ||
    new Set(names).size !== names.length
  ) {
    throw Error("Choose distinct comparison views from top, north, east, south and west.");
  }
  const { reference, model, cloud, revision, refs, signal } = context;
  signal.throwIfAborted();
  const skeletonReady = await initializeHippedRoofGeometry();
  signal.throwIfAborted();
  const origin = boundsCenter(elementBounds(reference.building));
  const geometry = comparisonGeometry(model, origin);
  const grid = context.grid(reference.building.polygons);
  const groundZ = grid?.ground ?? cloud.groundZ;
  const survey = comparisonReturns(reference.building, cloud, origin, groundZ, signal);
  const bounds = geometry.bounds.clone().union(survey.bounds);
  const centre = bounds.getCenter(new Vector3());
  const scale = metresPerPixel(bounds, Object.values(views));
  const heights = survey.total
    ? { lowM: survey.bounds.min.y, highM: survey.bounds.max.y }
    : { lowM: 0, highM: 0 };
  const images = [];
  for (const [i, name] of names.entries()) {
    // Let the browser handle input and cancellation between views.
    if (i > 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    signal.throwIfAborted();
    const camera = views[name];
    const image = rasterComparison(camera, {
      ...geometry,
      points: survey.positions,
      centre,
      scale,
      spacing: cloud.spacing,
      heights,
    });
    images.push({ name, ...camera, metresPerPixel: scale, ...image });
  }
  return {
    building: model.building.id,
    revision,
    refs,
    survey: cloud.source,
    groundZ,
    ...alignmentInfo(cloud),
    skeletonReady,
    frame: {
      origin,
      centreM: { east: centre.x, north: -centre.z, height: centre.y },
      projection: "orthographic",
    },
    evidence: {
      returns: survey.total,
      displayedReturns: survey.positions.length,
      outsideOutlineMarginM: survey.marginM,
    },
    legend: {
      panels: panelLayout,
      lidar: { ...heights, ...colours.points, unit: "metres above ground" },
      overlay: {
        ...colours.overlay,
        explanation:
          "Cyan returns are visible at or in front of the model surface. Purple returns are behind the model in this view.",
      },
    },
    views: images,
  };
}
