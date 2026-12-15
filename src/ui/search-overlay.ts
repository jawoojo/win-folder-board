import { searchInBoard } from "../services/ipc";
import type { ColumnLayoutItem, SearchColumnKey, SearchHit, SearchSortConfig } from "../types";
import { formatBytes, formatFullDate } from "./format";
import { createNativeEntryIcon } from "./native-icons";
import type { ColumnDef } from "./table-columns";
import { renderInteractiveColumnHeader } from "./table-columns";

export interface SearchOverlayCallbacks {
  getActiveRootPath: () => string | null;
  onOpenHit: (hit: SearchHit) => void;
  onJumpToHit: (hit: SearchHit) => void;
  onExitToBoard?: () => void;
  shouldHideWindowOnEmptyEsc?: () => boolean;
  onHideWindow?: () => void;
  isKoreanMode?: () => boolean;
  onSearchFocused?: () => void;
  getSearchColumns: () => Array<ColumnLayoutItem<SearchColumnKey>>;
  onUpdateSearchColumns: (columns: Array<ColumnLayoutItem<SearchColumnKey>>) => void;
}

export interface SearchController {
  attachInput: (inputEl: HTMLInputElement, anchorEl: HTMLElement) => void;
  focusSearch: () => void;
  close: () => void;
  isOpen: () => boolean;
}

const SEARCH_COLUMN_DEFS: Record<SearchColumnKey, ColumnDef<SearchColumnKey>> = {
  name: { key: "name", label: "이름", defaultTrack: "minmax(200px, 1.35fr)", minWidth: 100, maxWidth: 640 },
  path: { key: "path", label: "경로", defaultTrack: "minmax(140px, 1fr)", minWidth: 80, maxWidth: 560 },
  modified: { key: "modified", label: "수정된 날짜", defaultTrack: "132px", minWidth: 92, maxWidth: 220 },
  size: { key: "size", label: "크기", defaultTrack: "78px", minWidth: 56, maxWidth: 160, alignRight: true },
};

// [ID 5.6] 상대 경로에서 파일명을 제외한 상위 폴더 경로만 추출 (Everything '경로' 컬럼과 동일)
function extractParentRelPath(hit: SearchHit): string {
  const rel = hit.relativePath || "";
  if (!rel || rel === hit.entry.name) return ".";
  const idx = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  return idx > 0 ? rel.slice(0, idx) : ".";
}

// [ID 5.4 / 5.6] 보드 내 1~5ms Everything식 1줄 테이블 검색 드롭다운
// -> 순서 무관 다중 키워드 + 한글 초성 + 영타 보정 + 컬럼 클릭 정렬·드래그 순서 변경·폭 조절
export function createSearchController(cb: SearchOverlayCallbacks): SearchController {
  let inputEl: HTMLInputElement | null = null;
  let anchorEl: HTMLElement | null = null;
  let dropdownEl: HTMLElement | null = null;
  let rawHits: SearchHit[] = [];
  let hits: SearchHit[] = [];
  let selectedIdx = 0;
  let sortConfig: SearchSortConfig | null = null;
  let querySeq = 0;
  let debounceTimer: number | null = null;
  let lastQuery = "";

  const close = () => {
    if (dropdownEl) {
      dropdownEl.remove();
      dropdownEl = null;
    }
    rawHits = [];
    hits = [];
    selectedIdx = 0;
  };

  window.addEventListener("mousedown", (e) => {
    if (!dropdownEl) return;
    const t = e.target as Node;
    if (!dropdownEl.contains(t) && (!anchorEl || !anchorEl.contains(t))) {
      close();
    }
  });

  const applySort = () => {
    if (!sortConfig) {
      hits = [...rawHits];
      return;
    }
    const { key, dir } = sortConfig;
    const sign = dir === "asc" ? 1 : -1;
    const cmpText = (a: string, b: string) =>
      a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

    hits = [...rawHits].sort((a, b) => {
      let cmp = 0;
      if (key === "name") {
        cmp = cmpText(a.entry.name, b.entry.name);
      } else if (key === "path") {
        cmp = cmpText(extractParentRelPath(a), extractParentRelPath(b));
      } else if (key === "modified") {
        cmp = a.entry.modifiedMs - b.entry.modifiedMs;
      } else if (key === "size") {
        const sa = a.entry.isDir ? -1 : a.entry.size;
        const sb = b.entry.isDir ? -1 : b.entry.size;
        cmp = sa - sb;
      }
      if (cmp !== 0) return cmp * sign;
      return cmpText(a.entry.name, b.entry.name);
    });
  };

  const toggleSort = (key: SearchColumnKey) => {
    const defaultDir = key === "name" || key === "path" ? "asc" : "desc";
    if (!sortConfig || sortConfig.key !== key) {
      sortConfig = { key, dir: defaultDir };
    } else if (sortConfig.dir === defaultDir) {
      sortConfig = { key, dir: defaultDir === "asc" ? "desc" : "asc" };
    } else {
      // 3번째 클릭 -> 기본 관련도+최신순으로 복귀
      sortConfig = null;
    }
    selectedIdx = 0;
    applySort();
    renderDropdown();
  };

  const formatMetaText = () => {
    if (hits.length === 0) {
      return "일치하는 파일이나 폴더가 없습니다 (공백 구분 순서 무관 · 초성 검색 지원)";
    }
    const countLabel = hits.length >= 100 ? "100건+" : `${hits.length}건`;
    const sortLabel = sortConfig
      ? `${SEARCH_COLUMN_DEFS[sortConfig.key].label} ${sortConfig.dir === "asc" ? "오름차순" : "내림차순"}`
      : "관련도순";
    return `검색 결과 ${countLabel} (${selectedIdx + 1}/${hits.length}) · ${sortLabel} · Enter 열기 · Ctrl+Enter 점프`;
  };

  const renderDropdown = () => {
    if (!anchorEl) return;
    if (!dropdownEl) {
      dropdownEl = document.createElement("div");
      dropdownEl.className = "wfb-search-dropdown";
      document.body.appendChild(dropdownEl);
    }

    dropdownEl.textContent = "";

    const meta = document.createElement("div");
    meta.className = "wfb-search-meta";
    meta.textContent = formatMetaText();
    dropdownEl.appendChild(meta);

    const columns = cb.getSearchColumns();
    const tableWrap = document.createElement("div");
    tableWrap.className = "wfb-search-table";

    const header = document.createElement("div");
    header.className = "wfb-search-header";
    renderInteractiveColumnHeader<SearchColumnKey>({
      headerEl: header,
      gridOwnerEl: tableWrap,
      columns,
      defs: SEARCH_COLUMN_DEFS,
      activeSort: sortConfig,
      onSortClick: (key) => toggleSort(key),
      onReorder: (next) => {
        cb.onUpdateSearchColumns(next);
        renderDropdown();
      },
      onResizeCommit: (next) => {
        cb.onUpdateSearchColumns(next);
      },
    });
    tableWrap.appendChild(header);

    const list = document.createElement("div");
    list.className = "wfb-search-list";

    if (hits.length === 0) {
      const empty = document.createElement("div");
      empty.className = "wfb-search-empty";
      empty.textContent = "일치하는 항목이 없습니다.";
      list.appendChild(empty);
    } else {
      hits.forEach((hit, idx) => {
        const row = document.createElement("div");
        row.className = `wfb-search-item wfb-search-row${idx === selectedIdx ? " is-selected" : ""}`;
        const parentRel = extractParentRelPath(hit);
        row.title = hit.relativePath || hit.entry.path;

        for (const col of columns) {
          if (col.key === "name") {
            const cell = document.createElement("div");
            cell.className = "wfb-search-cell wfb-search-cell-name";
            cell.appendChild(
              createNativeEntryIcon({
                path: hit.entry.path,
                isDir: hit.entry.isDir,
                extension: hit.entry.extension,
                isCloudPlaceholder: hit.entry.isCloudPlaceholder,
                size: 14,
                className: "wfb-search-icon",
              }),
            );
            const name = document.createElement("span");
            name.className = `wfb-search-item-name${hit.entry.isDir ? " is-dir" : ""}`;
            name.textContent = hit.entry.name;
            cell.appendChild(name);
            row.appendChild(cell);
          } else if (col.key === "path") {
            const cell = document.createElement("div");
            cell.className = "wfb-search-cell wfb-search-cell-path";
            cell.textContent = parentRel;
            cell.title = parentRel;
            row.appendChild(cell);
          } else if (col.key === "modified") {
            const cell = document.createElement("div");
            cell.className = "wfb-search-cell wfb-search-cell-date";
            cell.textContent = formatFullDate(hit.entry.modifiedMs);
            row.appendChild(cell);
          } else if (col.key === "size") {
            const cell = document.createElement("div");
            cell.className = "wfb-search-cell wfb-search-cell-size";
            cell.textContent = hit.entry.isDir ? "" : formatBytes(hit.entry.size);
            row.appendChild(cell);
          }
        }

        row.addEventListener("mouseenter", () => {
          selectedIdx = idx;
          updateSelectedClass();
        });
        row.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const jump = e.ctrlKey || e.metaKey;
          clearAndClose();
          if (jump) cb.onJumpToHit(hit);
          else cb.onOpenHit(hit);
        });

        list.appendChild(row);
      });
    }

    tableWrap.appendChild(list);
    dropdownEl.appendChild(tableWrap);

    // [ID 5.6] Everything 스타일 넉넉한 폭·높이 -> 창 너비/높이에 맞춰 하단 여백 16px까지 최대한 확장
    const anchorRect = anchorEl.getBoundingClientRect();
    const dropWidth = Math.max(420, Math.min(920, window.innerWidth - 28));
    dropdownEl.style.width = `${Math.round(dropWidth)}px`;
    const left = Math.max(14, Math.min(anchorRect.right - dropWidth, window.innerWidth - dropWidth - 14));
    const top = Math.round(anchorRect.bottom + 6);
    const maxAvailH = Math.max(240, window.innerHeight - top - 16);
    dropdownEl.style.left = `${Math.round(left)}px`;
    dropdownEl.style.top = `${top}px`;
    dropdownEl.style.maxHeight = `${maxAvailH}px`;
  };

  const updateSelectedClass = () => {
    if (!dropdownEl) return;
    const metaEl = dropdownEl.querySelector<HTMLElement>(".wfb-search-meta");
    if (metaEl) metaEl.textContent = formatMetaText();
    dropdownEl.querySelectorAll<HTMLElement>(".wfb-search-item").forEach((el, idx) => {
      const sel = idx === selectedIdx;
      el.classList.toggle("is-selected", sel);
      if (sel) el.scrollIntoView({ block: "nearest" });
    });
  };

  const clearAndClose = () => {
    lastQuery = "";
    if (inputEl) {
      inputEl.value = "";
      inputEl.blur();
    }
    close();
  };

  const runSearch = async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) {
      close();
      return;
    }
    const rootPath = cb.getActiveRootPath();
    if (!rootPath) return;

    const mySeq = ++querySeq;
    try {
      const res = await searchInBoard(rootPath, trimmed, cb.isKoreanMode?.() ?? true);
      if (mySeq !== querySeq) return;
      rawHits = res;
      applySort();
      selectedIdx = 0;
      renderDropdown();
    } catch {
      if (mySeq === querySeq) close();
    }
  };

  const attachInput = (el: HTMLInputElement, boxEl: HTMLElement) => {
    inputEl = el;
    anchorEl = boxEl;
    if (lastQuery) {
      el.value = lastQuery;
    }

    el.addEventListener("input", () => {
      lastQuery = el.value;
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        void runSearch(el.value);
      }, 35);
    });

    el.addEventListener("focus", () => {
      cb.onSearchFocused?.();
      if (el.value.trim()) {
        void runSearch(el.value);
      }
    });

    el.addEventListener("keydown", (e) => {
      if (e.isComposing) return;

      const hasActiveHits = hits.length > 0 && el.value.trim().length > 0;

      if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;

        // [ID 1.7] B안(안정감 우선): 검색어가 있으면 먼저 비우고, 빈 검색창에서 Esc 시 바로 닫지 않고 검색창만 이탈
        if (cb.shouldHideWindowOnEmptyEsc?.()) {
          const hasQuery = el.value.length > 0 || lastQuery.length > 0;
          if (hasQuery || dropdownEl !== null) {
            lastQuery = "";
            el.value = "";
            if (debounceTimer !== null) {
              window.clearTimeout(debounceTimer);
              debounceTimer = null;
            }
            close();
          } else {
            el.blur();
            close();
          }
          return;
        }

        clearAndClose();
        cb.onExitToBoard?.();
        return;
      }
      // [ID 5.4] Everything 스타일: 검색어가 비어 있거나 결과가 없을 때 ↓ / Tab으로 즉시 보드 키보드 탐색 진입
      if (e.code === "ArrowDown") {
        e.preventDefault();
        if (hasActiveHits) {
          selectedIdx = (selectedIdx + 1) % hits.length;
          updateSelectedClass();
        } else {
          if (debounceTimer !== null) {
            window.clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          el.blur();
          close();
          cb.onExitToBoard?.();
        }
        return;
      }
      if (e.code === "Tab" && !e.shiftKey && !hasActiveHits) {
        e.preventDefault();
        if (debounceTimer !== null) {
          window.clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        el.blur();
        close();
        cb.onExitToBoard?.();
        return;
      }
      if (e.code === "ArrowUp") {
        if (hasActiveHits) {
          e.preventDefault();
          selectedIdx = (selectedIdx - 1 + hits.length) % hits.length;
          updateSelectedClass();
        }
        return;
      }
      if (e.code === "Enter") {
        if (!hasActiveHits) return;
        e.preventDefault();
        const chosen = hits[selectedIdx] ?? hits[0];
        if (!chosen) return;
        const jump = e.ctrlKey || e.metaKey;
        clearAndClose();
        if (jump) cb.onJumpToHit(chosen);
        else cb.onOpenHit(chosen);
      }
    });
  };

  return {
    attachInput,
    focusSearch: () => {
      if (!inputEl) return;
      inputEl.focus();
      inputEl.select();
    },
    close,
    isOpen: () => dropdownEl !== null,
  };
}
