import "./styles/main.css";

import {
  getBasecampInfo,
  loadBoardSnapshot,
  onFsChanged,
  openItem,
  openRecycleBin,
  readFolderChildren,
  watchDirectories,
} from "./services/ipc";
import {
  hydratePersistedState,
  popUndoSnapshot,
  pushUndoSnapshot,
  runOrphanGcIfDue,
  scheduleSave,
} from "./state/persistence";
import {
  DEFAULT_COLUMN_WIDTH,
  ROOT_FILES_ORDER_KEY,
  createInitialState,
  createTab,
  findEntryByPath,
  getActiveTab,
  getCardOrderKey,
  getCardSizeConfig,
  getOrderedCards,
  getSecondaryTab,
} from "./state/store";
import type { CardSizePreset, FolderOneShotSort, FsEntry, HighlightColor } from "./types";
import type { FlowBoardCallbacks } from "./ui/flow-board";
import { renderBoardPanes, scrollCardWindowInPlace } from "./ui/flow-board";
import { createHighlightPalette } from "./ui/highlight-palette";
import { createIcon } from "./ui/icons";
import { applyFocusDom, bindKeyboardNavigation } from "./ui/keyboard";
import { togglePopoverMenu } from "./ui/popover";
import { renderSidebar } from "./ui/sidebar";
import { renderStatusBar } from "./ui/status-bar";
import { renderTabBar } from "./ui/tab-bar";

const state = createInitialState();

const appEl = document.getElementById("app")!;
const tabBarEl = document.getElementById("tab-bar")!;
const toolbarEl = document.getElementById("toolbar")!;
const sidebarEl = document.getElementById("sidebar")!;
const boardPanesEl = document.getElementById("board-panes")!;
const statusBarEl = document.getElementById("status-bar")!;

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

// [ID 4.8] 테마 모드 적용 (system = OS 다크모드 실시간 추종, light/dark = 수동 고정)
function applyTheme(): void {
  const resolved =
    state.theme === "system" ? (darkMediaQuery.matches ? "dark" : "light") : state.theme;
  document.documentElement.dataset.theme = resolved;
}

darkMediaQuery.addEventListener("change", () => {
  if (state.theme === "system") {
    applyTheme();
  }
});

let toastTimer: number | null = null;

function showToast(message: string): void {
  state.toastMessage = message;
  renderStatusBar(statusBarEl, state);
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    state.toastMessage = null;
    renderStatusBar(statusBarEl, state);
  }, 2000);
}

// [ID 6.2] 7색 파스텔 형광펜 플로팅 팔레트 인스턴스
const highlightPalette = createHighlightPalette({
  onApplyColor: (targetPath, color) => applyHighlight(targetPath, color),
  onQuickToggleLast: (targetPath) => {
    const cur = state.highlights.get(targetPath);
    if (cur === state.lastHighlightColor) {
      applyHighlight(targetPath, null);
    } else {
      applyHighlight(targetPath, state.lastHighlightColor);
    }
  },
});

function applyHighlight(targetPath: string, color: HighlightColor | null): void {
  pushUndoSnapshot(state, color ? "형광펜 적용" : "형광펜 제거");
  if (color) {
    state.highlights.set(targetPath, color);
    state.lastHighlightColor = color;
    showToast("형광펜 적용");
  } else {
    state.highlights.delete(targetPath);
    showToast("형광펜 제거");
  }
  scheduleSave(state);
  renderAll();
}

function toggleBold(targetPath: string): void {
  const had = state.boldItems.has(targetPath);
  pushUndoSnapshot(state, had ? "굵게 해제" : "굵게 적용");
  if (had) {
    state.boldItems.delete(targetPath);
    showToast("굵게 해제");
  } else {
    state.boldItems.add(targetPath);
    showToast("굵게 적용");
  }
  scheduleSave(state);
  renderAll();
}

function togglePinItem(parentPath: string, itemPath: string): void {
  const list = [...(state.pinnedItems.get(parentPath) ?? [])];
  const idx = list.indexOf(itemPath);
  pushUndoSnapshot(state, idx >= 0 ? "상단 고정 해제" : "상단 고정");
  if (idx >= 0) {
    list.splice(idx, 1);
    showToast("상단 고정 해제");
  } else {
    list.push(itemPath);
    showToast("상단 고정됨");
  }
  if (list.length === 0) state.pinnedItems.delete(parentPath);
  else state.pinnedItems.set(parentPath, list);
  scheduleSave(state);
  renderAll();
}

function reorderPinnedItem(parentPath: string, fromItemPath: string, toItemPath: string): void {
  const list = [...(state.pinnedItems.get(parentPath) ?? [])];
  const fromIdx = list.indexOf(fromItemPath);
  const toIdx = list.indexOf(toItemPath);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

  pushUndoSnapshot(state, "고정 항목 순서 변경");
  const [moved] = list.splice(fromIdx, 1);
  list.splice(toIdx, 0, moved);
  state.pinnedItems.set(parentPath, list);
  scheduleSave(state);
  renderAll();
}

function getCurrentCardOrderKeysForRoot(rootPath: string): string[] {
  const tab = state.tabs.find((t) => t.rootPath === rootPath && t.snapshot);
  if (!tab?.snapshot) return [];
  return getOrderedCards(state, rootPath, tab.snapshot.cards).map((c) => getCardOrderKey(c));
}

function reorderFolderCard(rootPath: string, fromOrderKey: string, toOrderKey: string): void {
  const order = getCurrentCardOrderKeysForRoot(rootPath);
  const fromIdx = order.indexOf(fromOrderKey);
  const toIdx = order.indexOf(toOrderKey);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

  pushUndoSnapshot(state, "카드 순서 변경");
  const [moved] = order.splice(fromIdx, 1);
  order.splice(toIdx, 0, moved);
  state.folderOrder.set(rootPath, order);
  scheduleSave(state);
  renderAll();
}

function moveFolderCardByDelta(rootPath: string, orderKey: string, delta: number): void {
  const order = getCurrentCardOrderKeysForRoot(rootPath);
  const idx = order.indexOf(orderKey);
  const nextIdx = idx + delta;
  if (idx === -1 || nextIdx < 0 || nextIdx >= order.length) return;

  pushUndoSnapshot(state, "카드 순서 이동");
  const [moved] = order.splice(idx, 1);
  order.splice(nextIdx, 0, moved);
  state.folderOrder.set(rootPath, order);
  scheduleSave(state);
  renderAll();
}

// [ID 6.1] 1회성 폴더 정렬 (잠금 없음 -> 정렬 직후 곧바로 자유 드래그 가능, 직속 카드는 맨 앞 정돈)
function applyOneShotFolderSort(mode: FolderOneShotSort): void {
  const active = getActiveTab(state);
  if (!active?.snapshot) return;

  const hasRoot = active.snapshot.cards.some((c) => c.isRootFiles);
  const folderCards = active.snapshot.cards.filter((c) => !c.isRootFiles);
  if (folderCards.length < 2 && !hasRoot) return;

  pushUndoSnapshot(state, "폴더 1회 정렬");
  const sorted = [...folderCards];
  sorted.sort((a, b) => {
    switch (mode) {
      case "name-asc":
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      case "name-desc":
        return b.name.toLowerCase().localeCompare(a.name.toLowerCase());
      case "count-desc":
        return b.totalCount - a.totalCount || a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      case "modified-desc": {
        const maxA = a.items.reduce((m, i) => Math.max(m, i.modifiedMs), 0);
        const maxB = b.items.reduce((m, i) => Math.max(m, i.modifiedMs), 0);
        return maxB - maxA || a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      }
    }
  });

  const nextKeys = sorted.map((c) => c.path);
  if (hasRoot) nextKeys.unshift(ROOT_FILES_ORDER_KEY);
  state.folderOrder.set(active.rootPath, nextKeys);
  scheduleSave(state);
  showToast("폴더 1회 정렬 완료");
  renderAll();
}

// [ID 3.9] 현재 화면에 보이는 탭 루트들과 펼친 하위 폴더를 Rust 실시간 감시자에 동기화
function syncDirectoryWatcher(): void {
  const roots = new Set<string>();
  const active = getActiveTab(state);
  if (active?.rootPath) roots.add(active.rootPath);
  const secondary = getSecondaryTab(state);
  if (secondary?.rootPath) roots.add(secondary.rootPath);

  const extraSubfolders = Array.from(state.expandedSubfolders.keys());
  void watchDirectories(Array.from(roots), extraSubfolders);
}

// [ID 4.1.2] 현재 탭의 모든 카드에 프리셋/고정 상태를 일괄 적용 (+ Ctrl+Z 지원)
function applyBulkCardSize(action: string): void {
  const active = getActiveTab(state);
  if (!active?.snapshot) return;

  pushUndoSnapshot(state, "카드 크기 일괄 적용");
  for (const card of active.snapshot.cards) {
    if (action === "reset") {
      state.cardSizes.delete(card.path);
    } else if (action === "lock-all") {
      const cur = getCardSizeConfig(state, card.path);
      state.cardSizes.set(card.path, {
        preset: cur.preset === "inf" ? "l" : cur.preset,
        rows: cur.rows,
        locked: true,
      });
    } else if (action === "unlock-all") {
      const cur = getCardSizeConfig(state, card.path);
      state.cardSizes.set(card.path, { ...cur, locked: false });
    } else {
      const preset = action as CardSizePreset;
      const cur = getCardSizeConfig(state, card.path);
      state.cardSizes.set(card.path, {
        preset,
        locked: preset === "inf" ? false : Boolean(cur.locked),
      });
    }
  }
  scheduleSave(state);
  renderAll();
}

function renderToolbar(): void {
  toolbarEl.textContent = "";
  const active = getActiveTab(state);

  // [ID 4.4] 좌측 영역: 사이드바 토글 · 상위 폴더 · 굵은 루트 제목 (reference-ui.jpg 스타일)
  const left = document.createElement("div");
  left.className = "wfb-toolbar-left";

  const sidebarBtn = document.createElement("button");
  sidebarBtn.type = "button";
  sidebarBtn.className = `wfb-tool-btn${state.sidebarOpen ? " is-active" : ""}`;
  sidebarBtn.title = "좌측 베이스캠프 토글 (Ctrl+\\)";
  sidebarBtn.appendChild(createIcon("panel-left", 15));
  sidebarBtn.addEventListener("click", () => {
    state.sidebarOpen = !state.sidebarOpen;
    scheduleSave(state);
    renderAll();
  });
  left.appendChild(sidebarBtn);

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "wfb-tool-btn";
  upBtn.title = "상위 폴더로 이동 (Backspace)";
  upBtn.disabled = !active?.snapshot?.parentPath;
  upBtn.appendChild(createIcon("arrow-left", 15));
  upBtn.addEventListener("click", () => {
    const parent = active?.snapshot?.parentPath;
    if (active && parent) {
      void navigateTab(active.id, parent);
    }
  });
  left.appendChild(upBtn);

  const crumb = document.createElement("div");
  crumb.className = "wfb-root-crumb";
  crumb.title = active?.rootPath ?? "";
  const crumbTitle = document.createElement("span");
  crumbTitle.textContent = active?.title ?? "";
  crumb.appendChild(crumbTitle);

  if (active?.rootPath) {
    const sub = document.createElement("span");
    sub.className = "wfb-root-subpath";
    sub.textContent = active.rootPath;
    crumb.appendChild(sub);
  }
  left.appendChild(crumb);

  // [ID 4.4] 우측 영역: 캡슐형 Search 창 + 1px 선형 SVG 아이콘 툴바 + 커스텀 팝오버 (기본 <select> 배제)
  const right = document.createElement("div");
  right.className = "wfb-toolbar-right";

  const searchBox = document.createElement("label");
  searchBox.className = "wfb-search-box";
  searchBox.appendChild(createIcon("search", 13));
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "wfb-search-input";
  searchInput.placeholder = "Search...";
  searchInput.title = "보드 내 검색 (Step C에서 Rust 초성 검색 연결 예정)";
  searchBox.appendChild(searchInput);
  right.appendChild(searchBox);

  const fileSortBtn = document.createElement("button");
  fileSortBtn.type = "button";
  fileSortBtn.className = "wfb-tool-btn";
  fileSortBtn.title =
    state.fileSortMode === "modified"
      ? "파일 정렬: 최근 수정순 (클릭하여 이름순 전환)"
      : "파일 정렬: 이름순 (클릭하여 최근 수정순 전환)";
  fileSortBtn.appendChild(
    createIcon(state.fileSortMode === "modified" ? "clock" : "arrow-down-az", 15),
  );
  fileSortBtn.addEventListener("click", () => {
    state.fileSortMode = state.fileSortMode === "modified" ? "name" : "modified";
    scheduleSave(state);
    showToast(state.fileSortMode === "modified" ? "파일 정렬: 최근 수정순" : "파일 정렬: 이름순");
    renderAll();
  });
  right.appendChild(fileSortBtn);

  const folderSortBtn = document.createElement("button");
  folderSortBtn.type = "button";
  folderSortBtn.className = "wfb-tool-btn";
  folderSortBtn.title = "폴더 1회 정렬 (정렬 후 자유 드래그 가능)";
  folderSortBtn.appendChild(createIcon("arrow-up-down", 15));
  folderSortBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopoverMenu(folderSortBtn, [
      { id: "name-asc", label: "폴더 이름순 (A→Z)", onSelect: () => applyOneShotFolderSort("name-asc") },
      { id: "name-desc", label: "폴더 이름 역순 (Z→A)", onSelect: () => applyOneShotFolderSort("name-desc") },
      { id: "count-desc", label: "항목 많은 순", onSelect: () => applyOneShotFolderSort("count-desc") },
      { id: "modified-desc", label: "최근 수정 순", onSelect: () => applyOneShotFolderSort("modified-desc") },
    ]);
  });
  right.appendChild(folderSortBtn);

  const sep1 = document.createElement("div");
  sep1.className = "wfb-tool-sep";
  right.appendChild(sep1);

  const bulkSizeBtn = document.createElement("button");
  bulkSizeBtn.type = "button";
  bulkSizeBtn.className = "wfb-tool-btn";
  bulkSizeBtn.title = "카드 크기 일괄 적용 & 높이 강제 고정";
  bulkSizeBtn.appendChild(createIcon("layout-grid", 15));
  bulkSizeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopoverMenu(bulkSizeBtn, [
      { id: "s", label: "전체 소 (4줄)", onSelect: () => applyBulkCardSize("s") },
      { id: "m", label: "전체 중 (기본 15줄)", onSelect: () => applyBulkCardSize("m") },
      { id: "l", label: "전체 대 (1열 꽉참)", onSelect: () => applyBulkCardSize("l") },
      { id: "inf", label: "전체 ∞ (자동 확장)", onSelect: () => applyBulkCardSize("inf") },
      { id: "sep1", label: "", separator: true, onSelect: () => {} },
      { id: "lock-all", label: "전체 높이 강제 고정", icon: "lock", onSelect: () => applyBulkCardSize("lock-all") },
      { id: "unlock-all", label: "전체 높이 고정 해제", icon: "unlock", onSelect: () => applyBulkCardSize("unlock-all") },
      { id: "sep2", label: "", separator: true, onSelect: () => {} },
      { id: "reset", label: "기본 크기로 초기화", icon: "refresh-cw", onSelect: () => applyBulkCardSize("reset") },
    ]);
  });
  right.appendChild(bulkSizeBtn);

  if (state.columnWidth !== DEFAULT_COLUMN_WIDTH) {
    const colWidthBtn = document.createElement("button");
    colWidthBtn.type = "button";
    colWidthBtn.className = "wfb-tool-btn is-active";
    colWidthBtn.title = "열 너비 260px로 초기화";
    colWidthBtn.appendChild(createIcon("move-horizontal", 13));
    const wText = document.createElement("span");
    wText.textContent = `${state.columnWidth}`;
    colWidthBtn.appendChild(wText);
    colWidthBtn.addEventListener("click", () => {
      state.columnWidth = DEFAULT_COLUMN_WIDTH;
      scheduleSave(state);
      renderAll();
    });
    right.appendChild(colWidthBtn);
  }

  const dateBtn = document.createElement("button");
  dateBtn.type = "button";
  dateBtn.className = `wfb-tool-btn${state.showCompactDate ? " is-active" : ""}`;
  dateBtn.title = "카드 우측 5글자 압축 날짜 표시 토글 (M)";
  dateBtn.appendChild(createIcon("calendar", 15));
  dateBtn.addEventListener("click", () => {
    state.showCompactDate = !state.showCompactDate;
    scheduleSave(state);
    renderAll();
  });
  right.appendChild(dateBtn);

  // [ID 4.1.4] 2단계 이상 하위 폴더 세로 계층선 일괄 토글 (호버·포커스 카드에서 노출)
  const guidesBtn = document.createElement("button");
  guidesBtn.type = "button";
  guidesBtn.className = `wfb-tool-btn${state.showSubfolderGuides ? " is-active" : ""}`;
  guidesBtn.title = state.showSubfolderGuides
    ? "하위 폴더 세로 계층선: 켜짐 (호버·포커스 시 표시)"
    : "하위 폴더 세로 계층선: 꺼짐";
  guidesBtn.appendChild(createIcon("list-tree", 15));
  guidesBtn.addEventListener("click", () => {
    state.showSubfolderGuides = !state.showSubfolderGuides;
    scheduleSave(state);
    showToast(state.showSubfolderGuides ? "하위 폴더 계층선 켜짐" : "하위 폴더 계층선 꺼짐");
    renderAll();
  });
  right.appendChild(guidesBtn);

  // [ID 4.1.6] Flow 카드 상시 테두리·배경 표시 토글 (원본 플러그인 [ID 6.5.107] 계승)
  const bordersBtn = document.createElement("button");
  bordersBtn.type = "button";
  bordersBtn.className = `wfb-tool-btn${state.showCardBorders ? " is-active" : ""}`;
  bordersBtn.title = state.showCardBorders
    ? "카드 테두리·배경: 상시 표시 (클릭하여 미니멀 모드로 전환)"
    : "카드 테두리·배경: 포커스 시만 표시 (클릭하여 상시 표시)";
  bordersBtn.appendChild(createIcon("square", 14));
  bordersBtn.addEventListener("click", () => {
    state.showCardBorders = !state.showCardBorders;
    scheduleSave(state);
    showToast(state.showCardBorders ? "카드 테두리·배경: 상시 표시" : "카드 테두리·배경: 포커스 시만");
    renderAll();
  });
  right.appendChild(bordersBtn);

  // [ID 4.8] 다크/라이트/시스템 테마 3단계 순환 버튼
  const themeBtn = document.createElement("button");
  themeBtn.type = "button";
  themeBtn.className = "wfb-tool-btn";
  const themeIcon =
    state.theme === "dark" ? "moon" : state.theme === "light" ? "sun" : "monitor";
  const themeLabel =
    state.theme === "dark" ? "다크 모드" : state.theme === "light" ? "라이트 모드" : "시스템 테마";
  themeBtn.title = `테마: ${themeLabel} (클릭하여 전환)`;
  themeBtn.appendChild(createIcon(themeIcon, 15));
  themeBtn.addEventListener("click", () => {
    state.theme =
      state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
    applyTheme();
    scheduleSave(state);
    const nextLabel =
      state.theme === "dark" ? "다크 모드" : state.theme === "light" ? "라이트 모드" : "시스템 테마";
    showToast(`테마: ${nextLabel}`);
    renderToolbar();
  });
  right.appendChild(themeBtn);

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "wfb-tool-btn";
  refreshBtn.title = "새로고침 (F5)";
  refreshBtn.appendChild(createIcon("refresh-cw", 14));
  refreshBtn.addEventListener("click", () => {
    if (active) void refreshTabQuietly(active.id);
  });
  right.appendChild(refreshBtn);

  toolbarEl.appendChild(left);
  toolbarEl.appendChild(right);
}

function createBoardCallbacks(): FlowBoardCallbacks {
  return {
    onFocusPane: (tabId) => {
      if (state.activeTabId !== tabId) {
        state.secondaryTabId = state.activeTabId;
        state.activeTabId = tabId;
        scheduleSave(state);
        renderAll();
      }
    },
    onEnterFolder: (tabId, folderPath, folderName, forceNewTab) => {
      enterFolder(tabId, folderPath, folderName, forceNewTab);
    },
    onOpenFile: (entry: FsEntry) => {
      void openItem(entry.path);
    },
    onToggleCardCollapse: (cardPath) => {
      toggleCardCollapse(cardPath);
    },
    onToggleSubfolder: (folderPath) => {
      void toggleSubfolder(folderPath);
    },
    onInspectEntry: (entry) => {
      state.inspectedEntry = entry;
      renderStatusBar(statusBarEl, state);
    },
    onFocusCardItem: (tabId, cardPath, itemPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      tab.focusedCardPath = cardPath;
      tab.focusedItemPath = itemPath;
      state.inspectedEntry = findEntryByPath(state, tab, itemPath);
      // [ID 4.1.5] 마우스 클릭 시 scrollIntoView 비활성 -> 우측 끝 카드 클릭할 때 불필요한 가로 점프 방지
      applyFocusDom(boardPanesEl, tab, false);
      renderStatusBar(statusBarEl, state);
    },
    onUpdateCardSize: (cardPath, config) => {
      pushUndoSnapshot(state, "카드 크기 변경");
      state.cardSizes.set(cardPath, config);
      scheduleSave(state);
      renderAll();
    },
    onColumnWidthChange: (width) => {
      state.columnWidth = width;
      scheduleSave(state);
      renderToolbar();
    },
    onReorderFolderCard: (rootPath, fromCardPath, toCardPath) => {
      reorderFolderCard(rootPath, fromCardPath, toCardPath);
    },
    onTogglePinItem: (parentPath, itemPath) => {
      togglePinItem(parentPath, itemPath);
    },
    onReorderPinnedItem: (parentPath, fromItemPath, toItemPath) => {
      reorderPinnedItem(parentPath, fromItemPath, toItemPath);
    },
  };
}

function renderAll(): void {
  applyTheme();
  appEl.classList.toggle("has-subfolder-guides", state.showSubfolderGuides);
  appEl.classList.toggle("has-card-borders", state.showCardBorders);

  renderTabBar(tabBarEl, state, {
    onSelectTab: (tabId) => {
      state.activeTabId = tabId;
      const active = getActiveTab(state);
      state.inspectedEntry = findEntryByPath(state, active, active?.focusedItemPath ?? null);
      scheduleSave(state);
      renderAll();
      syncDirectoryWatcher();
    },
    onCloseTab: (tabId) => closeTab(tabId),
    onTogglePinTab: (tabId) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (tab) {
        tab.pinned = !tab.pinned;
        scheduleSave(state);
        renderAll();
      }
    },
    onNewTab: () => {
      const root = state.basecamp?.defaultRoot ?? ".";
      void openTab(root, "새 탭", false);
    },
    onToggleSplit: () => {
      if (!state.splitEnabled && state.tabs.length < 2) {
        const active = getActiveTab(state);
        if (active) {
          state.splitEnabled = true;
          scheduleSave(state);
          void openTab(active.rootPath, active.title, false, true);
          return;
        }
      }
      state.splitEnabled = !state.splitEnabled;
      if (state.splitEnabled && !getSecondaryTab(state)) {
        const other = state.tabs.find((t) => t.id !== state.activeTabId);
        state.secondaryTabId = other?.id ?? null;
      }
      scheduleSave(state);
      renderAll();
      syncDirectoryWatcher();
    },
  });

  renderToolbar();

  renderSidebar(sidebarEl, state, {
    onNavigate: (path, label, openInNewTab) => {
      const active = getActiveTab(state);
      if (openInNewTab || !active) {
        void openTab(path, label, false);
      } else {
        void navigateTab(active.id, path, label);
      }
    },
    onAddCurrentToFavorites: () => {
      const active = getActiveTab(state);
      if (!active) return;
      if (state.favorites.some((f) => f.path === active.rootPath)) {
        showToast("이미 즐겨찾기에 등록되어 있습니다");
        return;
      }
      state.favorites.push({
        id: `fav-${Date.now()}`,
        label: active.title,
        path: active.rootPath,
        kind: "favorite",
      });
      scheduleSave(state);
      showToast(`즐겨찾기 추가: ${active.title}`);
      renderAll();
    },
    onRemoveFavorite: (path) => {
      state.favorites = state.favorites.filter((f) => f.path !== path);
      scheduleSave(state);
      renderAll();
    },
    onOpenRecycleBin: () => {
      void openRecycleBin();
    },
  });

  renderBoardPanes(boardPanesEl, state, createBoardCallbacks());

  renderStatusBar(statusBarEl, state);
}

function enterFolder(tabId: string, folderPath: string, folderName: string, forceNewTab: boolean): void {
  const tab = state.tabs.find((t) => t.id === tabId);
  const shouldOpenNewTab = forceNewTab || Boolean(tab?.pinned && state.pinnedTabOpensNewTab);
  if (shouldOpenNewTab) {
    void openTab(folderPath, folderName, false);
  } else {
    void navigateTab(tabId, folderPath, folderName);
  }
}

function toggleCardCollapse(cardPath: string): void {
  if (state.collapsedCards.has(cardPath)) {
    state.collapsedCards.delete(cardPath);
  } else {
    state.collapsedCards.add(cardPath);
  }
  scheduleSave(state);
  renderAll();
}

async function navigateTab(tabId: string, rootPath: string, titleOverride?: string): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  tab.rootPath = rootPath;
  if (titleOverride) tab.title = titleOverride;
  tab.loading = true;
  tab.error = null;
  tab.focusedCardPath = null;
  tab.focusedItemPath = null;
  renderAll();

  try {
    const snapshot = await loadBoardSnapshot(rootPath);
    tab.snapshot = snapshot;
    tab.title = titleOverride ?? snapshot.rootName;
    tab.loading = false;
  } catch (err) {
    tab.loading = false;
    tab.error = String(err);
  }
  scheduleSave(state);
  renderAll();
  syncDirectoryWatcher();
}

// [ID 3.9] 실시간 감시 이벤트 수신 시 포커스·스크롤·펼친 폴더를 유지한 채 백그라운드 무깜빡임 갱신
async function refreshTabQuietly(tabId: string): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || tab.loading) return;

  try {
    const snapshot = await loadBoardSnapshot(tab.rootPath);
    tab.snapshot = snapshot;
    tab.error = null;

    const expandedPaths = Array.from(state.expandedSubfolders.keys());
    await Promise.all(
      expandedPaths.map(async (subPath) => {
        try {
          const children = await readFolderChildren(subPath);
          state.expandedSubfolders.set(subPath, children);
        } catch {
          state.expandedSubfolders.delete(subPath);
        }
      }),
    );

    renderAll();
    syncDirectoryWatcher();
  } catch {
    // 일시적 잠금/이동 중 오류는 무시하고 다음 이벤트에 복구
  }
}

async function openTab(
  rootPath: string,
  title: string,
  pinned: boolean,
  asSecondary = false,
): Promise<void> {
  const tab = createTab(rootPath, title, pinned);
  state.tabs.push(tab);
  if (asSecondary) {
    state.secondaryTabId = tab.id;
  } else {
    state.activeTabId = tab.id;
  }
  await navigateTab(tab.id, rootPath, title);
}

function closeTab(tabId: string): void {
  if (state.tabs.length <= 1) return;
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  state.tabs.splice(idx, 1);

  if (state.activeTabId === tabId) {
    state.activeTabId = state.tabs[Math.max(0, idx - 1)]?.id ?? null;
  }
  if (state.secondaryTabId === tabId) {
    state.secondaryTabId = state.tabs.find((t) => t.id !== state.activeTabId)?.id ?? null;
    if (!state.secondaryTabId) state.splitEnabled = false;
  }
  scheduleSave(state);
  renderAll();
  syncDirectoryWatcher();
}

async function toggleSubfolder(folderPath: string): Promise<void> {
  if (state.expandedSubfolders.has(folderPath)) {
    state.expandedSubfolders.delete(folderPath);
    renderAll();
    syncDirectoryWatcher();
    return;
  }
  try {
    const children = await readFolderChildren(folderPath);
    state.expandedSubfolders.set(folderPath, children);
  } catch {
    state.expandedSubfolders.set(folderPath, []);
  }
  renderAll();
  syncDirectoryWatcher();
}

async function bootstrap(): Promise<void> {
  applyTheme();
  bindKeyboardNavigation(state, {
    boardPanesEl,
    onFocusUpdated: () => renderStatusBar(statusBarEl, state),
    onOpenFilePath: (path) => void openItem(path),
    onEnterFolder: (tabId, folderPath, folderName, forceNewTab) =>
      enterFolder(tabId, folderPath, folderName, forceNewTab),
    onToggleCardCollapse: (cardPath) => toggleCardCollapse(cardPath),
    onToggleSubfolder: (folderPath) => void toggleSubfolder(folderPath),
    onToggleCardHeightLock: (cardPath) => {
      pushUndoSnapshot(state, "카드 높이 고정 토글");
      const cur = getCardSizeConfig(state, cardPath);
      const nextLocked = !cur.locked;
      state.cardSizes.set(cardPath, {
        preset: nextLocked && cur.preset === "inf" ? "l" : cur.preset,
        rows: cur.rows,
        locked: nextLocked,
      });
      scheduleSave(state);
      renderAll();
    },
    onScrollCardWindow: (tabId, cardPath, deltaRows) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      const card = tab?.snapshot?.cards.find((c) => c.path === cardPath);
      if (!tab || !card) return false;
      const paneEl = boardPanesEl.querySelector<HTMLElement>(
        `.wfb-pane[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      const cardEl = paneEl?.querySelector<HTMLElement>(
        `.wfb-card[data-card-path="${CSS.escape(cardPath)}"]`,
      );
      if (!paneEl || !cardEl) return false;
      return scrollCardWindowInPlace(
        cardEl,
        card,
        tab,
        paneEl.clientHeight || window.innerHeight - 100,
        deltaRows,
        state,
        createBoardCallbacks(),
      );
    },
    onMoveFolderCardByDelta: (rootPath, cardPath, delta) =>
      moveFolderCardByDelta(rootPath, cardPath, delta),
    onTogglePinFocusedItem: (parentPath, itemPath) => togglePinItem(parentPath, itemPath),
    onOpenHighlightPalette: (anchorEl, targetPath) => {
      highlightPalette.open(anchorEl, targetPath, state.highlights.get(targetPath) ?? null);
    },
    onToggleBoldTarget: (targetPath) => toggleBold(targetPath),
    onUndo: () => {
      const undone = popUndoSnapshot(state);
      if (undone) {
        showToast(`실행 취소: ${undone}`);
        renderAll();
      }
    },
    onHandleOverlayKey: (e) => highlightPalette.handleKey(e),
    onGoParent: () => {
      const active = getActiveTab(state);
      const parent = active?.snapshot?.parentPath;
      if (active && parent) void navigateTab(active.id, parent);
    },
    onRefresh: () => {
      const active = getActiveTab(state);
      if (active) void refreshTabQuietly(active.id);
    },
    onToggleSidebar: () => {
      state.sidebarOpen = !state.sidebarOpen;
      scheduleSave(state);
      renderAll();
    },
    onToggleCompactDate: () => {
      state.showCompactDate = !state.showCompactDate;
      scheduleSave(state);
      renderAll();
    },
    onNewTab: () => {
      const root = state.basecamp?.defaultRoot ?? ".";
      void openTab(root, "새 탭", false);
    },
    onCloseActiveTab: () => {
      const active = getActiveTab(state);
      if (active && !active.pinned && state.tabs.length > 1) {
        closeTab(active.id);
      }
    },
    onSwitchTabByIndex: (idx) => {
      const target = state.tabs[idx];
      if (target) {
        state.activeTabId = target.id;
        scheduleSave(state);
        renderAll();
        syncDirectoryWatcher();
      }
    },
    onCycleTab: (delta) => {
      if (state.tabs.length <= 1) return;
      const cur = state.tabs.findIndex((t) => t.id === state.activeTabId);
      const next = (cur + delta + state.tabs.length) % state.tabs.length;
      state.activeTabId = state.tabs[next].id;
      scheduleSave(state);
      renderAll();
      syncDirectoryWatcher();
    },
  });

  // [ID 3.9] 실시간 파일시스템 변경 이벤트 수신 -> 영향받은 활성/보조 탭 즉시 무깜빡임 갱신
  await onFsChanged((watchedRoots) => {
    const active = getActiveTab(state);
    if (active && watchedRoots.includes(active.rootPath)) {
      void refreshTabQuietly(active.id);
    }
    const secondary = getSecondaryTab(state);
    if (secondary && secondary.id !== active?.id && watchedRoots.includes(secondary.rootPath)) {
      void refreshTabQuietly(secondary.id);
    }
  });

  state.basecamp = await getBasecampInfo();
  const persisted = await hydratePersistedState(state);

  if (state.favorites.length === 0) {
    state.favorites = [...state.basecamp.favorites];
  }

  // [ID 7.1] 저장된 탭 복원 또는 첫 실행 시 바탕화면 고정 허브 탭 오픈
  if (persisted && Array.isArray(persisted.tabs) && persisted.tabs.length > 0) {
    for (const savedTab of persisted.tabs) {
      const tab = createTab(savedTab.rootPath, savedTab.title, savedTab.pinned);
      state.tabs.push(tab);
    }
    const activeIdx = Math.max(0, Math.min(state.tabs.length - 1, persisted.activeTabIndex ?? 0));
    state.activeTabId = state.tabs[activeIdx].id;
    if (state.splitEnabled && state.tabs.length >= 2) {
      const other = state.tabs.find((t) => t.id !== state.activeTabId);
      state.secondaryTabId = other?.id ?? null;
    } else {
      state.splitEnabled = false;
    }
    await Promise.all(state.tabs.map((t) => navigateTab(t.id, t.rootPath, t.title)));
  } else {
    const firstFav = state.favorites[0];
    await openTab(
      firstFav?.path ?? state.basecamp.defaultRoot,
      firstFav?.label ?? "바탕화면",
      true,
    );
  }

  // [ID 4.1] 창 높이·너비 변경 시 '대(1열 꽉참)' 줄 수 및 열 경계 리사이저 자동 재계산
  let resizeTimer: number | null = null;
  const ro = new ResizeObserver(() => {
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      if (state.tabs.length > 0) renderAll();
    }, 120);
  });
  ro.observe(boardPanesEl);

  // [ID 7.2] 기동 3초 뒤 유휴 시점에 14일 유예 고아 경로 자동 정리(GC) 실행
  window.setTimeout(() => {
    void runOrphanGcIfDue(state);
  }, 3000);
}

void bootstrap();
