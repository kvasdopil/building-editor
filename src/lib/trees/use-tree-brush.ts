import { useEffect, useRef, type RefObject } from "react";
import type { Map as MaplibreMap } from "maplibre-gl";
import type { TreeBrushMode, TreeBrushResult, TreeMode } from "./tree-mode";

/** What one stroke of the brush did, for the caller to report. */
export type BrushStroke = TreeBrushResult;

/**
 * The tree brush: while `active`, dragging over the map accepts every shown
 * proposal the circle passes over, as the kind of tree `mode` names if it names
 * one, and holding Alt takes accepted ones back.
 * Dragging no longer pans while it is on; the wheel still zooms.
 *
 * Returns a ref for the element that shows the circle. It is moved here, on
 * every pointer event, rather than through React state.
 */
export function useTreeBrush(
  mapRef: RefObject<MaplibreMap | null>,
  treeModeRef: RefObject<TreeMode | null>,
  active: boolean,
  radius: number,
  mode: TreeBrushMode,
  onStroke: (stroke: BrushStroke) => void,
): RefObject<HTMLDivElement | null> {
  const circleRef = useRef<HTMLDivElement | null>(null);
  const radiusRef = useRef(radius);
  const modeRef = useRef(mode);
  const onStrokeRef = useRef(onStroke);
  useEffect(() => {
    radiusRef.current = radius;
    modeRef.current = mode;
    onStrokeRef.current = onStroke;
  }, [radius, mode, onStroke]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !active) return;
    const canvas = map.getCanvas();
    let stroke: (BrushStroke & { pointerId: number; x: number; y: number }) | undefined;

    const place = (event: PointerEvent) => {
      const circle = circleRef.current;
      if (!circle) return;
      const size = radiusRef.current * 2;
      circle.style.display = "block";
      circle.style.width = `${size}px`;
      circle.style.height = `${size}px`;
      circle.style.transform = `translate(${event.offsetX - size / 2}px, ${event.offsetY - size / 2}px)`;
    };

    const paint = (points: { x: number; y: number }[], erase: boolean) => {
      if (!stroke) return;
      const changed = treeModeRef.current?.brush(
        points,
        radiusRef.current,
        erase ? "erase" : modeRef.current,
      );
      if (!changed) return;
      stroke.accepted += changed.accepted;
      stroke.returned += changed.returned;
      stroke.retyped += changed.retyped;
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      stroke = {
        pointerId: event.pointerId,
        x: event.offsetX,
        y: event.offsetY,
        accepted: 0,
        returned: 0,
        retyped: 0,
      };
      canvas.setPointerCapture(event.pointerId);
      paint([{ x: event.offsetX, y: event.offsetY }], event.altKey);
    };

    const onPointerMove = (event: PointerEvent) => {
      place(event);
      if (!stroke || event.pointerId !== stroke.pointerId) return;
      // A fast drag skips pixels, so fill the gap since the last event.
      const dx = event.offsetX - stroke.x;
      const dy = event.offsetY - stroke.y;
      const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / Math.max(4, radiusRef.current / 2)));
      const { x, y } = stroke;
      paint(
        Array.from({ length: steps }, (_, index) => ({
          x: x + (dx * (index + 1)) / steps,
          y: y + (dy * (index + 1)) / steps,
        })),
        event.altKey,
      );
      stroke.x = event.offsetX;
      stroke.y = event.offsetY;
    };

    /** Store and report what the stroke changed, however it ended. */
    const settle = () => {
      if (!stroke) return;
      const { accepted, returned, retyped } = stroke;
      stroke = undefined;
      if (accepted + returned + retyped === 0) return;
      treeModeRef.current?.saveAccepted();
      onStrokeRef.current({ accepted, returned, retyped });
    };

    const finish = (event: PointerEvent) => {
      if (!stroke || event.pointerId !== stroke.pointerId) return;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      settle();
    };

    const hide = () => {
      if (circleRef.current) circleRef.current.style.display = "none";
    };

    map.dragPan.disable();
    canvas.style.cursor = "crosshair";
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", finish);
    canvas.addEventListener("pointercancel", finish);
    canvas.addEventListener("pointerleave", hide);
    return () => {
      // The brush can be put away mid-stroke, by a mode change for one.
      settle();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", finish);
      canvas.removeEventListener("pointercancel", finish);
      canvas.removeEventListener("pointerleave", hide);
      map.dragPan.enable();
      canvas.style.cursor = "";
      hide();
    };
  }, [active, mapRef, treeModeRef]);

  return circleRef;
}
