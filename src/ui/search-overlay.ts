import { searchInBoard } from "../services/ipc";
import type { SearchHit } from "../types";
import { formatCompactDate } from "./format";
import { createNativeEntryIcon } from "./native-icons";

export interface SearchOverlayCallbacks {
  getActiveRootPath: () => string | null;
  onOpenHit: (hit: SearchHit) => void;
  onJumpToHit: (hit: SearchHit) => void;
  onExitToBoard?: () => void;
  shouldHideWindowOnEmptyEsc?: () => boolean;
  onHideWindow?: () => void;
}

export interface SearchController {
  attachInput: (inputEl: HTMLInputElement, anchorEl: HTMLElement) => void;
  focusSearch: () => void;
  close: () => void;
  isOpen: () => boolean;
}

// [ID 5.4] 보드 내 1~5ms 초고속 검색 팝오버 (일반 부분일치 + 한글 초성 매칭, Enter 실행 / Ctrl+Enter 점프)
export function createSearchController(cb: SearchOverlayCallbacks): SearchController {
  let inputEl: HTMLInputElement | null = null;
  let anchorEl: HTMLElement | null = null;
  let dropdownEl: HTMLElement | null = null;
  let hits: SearchHit[] = [];
  let selectedIdx = 0;
  let querySeq = 0;
  let debounceTimer: number | null = null;
  let lastQuery = "";

  const close = () => {
    if (dropdownEl) {
      dropdownEl.remove();
      dropdownEl = null;
    }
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

  const renderDropdown = () => {
    if (!anchorEl) return;
    if (!dropdownEl) {
      dropdownEl = document.createElement("div");
      dropdownEl.className = "wfb-search-dropdown";
      document.body.appendChild(dropdownEl);
    }

    dropdownEl.textContent = "";

    const header = document.createElement("div");
    header.className = "wfb-search-meta";
    header.textContent =
      hits.length > 0
        ? `검색 결과 ${hits.length}건 · Enter 열기 · Ctrl+Enter 위치로 점프`
        : "일치하는 파일이나 폴더가 없습니다 (초성 검색 예: ㅈㄱㅂㄱ)";
    dropdownEl.appendChild(header);

    const list = document.createElement("div");
    list.className = "wfb-search-list";

    hits.forEach((hit, idx) => {
      const row = document.createElement("div");
      row.className = `wfb-search-item${idx === selectedIdx ? " is-selected" : ""}`;

      row.appendChild(
        createNativeEntryIcon({
          path: hit.entry.path,
          isDir: hit.entry.isDir,
          extension: hit.entry.extension,
          isCloudPlaceholder: hit.entry.isCloudPlaceholder,
          size: 15,
          className: "wfb-search-icon",
        }),
      );

      const main = document.createElement("div");
      main.className = "wfb-search-item-main";

      const name = document.createElement("div");
      name.className = `wfb-search-item-name${hit.entry.isDir ? " is-dir" : ""}`;
      name.textContent = hit.entry.name;
      main.appendChild(name);

      if (hit.relativePath && hit.relativePath !== hit.entry.name) {
        const rel = document.createElement("div");
        rel.className = "wfb-search-item-rel";
        rel.textContent = hit.relativePath;
        main.appendChild(rel);
      }

      row.appendChild(main);

      if (hit.entry.modifiedMs > 0) {
        const date = document.createElement("span");
        date.className = "wfb-search-item-date";
        date.textContent = formatCompactDate(hit.entry.modifiedMs);
        row.appendChild(date);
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

    dropdownEl.appendChild(list);

    const anchorRect = anchorEl.getBoundingClientRect();
    const dropWidth = Math.max(340, anchorRect.width);
    dropdownEl.style.width = `${dropWidth}px`;
    const left = Math.max(12, Math.min(anchorRect.right - dropWidth, window.innerWidth - dropWidth - 12));
    dropdownEl.style.left = `${Math.round(left)}px`;
    dropdownEl.style.top = `${Math.round(anchorRect.bottom + 6)}px`;
  };

  const updateSelectedClass = () => {
    if (!dropdownEl) return;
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
      const res = await searchInBoard(rootPath, trimmed);
      if (mySeq !== querySeq) return;
      hits = res;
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
        // -> 이후 보드 포커스까지 모두 비어 있는 상태에서 Esc를 한 번 더 눌러야 창 숨김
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
      if (e.code === "Enter" && hasActiveHits) {
        e.preventDefault();
        const chosen = hits[selectedIdx];
        if (!chosen) return;
        const jump = e.ctrlKey || e.metaKey;
        clearAndClose();
        if (jump) cb.onJumpToHit(chosen);
        else cb.onOpenHit(chosen);
      }
    });
  };

  const focusSearch = () => {
    if (!inputEl) return;
    inputEl.focus();
    inputEl.select();
  };

  return {
    attachInput,
    focusSearch,
    close,
    isOpen: () => dropdownEl !== null,
  };
}
