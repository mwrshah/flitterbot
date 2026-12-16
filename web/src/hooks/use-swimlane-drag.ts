import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
import { type SwimlaneMove, swimlaneGap, swimlaneSiblings } from "@/lib/swimlane-ordering";
import type { SwimlaneSummary } from "@/lib/types";

function rowAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-swimlane-id]") : null;
}

function startDrag(
  list: HTMLElement,
  source: HTMLElement,
  link: HTMLAnchorElement,
  start: PointerEvent,
  ids: string[],
) {
  const doc = list.ownerDocument;
  const rect = link.getBoundingClientRect();
  const preview = link.cloneNode(true) as HTMLAnchorElement;
  preview.removeAttribute("id");
  preview.removeAttribute("href");
  preview.removeAttribute("data-search-key");
  preview.inert = true;
  preview.classList.add("swimlane-drag-preview");
  preview.style.width = `${rect.width}px`;
  preview.style.left = `${rect.left - start.clientX}px`;
  preview.style.top = `${rect.top - start.clientY}px`;
  doc.body.append(preview);
  const slot = preview.querySelector("[data-row-slot]");
  const allowed = new Set(ids);
  const blocked: HTMLElement[] = [];
  const slots: (Element | null)[] = [];
  for (const row of list.querySelectorAll<HTMLElement>("[data-swimlane-id]")) {
    if (allowed.has(row.dataset.swimlaneId ?? "")) slots.push(row.querySelector("[data-row-slot]"));
    else {
      row.dataset.dropBlocked = "true";
      blocked.push(row);
    }
  }
  source.dataset.dragging = "true";
  list.setPointerCapture(start.pointerId);
  const gap = swimlaneGap(ids, source.dataset.swimlaneId!);
  let marker: HTMLElement | null = null;
  let frame = 0;
  const bounds = list.getBoundingClientRect();

  function update(event: PointerEvent) {
    cancelAnimationFrame(frame);
    const { clientX: x, clientY: y } = event;
    const row = rowAt(doc.elementFromPoint(x, y));
    preview.style.translate = `${x}px ${y}px`;
    if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
      const speed = Math.max(0, y - bounds.bottom + 28) - Math.max(0, bounds.top + 28 - y);
      if (speed)
        frame = requestAnimationFrame(() => {
          const previous = list.scrollTop;
          list.scrollTop += speed / 2;
          if (list.scrollTop !== previous) update(event);
        });
    }
    const previous = gap.position;
    if (!row || !gap.over(row.dataset.swimlaneId ?? "")) return null;
    if (previous !== gap.position) {
      const target = slots[gap.position];
      if (slot && target)
        slot.replaceChildren(...Array.from(target.children, (child) => child.cloneNode(true)));
      if (marker) delete marker.dataset.gap;
      marker = row;
      row.dataset.gap = gap.position < previous ? "before" : "after";
    }
    return gap.move;
  }

  return {
    update,
    finish() {
      cancelAnimationFrame(frame);
      if (marker) delete marker.dataset.gap;
      preview.remove();
      for (const row of blocked) delete row.dataset.dropBlocked;
      delete source.dataset.dragging;
      if (list.hasPointerCapture(start.pointerId)) list.releasePointerCapture(start.pointerId);
    },
  };
}

export function useSwimlaneDrag(
  lanes: readonly SwimlaneSummary[],
  disabled: boolean,
  move: (variables: SwimlaneMove) => void,
) {
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (disabled || !event.isPrimary || event.button !== 0 || event.pointerType === "touch") return;
    if (!(event.target instanceof Element) || event.target.closest("button,input")) return;
    const source = rowAt(event.target);
    const link = source?.querySelector<HTMLAnchorElement>("a[data-search-key]");
    const id = source?.dataset.swimlaneId;
    if (!source || !link || !id) return;

    cancel.current?.();
    const list = event.currentTarget;
    const start = event.nativeEvent;
    const controller = new AbortController();
    const { signal } = controller;
    let drag: ReturnType<typeof startDrag> | undefined;
    function finish() {
      controller.abort();
      drag?.finish();
      cancel.current = null;
    }
    cancel.current = finish;
    window.addEventListener(
      "pointermove",
      (pointer) => {
        if (pointer.pointerId !== start.pointerId) return;
        if (!drag) {
          if (Math.hypot(pointer.clientX - start.clientX, pointer.clientY - start.clientY) < 5)
            return;
          const ids = swimlaneSiblings(lanes, id);
          if (ids.length < 2) return finish();
          drag = startDrag(list, source, link, start, ids);
        }
        drag.update(pointer);
      },
      { signal },
    );
    window.addEventListener(
      "pointerup",
      (pointer) => {
        if (pointer.pointerId !== start.pointerId) return;
        const target = drag?.update(pointer);
        finish();
        if (target) move(target);
      },
      { signal },
    );
    window.addEventListener(
      "keydown",
      (key) => {
        if (key.key === "Escape") finish();
      },
      { signal },
    );
    window.addEventListener("pointercancel", finish, { signal });
    window.addEventListener("blur", finish, { signal });
  }
  return { onPointerDown };
}
