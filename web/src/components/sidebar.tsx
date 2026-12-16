import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronDownIcon, ChevronUpIcon, PinIcon, PinOffIcon, PlusIcon } from "lucide-react";
import {
  type MouseEvent,
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import logoBlack from "@/assets/flitterbot_logo_black_small.png";
import logoWhite from "@/assets/flitterbot_logo_white_small.png";
import { ShortcutHint } from "@/components/common/kbd";
import { Tooltip } from "@/components/common/tooltip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useModifierLabel } from "@/hooks/platform";
import { useCreateSwimlane } from "@/hooks/use-create-swimlane";
import { useLastSwimlanePath } from "@/hooks/use-last-swimlane-path";
import { useReopenSwimlane } from "@/hooks/use-reopen-swimlane";
import { useWhyDidYouRender } from "@/hooks/use-why-did-you-render";
import { sessionSearchQueryOptions, statusQueryOptions } from "@/lib/queries";
import { useShortcutBindingLabel, useShortcuts } from "@/lib/shortcuts";
import { projectSidebarRows } from "@/lib/sidebar-search";
import { groupSwimlanes, projectRelativeMove, swimlaneOrderGroup } from "@/lib/swimlane-ordering";
import { getSwimlaneRecoveryKind, type SwimlaneRecoveryKind } from "@/lib/swimlane-recovery";
import { getSwimlaneShortcutTargets } from "@/lib/swimlane-route-targets";
import { handleTextInputKeyDown } from "@/lib/text-input";
import type { SwimlaneStatus, SwimlaneSummary } from "@/lib/types";
import { getStreamSlotShortcutActionId } from "../../../src/shortcuts/catalog.ts";

function piStatusDotClass(status: SwimlaneStatus | undefined): string {
  switch (status) {
    case "active":
      return "bg-status-active";
    case "waiting_for_sessions":
      return "bg-status-supervising";
    case "waiting_for_user":
      return "bg-status-waiting";
    case "crashed":
      return "bg-status-crashed";
    default:
      return "bg-status-ended";
  }
}

function NavItem({
  to,
  label,
  icon,
  shortcutHint,
}: {
  to: string;
  label: string;
  icon: React.ReactNode;
  shortcutHint?: string;
}) {
  useWhyDidYouRender?.("NavItem", { to, label, icon, shortcutHint });
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const active = pathname === to;

  return (
    <Link
      to={to}
      className={cn(
        "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors",
        active
          ? "bg-background-selected text-text"
          : "text-text-muted hover:bg-background-hover hover:text-text",
      )}
    >
      <span className="shrink-0 size-4 flex items-center justify-center">{icon}</span>
      <span className="truncate">{label}</span>
      {shortcutHint && <ShortcutHint label={shortcutHint} className="ml-auto" />}
    </Link>
  );
}

function SwimlaneContextMenu({
  name,
  pinned,
  disabled,
  onTogglePinned,
  onRename,
  onReopen,
  reopenLabel = "Reopen",
  onClose,
  renderTrigger,
}: {
  name: string;
  pinned?: boolean;
  disabled: boolean;
  onTogglePinned?: () => void;
  onRename?: (name: string) => void;
  onReopen?: () => void;
  reopenLabel?: "Reopen" | "Recover";
  onClose?: () => void;
  renderTrigger: (label: ReactNode) => ReactElement;
}) {
  useWhyDidYouRender?.("SwimlaneContextMenu", {});
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  const focusSettledRef = useRef(false);

  useEffect(() => {
    if (!editing) return;
    focusSettledRef.current = false;
    const raf = requestAnimationFrame(() => {
      const input = inputRef.current;
      input?.focus();
      input?.setSelectionRange(0, input.value.length, "backward");
      if (input) input.scrollLeft = 0;
      focusSettledRef.current = true;
    });
    return () => cancelAnimationFrame(raf);
  }, [editing]);

  const commit = () => {
    if (!focusSettledRef.current) return;
    setEditing(false);
    const trimmed = value.trim();
    if (trimmed && trimmed !== name) {
      onRename?.(trimmed);
    } else {
      setValue(name);
    }
  };

  const label = editing ? (
    <input
      ref={inputRef}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.key === "Process") return;
        if (handleTextInputKeyDown(e)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          inputRef.current?.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setValue(name);
          setEditing(false);
        }
      }}
      onClick={(e) => e.preventDefault()}
      className="min-w-0 flex-1 select-text border-0 bg-transparent outline-none shadow-[inset_0_-1px_0_var(--border)] focus:shadow-[inset_0_-1px_0_var(--border-pop)]"
    />
  ) : (
    <span className="truncate flex-1">{name}</span>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={renderTrigger(label)}
        onClick={(e) => {
          if (e.detail > 1) e.preventDefault();
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          if (!onRename) return;
          setValue(name);
          setEditing(true);
        }}
      />
      <ContextMenuContent data-sidebar-interaction>
        <ContextMenuItem
          disabled={!onRename}
          onClick={() => {
            setValue(name);
            setEditing(true);
          }}
        >
          Rename
        </ContextMenuItem>
        <ContextMenuItem disabled={disabled || !onTogglePinned} onClick={onTogglePinned}>
          {pinned ? "Unpin" : "Pin"}
        </ContextMenuItem>
        <ContextMenuItem disabled={disabled || !onReopen} onClick={onReopen}>
          {reopenLabel}
        </ContextMenuItem>
        <ContextMenuItem disabled={disabled || !onClose} onClick={onClose}>
          Close
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

type SidebarSwimlaneRow = {
  section: "open" | "closed";
  primary: boolean;
  name: string;
  swimlaneId: string;
  swimlane: SwimlaneSummary;
};

type PickerCursor = {
  originPath?: string;
  selectedKey?: string | null;
  selectedElement: HTMLElement | null;
  scrollFrame?: number;
};

const pickerSelectedRowClass =
  "data-[search-selected=true]:bg-background-hover data-[search-selected=true]:text-text";
const EMPTY_SESSION_MATCH_COUNTS = new Map<string, number>();

function getAdjacentPickerIndex(current: number, direction: 1 | -1, length: number): number {
  const next = current + direction;
  if (next < -1) return length - 1;
  if (next >= length) return -1;
  return next;
}

type PinSwimlane = (variables: { swimlaneId: string; pinned: boolean }) => void;
type RenameSwimlane = (variables: { swimlaneId: string; name: string }) => void;
type ReopenSwimlane = (variables: {
  swimlaneId: string;
  recoveryKind: SwimlaneRecoveryKind;
}) => void;
type CloseSwimlane = (swimlaneId: string) => void;

const SwimlaneRow = memo(function SwimlaneRow({
  row,
  active,
  shortcut,
  actionsDisabled,
  onLinkClick,
  pinSwimlane,
  renameSwimlane,
  reopenSwimlane,
  closeSwimlane,
}: {
  row: SidebarSwimlaneRow;
  active: boolean;
  shortcut?: number | null;
  actionsDisabled: boolean;
  onLinkClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  pinSwimlane: PinSwimlane;
  renameSwimlane: RenameSwimlane;
  reopenSwimlane: ReopenSwimlane;
  closeSwimlane: CloseSwimlane;
}) {
  useWhyDidYouRender?.("SwimlaneRow", {});
  const modifierLabel = useModifierLabel();
  const shortcutLabel = useShortcutBindingLabel(
    shortcut ? getStreamSlotShortcutActionId(shortcut) : undefined,
    { compact: true, altLabel: modifierLabel },
  );
  const swimlane = row.swimlane;
  const pinned = !row.primary && swimlane.pinned;
  const recoveryKind = getSwimlaneRecoveryKind(swimlane);
  const onReopen = recoveryKind
    ? () => reopenSwimlane({ swimlaneId: swimlane.id, recoveryKind })
    : undefined;
  const menuProps = {
    name: swimlane.name,
    pinned,
    disabled: actionsDisabled,
    onTogglePinned: row.primary
      ? undefined
      : () => pinSwimlane({ swimlaneId: swimlane.id, pinned: !pinned }),
    onRename: (name: string) => renameSwimlane({ swimlaneId: swimlane.id, name }),
    onReopen,
    reopenLabel: recoveryKind === "dead" ? ("Recover" as const) : ("Reopen" as const),
  };

  const swimlaneId = row.swimlaneId;
  if (row.section === "closed") {
    return (
      <SwimlaneContextMenu
        {...menuProps}
        renderTrigger={(label) => (
          <Link
            to="/$id"
            params={{ id: swimlaneId }}
            onClick={onLinkClick}
            data-search-key={row.swimlaneId}
            className={cn(
              "group flex items-center justify-between px-2 py-1.5 rounded-md text-sm transition-colors",
              pickerSelectedRowClass,
              active
                ? "bg-background-selected text-text"
                : "text-text-muted hover:bg-background-hover hover:text-text data-popup-open:bg-background-hover data-popup-open:text-text",
            )}
          >
            {label}
            {pinned && (
              <button
                type="button"
                aria-label="Unpin swimlane"
                className="group/pin ml-2 mr-0.5 flex size-3 shrink-0 items-center justify-center text-text-muted hover:text-text"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  pinSwimlane({ swimlaneId: swimlane.id, pinned: false });
                }}
              >
                <PinIcon className="size-3 group-hover/pin:hidden" />
                <PinOffIcon className="hidden size-3 group-hover/pin:block" />
              </button>
            )}
          </Link>
        )}
      />
    );
  }

  return (
    <SwimlaneContextMenu
      {...menuProps}
      onClose={row.primary ? undefined : () => closeSwimlane(swimlane.id)}
      renderTrigger={(label) => (
        <Link
          to="/$id"
          params={{ id: swimlaneId }}
          onClick={onLinkClick}
          data-search-key={row.swimlaneId}
          className={cn(
            "group flex items-center gap-2 px-2 py-1.5 rounded-md text-sm transition-colors",
            pickerSelectedRowClass,
            active
              ? "bg-background-selected text-text"
              : "text-text-muted hover:bg-background-hover hover:text-text data-popup-open:bg-background-hover data-popup-open:text-text",
          )}
        >
          <span
            className={cn(
              "shrink-0 size-2 rounded-full",
              row.primary
                ? swimlane.busy
                  ? "bg-status-active"
                  : "bg-status-ended"
                : piStatusDotClass(swimlane.status),
            )}
          />
          {label}
          {shortcutLabel && pinned ? (
            <span className="relative ml-2 shrink-0">
              <ShortcutHint
                label={shortcutLabel}
                variant="compact"
                className="group-hover:invisible group-focus-within:invisible"
              />
              <button
                type="button"
                aria-label="Unpin swimlane"
                className="group/pin absolute inset-0 m-auto inline-flex size-3 shrink-0 items-center justify-center text-text-muted opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 hover:text-text"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  pinSwimlane({ swimlaneId: swimlane.id, pinned: false });
                }}
              >
                <PinIcon className="size-3 group-hover/pin:hidden" />
                <PinOffIcon className="hidden size-3 group-hover/pin:block" />
              </button>
            </span>
          ) : (
            <>
              {shortcutLabel && (
                <ShortcutHint label={shortcutLabel} variant="compact" className="ml-2 shrink-0" />
              )}
              {pinned && (
                <button
                  type="button"
                  aria-label="Unpin swimlane"
                  className="group/pin ml-auto mr-0.5 inline-flex size-3 shrink-0 items-center justify-center text-text-muted hover:text-text"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    pinSwimlane({ swimlaneId: swimlane.id, pinned: false });
                  }}
                >
                  <PinIcon className="size-3 group-hover/pin:hidden" />
                  <PinOffIcon className="hidden size-3 group-hover/pin:block" />
                </button>
              )}
            </>
          )}
        </Link>
      )}
    />
  );
});

function CollapsibleSwimlaneSection({
  title,
  rows,
  separated,
  renderRow,
}: {
  title: string;
  rows: readonly SidebarSwimlaneRow[];
  separated: boolean;
  renderRow: (row: SidebarSwimlaneRow) => ReactNode;
}) {
  useWhyDidYouRender?.("CollapsibleSwimlaneSection", {});
  const [collapsed, setCollapsed] = useState(false);

  if (rows.length === 0) return null;

  return (
    <div className={separated ? "mt-6" : ""}>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((current) => !current)}
        className="group mb-1 flex w-full items-center text-left text-[10px] font-medium uppercase tracking-wider text-text-muted transition-colors hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-pop"
      >
        <span className="decoration-dotted underline-offset-2 group-hover:underline">{title}</span>
        {collapsed && <span className="ml-auto mr-1.5">+{rows.length}</span>}
      </button>
      {!collapsed && <div>{rows.map(renderRow)}</div>}
    </div>
  );
}

const SwimlaneRows = memo(function SwimlaneRows({
  openRows,
  closedRows,
  pinnedClosedRows,
  emptyQuery,
  currentSwimlaneId,
  swimlaneShortcuts,
  searching,
  actionsDisabled,
  onLinkClick,
  pinSwimlane,
  renameSwimlane,
  reopenSwimlane,
  closeSwimlane,
}: {
  openRows: readonly SidebarSwimlaneRow[];
  closedRows: readonly SidebarSwimlaneRow[];
  pinnedClosedRows: readonly SidebarSwimlaneRow[];
  emptyQuery?: string;
  currentSwimlaneId?: string;
  searching: boolean;
  swimlaneShortcuts: ReadonlyMap<string, number>;
  actionsDisabled: boolean;
  onLinkClick: (event: MouseEvent<HTMLAnchorElement>) => void;
  pinSwimlane: PinSwimlane;
  renameSwimlane: RenameSwimlane;
  reopenSwimlane: ReopenSwimlane;
  closeSwimlane: CloseSwimlane;
}) {
  useWhyDidYouRender?.("SwimlaneRows", {});
  const { apiClient } = getRouteApi("__root__").useRouteContext();
  const queryClient = useQueryClient();
  const move = useMutation({
    mutationFn: ({ swimlaneId, beforeId }: { swimlaneId: string; beforeId: string | null }) =>
      apiClient.moveSwimlane(swimlaneId, beforeId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["status"] }),
    onError: (error) => toast.error(`Failed to move swimlane: ${error.message}`),
  });
  const groups = groupSwimlanes(
    [...openRows, ...closedRows, ...pinnedClosedRows].flatMap((row) =>
      searching || row.primary || row.swimlane.userId === undefined ? [] : [row.swimlane],
    ),
  );

  const renderRow = (row: SidebarSwimlaneRow) => {
    const group = groups[swimlaneOrderGroup(row.swimlane)] ?? [];
    const index = group.findIndex((lane) => lane.id === row.swimlaneId);
    const moveButton = (direction: "up" | "down") => {
      const neighbor = group[index + (direction === "up" ? -1 : 1)];
      const Icon = direction === "up" ? ChevronUpIcon : ChevronDownIcon;
      return (
        <button
          type="button"
          aria-label={`Move ${row.name} ${direction}`}
          disabled={!neighbor}
          aria-disabled={actionsDisabled || move.isPending || !neighbor}
          className="flex size-6 items-center justify-center rounded text-text-muted hover:bg-background-hover hover:text-text disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-border-pop"
          onClick={() => {
            if (!neighbor || actionsDisabled || move.isPending) return;
            const target = projectRelativeMove(
              group.map(({ id }) => id),
              row.swimlaneId,
              neighbor.id,
            );
            if (target) move.mutate({ swimlaneId: row.swimlaneId, beforeId: target.beforeId });
          }}
        >
          <Icon className="size-4" />
        </button>
      );
    };
    return (
      <div key={row.swimlaneId} className="group/row flex items-center">
        <div className="min-w-0 flex-1">
          <SwimlaneRow
            row={row}
            active={currentSwimlaneId === row.swimlaneId}
            shortcut={swimlaneShortcuts.get(row.swimlaneId)}
            actionsDisabled={actionsDisabled || move.isPending}
            onLinkClick={onLinkClick}
            pinSwimlane={pinSwimlane}
            renameSwimlane={renameSwimlane}
            reopenSwimlane={reopenSwimlane}
            closeSwimlane={closeSwimlane}
          />
        </div>
        {index >= 0 && group.length > 1 && (
          <div className="flex shrink-0 group-hover/row:opacity-100 focus-within:opacity-100 [@media(hover:hover)]:opacity-0">
            {moveButton("up")}
            {moveButton("down")}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {openRows.length > 0 && <div>{openRows.map(renderRow)}</div>}

      <CollapsibleSwimlaneSection
        title="Recently closed"
        rows={closedRows}
        separated={openRows.length > 0}
        renderRow={renderRow}
      />

      <CollapsibleSwimlaneSection
        title="Pinned closed"
        rows={pinnedClosedRows}
        separated={openRows.length > 0 || closedRows.length > 0}
        renderRow={renderRow}
      />

      {emptyQuery && (
        <p className="ml-2 mt-2 text-[11px] text-text-muted">No swimlanes match “{emptyQuery}”.</p>
      )}
    </>
  );
});

const icons = {
  surface: (
    <svg viewBox="0 0 16 16" fill="currentColor" className="size-4">
      <path d="M2.5 3h11a1.5 1.25 0 0 1 0 2.5h-11a1.5 1.25 0 0 1 0-2.5ZM2.5 6.75h11a1.5 1.5 0 0 1 0 3h-11a1.5 1.5 0 0 1 0-3ZM2.5 11A1.5 1.5 0 0 0 1 12.5v.5h14v-.5a1.5 1.5 0 0 0-1.5-1.5h-11Z" />
    </svg>
  ),
};

function SidebarSwimlanes({ modifierLabel }: { modifierLabel: string }) {
  useWhyDidYouRender?.("SidebarSwimlanes", {});
  const rootApi = getRouteApi("__root__");
  const { apiClient } = rootApi.useRouteContext();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearchQuery(normalizedQuery), 150);
    return () => clearTimeout(id);
  }, [normalizedQuery]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const swimlaneListRef = useRef<HTMLDivElement>(null);
  const liveRegionRef = useRef<HTMLSpanElement>(null);
  const pickerCursorRef = useRef<PickerCursor>({ selectedElement: null });
  const currentSwimlaneId = useRouterState({
    select: (state) => state.matches.find((match) => match.routeId === "/$id")?.params.id,
  });
  const setPickerSelection = useCallback(
    (candidates: readonly SidebarSwimlaneRow[] = [], index = -1, deferDomUpdate = false) => {
      const cursor = pickerCursorRef.current;
      if (cursor.scrollFrame !== undefined) cancelAnimationFrame(cursor.scrollFrame);
      cursor.selectedElement?.removeAttribute("data-search-selected");
      cursor.scrollFrame = undefined;
      cursor.selectedElement = null;

      const candidate = candidates[index];
      cursor.selectedKey = index === -1 ? null : candidate?.swimlaneId;
      if (liveRegionRef.current) liveRegionRef.current.textContent = "";
      if (!candidate || deferDomUpdate) return;

      const element = swimlaneListRef.current?.querySelector<HTMLElement>(
        `[data-search-key="${CSS.escape(candidate.swimlaneId)}"]`,
      );
      if (!element) return;

      cursor.selectedElement = element;
      element.setAttribute("data-search-selected", "true");
      const frame = requestAnimationFrame(() => {
        element.scrollIntoView({ block: "nearest" });
        swimlaneListRef.current!.scrollLeft = 0;
        if (cursor.scrollFrame === frame) cursor.scrollFrame = undefined;
      });
      cursor.scrollFrame = frame;
      if (liveRegionRef.current) {
        liveRegionRef.current.textContent = `${candidate.name}, ${index + 1} of ${candidates.length}`;
      }
    },
    [],
  );
  const selectPickerIndex = useCallback(
    (candidates: readonly SidebarSwimlaneRow[], index: number, deferDomUpdate = false) => {
      const input = searchInputRef.current;
      input?.removeAttribute("data-search-selected");
      setPickerSelection(candidates, index, deferDomUpdate);
      if (index === -1) {
        const cursor = pickerCursorRef.current;
        input?.setAttribute("data-search-selected", "true");
        if (input) {
          const frame = requestAnimationFrame(() => {
            swimlaneListRef.current?.scrollTo({ top: 0 });
            if (cursor.scrollFrame === frame) cursor.scrollFrame = undefined;
          });
          cursor.scrollFrame = frame;
        }
        if (liveRegionRef.current) liveRegionRef.current.textContent = "Search swimlanes";
      }
    },
    [setPickerSelection],
  );
  const clearPickerCursor = useCallback(() => {
    setPickerSelection();
    searchInputRef.current?.removeAttribute("data-search-selected");
    pickerCursorRef.current.originPath = undefined;
  }, [setPickerSelection]);
  const resetSearch = useCallback(() => {
    setQuery("");
    clearPickerCursor();
    searchInputRef.current?.blur();
  }, [clearPickerCursor]);
  const resetSearchOnOutsidePointer = useEffectEvent((ownerDocument: Document) => {
    const input = searchInputRef.current;
    if (query || ownerDocument.activeElement === input) resetSearch();
  });

  useEffect(() => {
    if (typeof document === "undefined") return;

    const ownerDocument = document;
    const ElementConstructor = ownerDocument.defaultView?.Element;
    if (!ElementConstructor) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof ElementConstructor && target.closest("[data-sidebar-interaction]")) {
        return;
      }
      resetSearchOnOutsidePointer(ownerDocument);
    };

    ownerDocument.addEventListener("pointerdown", handlePointerDown, true);
    return () => ownerDocument.removeEventListener("pointerdown", handlePointerDown, true);
  }, []);

  const handleSwimlaneLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      clearPickerCursor();
    },
    [clearPickerCursor],
  );

  const statusQuery = useQuery({
    ...statusQueryOptions(apiClient),
    retry: 1,
  });
  const sessionSearchQuery = useQuery(
    sessionSearchQueryOptions(apiClient, debouncedSearchQuery, !!debouncedSearchQuery),
  );
  const sessionMatchCounts = useMemo(
    () =>
      new Map(
        sessionSearchQuery.data?.matches.map(({ swimlaneId, matchCount }) => [
          swimlaneId,
          matchCount,
        ]) ?? [],
      ),
    [sessionSearchQuery.data],
  );

  const pinSwimlaneMutation = useMutation({
    mutationFn: ({ swimlaneId, pinned }: { swimlaneId: string; pinned: boolean }) =>
      apiClient.setSwimlanePinned(swimlaneId, pinned),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (error) => {
      toast.error(
        `Failed to update swimlane pin: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });

  const renameSwimlaneMutation = useMutation({
    mutationFn: ({ swimlaneId, name }: { swimlaneId: string; name: string }) =>
      apiClient.setSwimlaneName(swimlaneId, name),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (error) => {
      toast.error(
        `Failed to rename swimlane: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });

  const closeSwimlaneMutation = useMutation({
    mutationFn: (swimlaneId: string) => apiClient.closeSwimlane(swimlaneId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (error) => {
      toast.error(
        `Failed to close swimlane: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });

  const createSwimlaneMutation = useCreateSwimlane();
  const reopenSwimlaneMutation = useReopenSwimlane();

  const status = statusQuery.data;
  const defaultSwimlaneId = status?.defaultSwimlaneId;
  const allSwimlanes = status?.swimlanes;
  const primary = allSwimlanes?.find((lane) => lane.id === defaultSwimlaneId);
  const { allRows, swimlaneShortcuts } = useMemo(() => {
    const lanes = (allSwimlanes ?? []).filter((lane) => lane !== primary);
    const allRows: SidebarSwimlaneRow[] = [
      ...(primary ? [primary] : []),
      ...lanes.filter((lane) => lane.status !== "closed"),
      ...lanes.filter((lane) => lane.status === "closed" && !lane.pinned),
      ...lanes.filter((lane) => lane.status === "closed" && lane.pinned),
    ].map((swimlane) => ({
      primary: swimlane === primary,
      section: swimlane.status === "closed" ? "closed" : "open",
      name: swimlane.name,
      swimlaneId: swimlane.id,
      swimlane,
    }));
    const swimlaneShortcuts = new Map(
      getSwimlaneShortcutTargets(defaultSwimlaneId, allSwimlanes).map(({ swimlaneId, slot }) => [
        swimlaneId,
        slot,
      ]),
    );
    return { allRows, swimlaneShortcuts };
  }, [allSwimlanes, defaultSwimlaneId, primary]);

  const deferredQuery = useDeferredValue(query);
  const normalizedDeferredQuery = deferredQuery.trim().toLowerCase();
  const currentSessionMatchCounts =
    sessionSearchQuery.data && !sessionSearchQuery.isError
      ? sessionMatchCounts
      : EMPTY_SESSION_MATCH_COUNTS;
  const { visibleOpenRows, visibleClosedRows, visiblePinnedClosedRows } = useMemo(() => {
    const visibleRows = projectSidebarRows(
      allRows,
      normalizedDeferredQuery,
      currentSessionMatchCounts,
    );
    return {
      visibleOpenRows: visibleRows.filter((row) => row.section === "open"),
      visibleClosedRows: visibleRows.filter(
        (row) => row.section === "closed" && !row.swimlane.pinned,
      ),
      visiblePinnedClosedRows: visibleRows.filter(
        (row) => row.section === "closed" && row.swimlane.pinned,
      ),
    };
  }, [allRows, currentSessionMatchCounts, normalizedDeferredQuery]);
  const contentSearchFinished =
    sessionSearchQuery.isError ||
    (debouncedSearchQuery === normalizedDeferredQuery &&
      !!sessionSearchQuery.data &&
      !sessionSearchQuery.isPlaceholderData);
  const hasNoSearchResults =
    !!normalizedDeferredQuery &&
    contentSearchFinished &&
    visibleOpenRows.length === 0 &&
    visibleClosedRows.length === 0 &&
    visiblePinnedClosedRows.length === 0;
  const currentSearchCandidates = useMemo(
    () => projectSidebarRows(allRows, normalizedQuery, currentSessionMatchCounts),
    [allRows, currentSessionMatchCounts, normalizedQuery],
  );
  const displayedSearchCandidates = useMemo(
    () => [...visibleOpenRows, ...visibleClosedRows, ...visiblePinnedClosedRows],
    [visibleClosedRows, visibleOpenRows, visiblePinnedClosedRows],
  );

  useLayoutEffect(() => {
    const input = searchInputRef.current;
    const cursor = pickerCursorRef.current;
    if (
      document.activeElement !== input ||
      cursor.selectedElement?.isConnected ||
      cursor.selectedKey === null ||
      displayedSearchCandidates.length === 0
    ) {
      return;
    }
    const selectedIndex = cursor.selectedKey
      ? displayedSearchCandidates.findIndex((row) => row.swimlaneId === cursor.selectedKey)
      : -1;
    cursor.originPath = router.state.location.pathname;
    setPickerSelection(displayedSearchCandidates, selectedIndex === -1 ? 0 : selectedIndex);
  }, [displayedSearchCandidates, setPickerSelection]);

  const openSwimlanePicker = useEffectEvent((direction?: 1 | -1) => {
    const input = searchInputRef.current;
    if (!input) return;
    if (direction) {
      const cursor = pickerCursorRef.current;
      const currentPathname = router.state.location.pathname;
      const inputFocused = document.activeElement === input;
      const candidates = inputFocused ? currentSearchCandidates : allRows;
      const continuing = inputFocused && cursor.originPath === currentPathname;
      const currentIndex = continuing
        ? candidates.findIndex((row) => row.swimlaneId === cursor.selectedKey)
        : candidates.findIndex((row) => row.swimlaneId === currentSwimlaneId);
      const selectedIndex =
        !continuing && currentIndex === -1
          ? direction === 1
            ? 0
            : candidates.length - 1
          : getAdjacentPickerIndex(currentIndex, direction, candidates.length);
      if (!inputFocused) setQuery("");
      selectPickerIndex(candidates, selectedIndex, !inputFocused && !!normalizedDeferredQuery);
      cursor.originPath = currentPathname;
    }
    input.focus();
  });
  const canOpenSwimlanePicker = () => searchInputRef.current !== null;

  const searchShortcut = { enabled: canOpenSwimlanePicker, run: () => openSwimlanePicker() };
  useShortcuts("sidebar", {
    "swimlane.search": searchShortcut,
    "nav.stream.next": { enabled: canOpenSwimlanePicker, run: () => openSwimlanePicker(1) },
    "nav.stream.previous": { enabled: canOpenSwimlanePicker, run: () => openSwimlanePicker(-1) },
  });

  useEffect(() => clearPickerCursor, [clearPickerCursor]);

  const newSwimlaneShortcutHint = useShortcutBindingLabel("swimlane.create", {
    altLabel: modifierLabel,
  });
  const swimlaneSearchShortcutHint = useShortcutBindingLabel("swimlane.search", {
    altLabel: modifierLabel,
  });
  const swimlaneSearchPlaceholder = swimlaneSearchShortcutHint
    ? `Search (${swimlaneSearchShortcutHint.replaceAll("+", " + ")})`
    : "Search";

  if (!status) return <div className="flex-1" />;

  return (
    <div
      ref={swimlaneListRef}
      className="min-h-0 w-[calc(100%+1px)] flex-1 overflow-x-hidden overflow-y-auto border-t-2 border-border-muted pb-3 pl-3 pr-0 pt-2 [scrollbar-gutter:stable]"
    >
      <div className="flex items-center justify-between mb-0.5">
        <div className="-ml-1 flex h-6 min-w-0 flex-1 items-center">
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => {
              const nextQuery = event.target.value;
              const normalizedNextQuery = nextQuery.trim().toLowerCase();
              const nextSessionMatchCounts =
                sessionSearchQuery.data && !sessionSearchQuery.isError
                  ? sessionMatchCounts
                  : EMPTY_SESSION_MATCH_COUNTS;
              const nextCandidates = projectSidebarRows(
                allRows,
                normalizedNextQuery,
                nextSessionMatchCounts,
              );
              clearPickerCursor();
              setQuery(nextQuery);
              pickerCursorRef.current.originPath = router.state.location.pathname;
              setPickerSelection(nextCandidates, 0);
            }}
            onFocus={() => {
              const cursor = pickerCursorRef.current;
              const hasPickerPosition = cursor.originPath !== undefined;
              cursor.originPath = router.state.location.pathname;
              if (!cursor.selectedKey && !hasPickerPosition) {
                setPickerSelection(currentSearchCandidates, 0);
              }
            }}
            onBlur={clearPickerCursor}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.key === "Process"
              )
                return;
              if (handleTextInputKeyDown(event)) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                resetSearch();
                return;
              }
              if (
                (event.key === "ArrowDown" || event.key === "ArrowUp") &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                if (currentSearchCandidates.length === 0) return;
                event.preventDefault();
                event.stopPropagation();
                const direction = event.key === "ArrowDown" ? 1 : -1;
                const selectedIndex = currentSearchCandidates.findIndex(
                  (row) => row.swimlaneId === pickerCursorRef.current.selectedKey,
                );
                const nextIndex = getAdjacentPickerIndex(
                  selectedIndex,
                  direction,
                  currentSearchCandidates.length,
                );
                selectPickerIndex(currentSearchCandidates, nextIndex);
                return;
              }
              if (event.key === "Enter") {
                const selectedKey = pickerCursorRef.current.selectedKey;
                if (!selectedKey) return;
                const selectedSearchCandidate = currentSearchCandidates.find(
                  (row) => row.swimlaneId === selectedKey,
                );
                if (!selectedSearchCandidate) return;
                event.preventDefault();
                event.stopPropagation();
                const swimlaneId = selectedSearchCandidate.swimlaneId;
                clearPickerCursor();
                void navigate({
                  to: "/$id",
                  params: { id: swimlaneId },
                });
              }
            }}
            placeholder={swimlaneSearchPlaceholder}
            aria-label="Search swimlanes"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="h-full min-w-0 flex-1 border-0 border-b-2 border-transparent bg-transparent px-1 py-0 text-[10px] font-medium leading-4 text-text outline-none placeholder:font-medium placeholder:uppercase placeholder:tracking-wider placeholder:text-text-muted hover:placeholder:underline hover:placeholder:decoration-dotted hover:placeholder:underline-offset-2 focus:border-border-pop focus:placeholder:opacity-0 data-[search-selected=true]:rounded-sm data-[search-selected=true]:focus:border-transparent data-[search-selected=true]:ring-1 data-[search-selected=true]:ring-inset data-[search-selected=true]:ring-border-pop"
          />
        </div>
        <span ref={liveRegionRef} className="sr-only" aria-live="polite" aria-atomic="true">
          {hasNoSearchResults ? `No swimlanes match “${deferredQuery.trim()}”.` : ""}
        </span>
        <div
          className="group pl-4 pr-3 pb-2 -mr-2 -mb-2"
          onClick={() => {
            if (!createSwimlaneMutation.isPending) createSwimlaneMutation.mutate();
          }}
        >
          <Tooltip
            content={
              newSwimlaneShortcutHint ? `New swimlane (${newSwimlaneShortcutHint})` : "New swimlane"
            }
          >
            <ButtonPrimitive
              focusableWhenDisabled
              type="button"
              disabled={createSwimlaneMutation.isPending}
              aria-label="New swimlane"
              className="flex size-6 items-center justify-center rounded text-sm leading-none text-text-muted transition-colors group-hover:bg-background-hover group-hover:text-text aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            >
              <PlusIcon className="size-3" aria-hidden />
            </ButtonPrimitive>
          </Tooltip>
        </div>
      </div>

      <SwimlaneRows
        openRows={visibleOpenRows}
        closedRows={visibleClosedRows}
        pinnedClosedRows={visiblePinnedClosedRows}
        emptyQuery={hasNoSearchResults ? deferredQuery.trim() : undefined}
        currentSwimlaneId={currentSwimlaneId}
        searching={!!normalizedQuery || !!normalizedDeferredQuery}
        swimlaneShortcuts={swimlaneShortcuts}
        actionsDisabled={pinSwimlaneMutation.isPending || reopenSwimlaneMutation.isPending}
        onLinkClick={handleSwimlaneLinkClick}
        pinSwimlane={pinSwimlaneMutation.mutate}
        renameSwimlane={renameSwimlaneMutation.mutate}
        reopenSwimlane={reopenSwimlaneMutation.mutate}
        closeSwimlane={closeSwimlaneMutation.mutate}
      />
    </div>
  );
}

export const Sidebar = memo(function Sidebar() {
  const modifierLabel = useModifierLabel();
  const lastSwimlanePath = useLastSwimlanePath();
  useWhyDidYouRender?.("Sidebar", {});
  const surfaceShortcutHint = useShortcutBindingLabel("nav.surface", {
    altLabel: modifierLabel,
  });
  const swimlanesShortcutHint = useShortcutBindingLabel("nav.last-stream", {
    altLabel: modifierLabel,
  });

  return (
    <aside
      data-sidebar-interaction
      className="flex h-full min-h-0 select-none flex-col overflow-hidden bg-background"
    >
      <nav className="shrink-0 p-3 space-y-0.5">
        <NavItem
          to="/inbox"
          label="Inbox"
          icon={icons.surface}
          shortcutHint={surfaceShortcutHint}
        />
        <NavItem
          to={lastSwimlanePath}
          label="Swimlanes"
          icon={
            <>
              <img src={logoBlack} alt="" className="size-4 object-contain dark:hidden" />
              <img src={logoWhite} alt="" className="size-4 object-contain hidden dark:block" />
            </>
          }
          shortcutHint={swimlanesShortcutHint}
        />
      </nav>
      <SidebarSwimlanes modifierLabel={modifierLabel} />
    </aside>
  );
});
