import type { ColumnLayoutItem, SortDirection } from "../types";
import { createIcon } from "./icons";

export interface ColumnDef<K extends string> {
  key: K;
  label: string;
  defaultTrack: string;
  minWidth: number;
  maxWidth: number;
  alignRight?: boolean;
}

export interface InteractiveHeaderOptions<K extends string> {
  headerEl: HTMLElement;
  gridOwnerEl: HTMLElement;
  columns: Array<ColumnLayoutItem<K>>;
  defs: Record<K, ColumnDef<K>>;
  activeSort: { key: K; dir: SortDirection } | null;
  onSortClick: (key: K) => void;
  onReorder: (nextColumns: Array<ColumnLayoutItem<K>>) => void;
  onResizeCommit: (nextColumns: Array<ColumnLayoutItem<K>>) => void;
}

// [ID 4.10 / 5.6] 컬럼 순서·폭 배열 -> CSS Grid template-columns 문자열 변환
export function buildGridTemplate<K extends string>(
  columns: Array<ColumnLayoutItem<K>>,
  defs: Record<K, ColumnDef<K>>,
): string {
  return columns
    .map((col) => {
      const def = defs[col.key];
      if (typeof col.width === "number" && Number.isFinite(col.width)) {
        const clamped = Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(col.width)));
        return `${clamped}px`;
      }
      return def.defaultTrack;
    })
    .join(" ");
}

export function reorderColumnItems<K extends string>(
  columns: Array<ColumnLayoutItem<K>>,
  fromKey: K,
  toKey: K,
  position: "before" | "after",
): Array<ColumnLayoutItem<K>> {
  if (fromKey === toKey) return columns;
  const copy = columns.map((c) => ({ ...c }));
  const fromIdx = copy.findIndex((c) => c.key === fromKey);
  if (fromIdx === -1) return columns;
  const [moved] = copy.splice(fromIdx, 1);
  const toIdx = copy.findIndex((c) => c.key === toKey);
  if (toIdx === -1) return columns;
  const insertIdx = position === "after" ? toIdx + 1 : toIdx;
  copy.splice(insertIdx, 0, moved);
  return copy;
}

// [ID 4.10 / 5.6] 자세히 보기 & 검색 드롭다운 공용 인터랙티브 컬럼 헤더 (클릭 정렬 · 드래그 순서 변경 · 경계 드래그 O(1) 폭 조절)
export function renderInteractiveColumnHeader<K extends string>(
  opts: InteractiveHeaderOptions<K>,
): void {
  const { headerEl, gridOwnerEl, columns, defs, activeSort, onSortClick, onReorder, onResizeCommit } =
    opts;

  headerEl.textContent = "";
  let currentColumns = columns.map((c) => ({ ...c }));
  gridOwnerEl.style.setProperty("--table-grid-cols", buildGridTemplate(currentColumns, defs));

  let suppressClickUntil = 0;

  const clearInsertMarkers = () => {
    headerEl
      .querySelectorAll<HTMLElement>(".is-col-insert-before, .is-col-insert-after, .is-col-dragging")
      .forEach((el) => el.classList.remove("is-col-insert-before", "is-col-insert-after", "is-col-dragging"));
  };

  for (const col of columns) {
    const def = defs[col.key];
    const isSorted = activeSort?.key === col.key;

    const cell = document.createElement("div");
    cell.className = `wfb-table-col-cell${def.alignRight ? " is-right" : ""}`;
    cell.dataset.colKey = col.key;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wfb-detail-col-btn${isSorted ? " is-active" : ""}${def.alignRight ? " is-right" : ""}`;
    btn.title = `${def.label} (클릭: 정렬 · 드래그: 순서 변경 · 경계 드래그: 폭 조절)`;

    const span = document.createElement("span");
    span.className = "wfb-table-col-label";
    span.textContent = def.label;
    btn.appendChild(span);

    if (isSorted && activeSort) {
      btn.appendChild(
        createIcon(activeSort.dir === "asc" ? "chevron-up" : "chevron-down", 12, "wfb-detail-sort-arrow"),
      );
    }

    // 검색창 input 포커스 이탈 방지 + 5px 이상 좌우 드래그 시 컬럼 순서 변경
    btn.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      let ghost: HTMLElement | null = null;
      let pendingTarget: { key: K; pos: "before" | "after" } | null = null;

      const onMove = (me: MouseEvent) => {
        if (!dragging) {
          if (Math.hypot(me.clientX - startX, me.clientY - startY) < 5) return;
          dragging = true;
          cell.classList.add("is-col-dragging");
          document.body.classList.add("is-col-reordering");
          ghost = document.createElement("div");
          ghost.className = "wfb-drag-ghost wfb-col-drag-ghost";
          ghost.textContent = def.label;
          document.body.appendChild(ghost);
        }

        if (ghost) {
          ghost.style.transform = `translate3d(${Math.round(me.clientX + 10)}px, ${Math.round(me.clientY + 10)}px, 0)`;
        }

        clearInsertMarkers();
        cell.classList.add("is-col-dragging");
        pendingTarget = null;

        const cells = Array.from(headerEl.querySelectorAll<HTMLElement>(".wfb-table-col-cell[data-col-key]"));
        for (const other of cells) {
          const otherKey = other.dataset.colKey as K | undefined;
          if (!otherKey || otherKey === col.key) continue;
          const r = other.getBoundingClientRect();
          if (me.clientX >= r.left && me.clientX <= r.right) {
            const pos: "before" | "after" = me.clientX < r.left + r.width / 2 ? "before" : "after";
            other.classList.add(pos === "before" ? "is-col-insert-before" : "is-col-insert-after");
            pendingTarget = { key: otherKey, pos };
            break;
          }
        }
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (ghost) {
          ghost.remove();
          ghost = null;
        }
        document.body.classList.remove("is-col-reordering");
        clearInsertMarkers();

        if (dragging) {
          suppressClickUntil = Date.now() + 150;
          if (pendingTarget) {
            const next = reorderColumnItems(currentColumns, col.key, pendingTarget.key, pendingTarget.pos);
            currentColumns = next.map((c) => ({ ...c }));
            onReorder(next);
          }
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (Date.now() < suppressClickUntil) return;
      onSortClick(col.key);
    });

    cell.appendChild(btn);

    // 우측 경계 투명 리사이즈 핸들 -> 드래그 시 O(1) CSS 변수만 실시간 갱신, 더블클릭 시 기본 폭 복원
    const resizer = document.createElement("div");
    resizer.className = "wfb-table-col-resizer";
    resizer.title = "좌우 드래그: 열 너비 조절 · 더블클릭: 기본 너비 복원";

    resizer.addEventListener("click", (e) => e.stopPropagation());
    resizer.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = currentColumns.map((c) => (c.key === col.key ? { key: c.key } : { ...c }));
      currentColumns = next.map((c) => ({ ...c }));
      gridOwnerEl.style.setProperty("--table-grid-cols", buildGridTemplate(currentColumns, defs));
      onResizeCommit(next);
    });

    resizer.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startW = Math.round(cell.getBoundingClientRect().width);
      let latestW = startW;
      resizer.classList.add("is-resizing");
      document.body.classList.add("is-col-resizing");

      // 현재 컬럼들을 복사해 드래그 대상 컬럼 폭만 O(1) 업데이트 (연속 리사이즈 시 이전 폭 보존)
      const working = currentColumns.map((c) => ({ ...c }));
      const targetItem = working.find((c) => c.key === col.key);

      const onMove = (me: MouseEvent) => {
        const nextW = Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(startW + (me.clientX - startX))));
        if (nextW === latestW) return;
        latestW = nextW;
        if (targetItem) targetItem.width = nextW;
        gridOwnerEl.style.setProperty("--table-grid-cols", buildGridTemplate(working, defs));
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        resizer.classList.remove("is-resizing");
        document.body.classList.remove("is-col-resizing");
        suppressClickUntil = Date.now() + 150;
        if (latestW !== startW) {
          currentColumns = working.map((c) => ({ ...c }));
          onResizeCommit(working);
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    cell.appendChild(resizer);
    headerEl.appendChild(cell);
  }
}
