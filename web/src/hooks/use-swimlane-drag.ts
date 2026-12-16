import { type DragEvent, useRef } from "react";
import { type SwimlaneMove, swimlaneGap, swimlaneSiblings } from "@/lib/swimlane-ordering";
import type { SwimlaneSummary } from "@/lib/types";

function rowAt(target: EventTarget) {
  return target instanceof Element ? target.closest<HTMLAnchorElement>("a[data-search-key]") : null;
}

export function useSwimlaneDrag(
  lanes: readonly SwimlaneSummary[],
  disabled: boolean,
  move: (variables: SwimlaneMove) => void,
) {
  const drag = useRef<{
    source: HTMLAnchorElement;
    gap: ReturnType<typeof swimlaneGap>;
    marker: HTMLAnchorElement | null;
  } | null>(null);

  function finish() {
    const current = drag.current;
    if (!current) return;
    if (current.marker) delete current.marker.dataset.gap;
    delete current.source.dataset.dragging;
    drag.current = null;
  }

  function preview(event: DragEvent) {
    const current = drag.current;
    const row = rowAt(event.target);
    if (!current || !row || disabled) return;
    const previous = current.gap.position;
    if (!current.gap.over(row.dataset.searchKey ?? "")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (previous === current.gap.position) return;
    if (current.marker) delete current.marker.dataset.gap;
    current.marker = row;
    row.dataset.gap = current.gap.position < previous ? "before" : "after";
  }

  return {
    onDragStart(event: DragEvent) {
      const source = rowAt(event.target);
      const id = source?.dataset.searchKey;
      if (!source || !id) return;
      const ids = swimlaneSiblings(lanes, id);
      if (disabled || ids.length < 2 || source.querySelector("input")) {
        event.preventDefault();
        return;
      }
      drag.current = { source, gap: swimlaneGap(ids, id), marker: null };
      source.dataset.dragging = "preview";
      const rect = source.getBoundingClientRect();
      event.dataTransfer.clearData();
      event.dataTransfer.setData("application/x-flitterbot-swimlane", id);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setDragImage(source, event.clientX - rect.left, event.clientY - rect.top);
      requestAnimationFrame(() => {
        if (drag.current?.source === source) source.dataset.dragging = "gap";
      });
    },
    onDragEnter: preview,
    onDragOver: preview,
    onDragEnd: finish,
    onDrop(event: DragEvent) {
      const current = drag.current;
      if (!current) return;
      event.preventDefault();
      const row = rowAt(event.target);
      const target =
        row && (row === current.source || row === current.marker) ? current.gap.move : null;
      finish();
      if (target && !disabled) move(target);
    },
  };
}
