import "./styles/main.css";

import {
  getBasecampInfo,
  loadBoardSnapshot,
  openItem,
  openRecycleBin,
  readFolderChildren,
} from "./services/ipc";
import { createInitialState, createTab, getActiveTab, getSecondaryTab } from "./state/store";
import type { FsEntry } from "./types";
import { renderBoardPanes } from "./ui/flow-board";
import { renderSidebar } from "./ui/sidebar";
import { renderStatusBar } from "./ui/status-bar";
import { renderTabBar } from "./ui/tab-bar";

const state = createInitialState();

const tabBarEl = document.getElementById("tab-bar")!;
const toolbarEl = document.getElementById("toolbar")!;
const sidebarEl = document.getElementById("sidebar")!;
const boardPanesEl = document.getElementById("board-panes")!;
const statusBarEl = document.getElementById("status-bar")!;

function renderToolbar(): void {
  toolbarEl.textContent = "";
  const active = getActiveTab(state);

  const sidebarBtn = document.createElement("button");
  sidebarBtn.type = "button";
  sidebarBtn.className = `wfb-icon-btn${state.sidebarOpen ? " is-active" : ""}`;
  sidebarBtn.textContent = "☰";
  sidebarBtn.title = "좌측 베이스캠프 토글 (Ctrl+\\)";
  sidebarBtn.addEventListener("click", () => {
    state.sidebarOpen = !state.sidebarOpen;
    renderAll();
  });
  toolbarEl.appendChild(sidebarBtn);

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "wfb-icon-btn";
  upBtn.textContent = "↑ 상위";
  upBtn.title = "상위 폴더로 이동 (Backspace)";
  upBtn.disabled = !active?.snapshot?.parentPath;
  upBtn.addEventListener("click", () => {
    const parent = active?.snapshot?.parentPath;
    if (active && parent) {
      void navigateTab(active.id, parent);
    }
  });
  toolbarEl.appendChild(upBtn);

  const breadcrumb = document.createElement("div");
  breadcrumb.className = "wfb-breadcrumb";
  breadcrumb.textContent = active?.rootPath ?? "";
  breadcrumb.title = active?.rootPath ?? "";
  toolbarEl.appendChild(breadcrumb);

  const dateBtn = document.createElement("button");
  dateBtn.type = "button";
  dateBtn.className = `wfb-icon-btn${state.showCompactDate ? " is-active" : ""}`;
  dateBtn.textContent = "날짜";
  dateBtn.title = "카드 우측 5글자 압축 날짜 표시 토글 (M)";
  dateBtn.addEventListener("click", () => {
    state.showCompactDate = !state.showCompactDate;
    renderAll();
  });
  toolbarEl.appendChild(dateBtn);

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "wfb-icon-btn";
  refreshBtn.textContent = "↻";
  refreshBtn.title = "새로고침 (F5)";
  refreshBtn.addEventListener("click", () => {
    if (active) void navigateTab(active.id, active.rootPath);
  });
  toolbarEl.appendChild(refreshBtn);
}

function renderAll(): void {
  renderTabBar(tabBarEl, state, {
    onSelectTab: (tabId) => {
      state.activeTabId = tabId;
      state.inspectedEntry = null;
      renderAll();
    },
    onCloseTab: (tabId) => closeTab(tabId),
    onTogglePinTab: (tabId) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (tab) {
        tab.pinned = !tab.pinned;
        renderAll();
      }
    },
    onNewTab: () => {
      const root = state.basecamp?.defaultRoot ?? ".";
      void openTab(root, "새 탭", false);
    },
    onToggleSplit: () => {
      if (!state.splitEnabled && state.tabs.length < 2) {
        // [ID 4.4] 탭이 1개뿐일 때 2분할 켜면 현재 경로를 복제해 즉시 2분할 시작
        const active = getActiveTab(state);
        if (active) {
          state.splitEnabled = true;
          void openTab(active.rootPath, active.title, false, true);
          return;
        }
      }
      state.splitEnabled = !state.splitEnabled;
      if (state.splitEnabled && !getSecondaryTab(state)) {
        const other = state.tabs.find((t) => t.id !== state.activeTabId);
        state.secondaryTabId = other?.id ?? null;
      }
      renderAll();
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
    onOpenRecycleBin: () => {
      void openRecycleBin();
    },
  });

  renderBoardPanes(boardPanesEl, state, {
    onFocusPane: (tabId) => {
      if (state.activeTabId !== tabId) {
        state.secondaryTabId = state.activeTabId;
        state.activeTabId = tabId;
        renderAll();
      }
    },
    onEnterFolder: (tabId, folderPath, folderName, forceNewTab) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      // [ID 4.5] 고정 루트 탭에서 1단계 폴더 진입 시 옵션에 따라 자동으로 새 탭 생성 -> 루트 허브 보존
      const shouldOpenNewTab = forceNewTab || Boolean(tab?.pinned && state.pinnedTabOpensNewTab);
      if (shouldOpenNewTab) {
        void openTab(folderPath, folderName, false);
      } else {
        void navigateTab(tabId, folderPath, folderName);
      }
    },
    onOpenFile: (entry: FsEntry) => {
      void openItem(entry.path);
    },
    onToggleCardCollapse: (cardPath) => {
      if (state.collapsedCards.has(cardPath)) {
        state.collapsedCards.delete(cardPath);
      } else {
        state.collapsedCards.add(cardPath);
      }
      renderAll();
    },
    onToggleSubfolder: (folderPath) => {
      void toggleSubfolder(folderPath);
    },
    onInspectEntry: (entry) => {
      state.inspectedEntry = entry;
      // [ID 4.7] 호버 시 상태바만 즉시 갱신 (보드 전체 재렌더링 방지)
      renderStatusBar(statusBarEl, state);
    },
    onFocusCardItem: (tabId, cardPath, itemPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      tab.focusedCardPath = cardPath;
      tab.focusedItemPath = itemPath;
      renderAll();
    },
  });

  renderStatusBar(statusBarEl, state);
}

async function navigateTab(tabId: string, rootPath: string, titleOverride?: string): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  tab.rootPath = rootPath;
  if (titleOverride) tab.title = titleOverride;
  tab.loading = true;
  tab.error = null;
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
  renderAll();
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
  renderAll();
}

async function toggleSubfolder(folderPath: string): Promise<void> {
  if (state.expandedSubfolders.has(folderPath)) {
    state.expandedSubfolders.delete(folderPath);
    renderAll();
    return;
  }
  try {
    const children = await readFolderChildren(folderPath);
    state.expandedSubfolders.set(folderPath, children);
  } catch {
    state.expandedSubfolders.set(folderPath, []);
  }
  renderAll();
}

// [ID 5.2] 한글 IME 무관 물리 키코드(e.code) 기반 핵심 단축키
function bindGlobalKeys(): void {
  window.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
      return;
    }

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.code === "Backslash") {
      e.preventDefault();
      state.sidebarOpen = !state.sidebarOpen;
      renderAll();
      return;
    }

    if (mod && e.code === "KeyT") {
      e.preventDefault();
      const root = state.basecamp?.defaultRoot ?? ".";
      void openTab(root, "새 탭", false);
      return;
    }

    if (mod && e.code === "KeyW") {
      const active = getActiveTab(state);
      if (active && !active.pinned && state.tabs.length > 1) {
        e.preventDefault();
        closeTab(active.id);
      }
      return;
    }

    if (!mod && !e.altKey && e.code === "KeyM") {
      e.preventDefault();
      state.showCompactDate = !state.showCompactDate;
      renderAll();
      return;
    }

    if (!mod && e.code === "Backspace") {
      const active = getActiveTab(state);
      const parent = active?.snapshot?.parentPath;
      if (active && parent) {
        e.preventDefault();
        void navigateTab(active.id, parent);
      }
    }
  });
}

async function bootstrap(): Promise<void> {
  bindGlobalKeys();
  state.basecamp = await getBasecampInfo();

  // [ID 4.3] 첫 실행 시 기본 바탕화면 탭을 '고정 루트 허브 탭'으로 오픈
  const firstFav = state.basecamp.favorites[0];
  await openTab(
    firstFav?.path ?? state.basecamp.defaultRoot,
    firstFav?.label ?? "바탕화면",
    true,
  );
}

void bootstrap();
