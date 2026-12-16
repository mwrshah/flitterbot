import { type DragEvent, useCallback, useEffect, useRef } from "react";
import { type SwimlaneMove, swimlaneGap, swimlaneSiblings } from "@/lib/swimlane-ordering";
import type { SwimlaneSummary } from "@/lib/types";

function rowAt(target: EventTarget) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-swimlane-id]") : null;
}

function showDragPreview(source: HTMLAnchorElement, event: DragEvent, slots: (Element | null)[]) {
  const doc = source.ownerDocument;
  const rect = source.getBoundingClientRect();
  const preview = source.cloneNode(true) as HTMLAnchorElement;
  preview.removeAttribute("id");
  preview.removeAttribute("href");
  preview.removeAttribute("data-search-key");
  preview.inert = true;
  preview.classList.add("swimlane-drag-preview");
  preview.style.width = `${rect.width}px`;
  preview.style.left = `${rect.left - event.clientX}px`;
  preview.style.top = `${rect.top - event.clientY}px`;
  function follow({ clientX, clientY }: MouseEvent) {
    preview.style.translate = `${clientX}px ${clientY}px`;
  }
  follow(event.nativeEvent);
  doc.body.append(preview);
  doc.addEventListener("dragover", follow, true);
  const blank = doc.createElement("canvas");
  blank.width = blank.height = 1;
  event.dataTransfer.setDragImage(blank, 0, 0);
  const slot = preview.querySelector("[data-row-slot]");
  return {
    showSlot(index: number) {
      const target = slots[index];
      if (slot && target)
        slot.replaceChildren(...Array.from(target.children, (child) => child.cloneNode(true)));
    },
    remove() {
      doc.removeEventListener("dragover", follow, true);
      preview.remove();
    },
  };
}

export function useSwimlaneDrag(
  lanes: readonly SwimlaneSummary[],
  disabled: boolean,
  move: (variables: SwimlaneMove) => void,
) {
  const drag = useRef<{
    source: HTMLElement;
    gap: ReturnType<typeof swimlaneGap>;
    marker: HTMLElement | null;
    blocked: HTMLElement[];
    preview: ReturnType<typeof showDragPreview>;
  } | null>(null);

  const finish = useCallback(() => {
    const current = drag.current;
    if (!current) return;
    if (current.marker) delete current.marker.dataset.gap;
    current.preview.remove();
    for (const row of current.blocked) delete row.dataset.dropBlocked;
    delete current.source.dataset.dragging;
    drag.current = null;
  }, []);

  useEffect(() => finish, [finish]);

  function preview(event: DragEvent) {
    const current = drag.current;
    const row = rowAt(event.target);
    if (!current || !row || disabled) return;
    const previous = current.gap.position;
    if (!current.gap.over(row.dataset.swimlaneId ?? "")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (previous === current.gap.position) return;
    current.preview.showSlot(current.gap.position);
    if (current.marker) delete current.marker.dataset.gap;
    current.marker = row;
    row.dataset.gap = current.gap.position < previous ? "before" : "after";
  }

  return {
    onDragStart(event: DragEvent) {
      const source = rowAt(event.target);
      const id = source?.dataset.swimlaneId;
      if (!source || !id) return;
      const link = source.querySelector<HTMLAnchorElement>("a[data-search-key]");
      const ids = swimlaneSiblings(lanes, id);
      if (!link || disabled || ids.length < 2 || source.querySelector("input")) {
        event.preventDefault();
        return;
      }
      const allowed = new Set(ids);
      const blocked: HTMLElement[] = [];
      const slots: (Element | null)[] = [];
      for (const row of event.currentTarget.querySelectorAll<HTMLElement>("[data-swimlane-id]")) {
        if (allowed.has(row.dataset.swimlaneId ?? "")) {
          slots.push(row.querySelector("[data-row-slot]"));
        } else {
          row.dataset.dropBlocked = "true";
          blocked.push(row);
        }
      }
      event.dataTransfer.setData("application/x-flitterbot-swimlane", id);
      event.dataTransfer.effectAllowed = "move";
      drag.current = {
        source,
        gap: swimlaneGap(ids, id),
        marker: null,
        blocked,
        preview: showDragPreview(link, event, slots),
      };
      source.dataset.dragging = "true";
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
