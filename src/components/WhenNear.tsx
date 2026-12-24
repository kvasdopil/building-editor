"use client";

import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

/** How far outside the visible part a block is already there, so scrolling does not show gaps. */
const MARGIN_PX = 800;

/**
 * One block of a long list, a list itself with `<li>`s for children, built only
 * while it is near the visible part of its scroller. Elsewhere it is an empty box
 * as tall as the block was, or as `estimatedHeight` before it was ever built, so
 * the scroll bar stays true.
 */
export function WhenNear({
  scroller,
  estimatedHeight,
  contents,
  always,
  children,
}: {
  scroller: RefObject<HTMLElement | null>;
  estimatedHeight: number;
  /** Names what the block holds: a height measured with other contents is not used. */
  contents: string;
  /** Built wherever the list is scrolled to, for the ends the keyboard enters it by. */
  always: boolean;
  children: () => ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  const [near, setNear] = useState(false);
  const [measured, setMeasured] = useState<{ height: number; contents: string } | null>(null);
  const built = near || always;
  const emptyHeight = measured?.contents === contents ? measured.height : estimatedHeight;

  useEffect(() => {
    const block = ref.current;
    if (!block) return;
    const observer = new IntersectionObserver(
      (seen) => {
        const latest = seen.at(-1);
        if (!latest) return;
        // Taking away what has the keyboard's focus would send it back to the page.
        if (!latest.isIntersecting && block.contains(document.activeElement)) return;
        // Only a built block has a height worth keeping.
        if (!latest.isIntersecting && block.childElementCount > 0)
          setMeasured({ height: latest.boundingClientRect.height, contents });
        setNear(latest.isIntersecting);
      },
      { root: scroller.current, rootMargin: `${MARGIN_PX}px 0px` },
    );
    observer.observe(block);
    return () => observer.disconnect();
  }, [contents, scroller]);

  return (
    <ul ref={ref} style={built ? undefined : { height: emptyHeight }}>
      {built && children()}
    </ul>
  );
}
