import "./styles/main.css";

import {
  clearClipboardFiles,
  copyEntries,
  createFolderMemo,
  createNewFile,
  createNewFolder,
  ensureKoreanIme,
  getBasecampInfo,
  getClipboardFiles,
  hideMainWindow,
  loadBoardSnapshot,
  moveEntries,
  onBoardSummoned,
  onFsChanged,
  openItem,
  openRecycleBin,
  readFolderChildren,
  renameEntry,
  resolveNavigationPath,
  revealItem,
  setClipboardFiles,
  setGlobalHotkey,
  setTraySuspendEnabled,
  showNativeContextMenu,
  startExternalDrag,
  trashEntries,
  warmupWorkspaceSearch,
  watchDirectories,
  writeFolderMemo,
} from "./services/ipc";
import {
  hydratePersistedState,
  popUndoSnapshot,
  pushUndoSnapshot,
  remapMetadataPaths,
  runOrphanGcIfDue,
  scheduleSave,
} from "./state/persistence";
import type { CarryDirection } from "./state/store";
import {
  ROOT_FILES_ORDER_KEY,
  ROOT_FILES_STATE_PREFIX,
  cardWindowKey,
  createInitialState,
  createTab,
  findEntryByPath,
  flattenCardRows,
  getActiveTab,
  getCardOrderKey,
  getCardSizeConfig,
  getCardStateKey,
  getCardStyleKey,
  getDetailOrderedEntries,
  getOrderedCards,
  isItemPinned,
  resolveEffectiveLanguage,
  resolveFolderSortMode,
  resolveFolderViewMode,
} from "./state/store";
import type {
  BoardSnapshot,
  CardSizePreset,
  DetailSortKey,
  FolderCard,
  FolderOneShotSort,
  FolderViewMode,
  FsEntry,
  HighlightColor,
  SearchHit,
} from "./types";
import type { ContextMenuItem } from "./ui/context-menu";
import { closeContextMenu, isContextMenuOpen, openContextMenu } from "./ui/context-menu";
import type { ContextMenuTarget, FlowBoardCallbacks } from "./ui/flow-board";
import { computeCardRowLimit, renderBoardPanes, scrollCardWindowInPlace } from "./ui/flow-board";
import { createHighlightPalette } from "./ui/highlight-palette";
import { createIcon } from "./ui/icons";
import { applyFocusDom, bindKeyboardNavigation, focusBoardFromOutside } from "./ui/keyboard";
import { closeNameModal, isNameModalOpen, openNamePromptModal } from "./ui/name-modal";
import { bindPointerDrag } from "./ui/pointer-drag";
import { closePopoverMenu, isPopoverMenuOpen, togglePopoverMenu } from "./ui/popover";
import { createSearchController } from "./ui/search-overlay";
import {
  closeSettingsModal,
  handleSettingsModalKey,
  isSettingsModalOpen,
  toggleSettingsModal,
} from "./ui/settings-modal";
import { closeShortcutModal, isShortcutModalOpen, toggleShortcutModal } from "./ui/shortcut-modal";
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

// [ID 6.6 / 6.7] 다중 선택 / Alt 들고 이동 플로팅 바 (필요할 때만 표시)
const floatingBarEl = document.createElement("div");
floatingBarEl.className = "wfb-floating-bar is-hidden";
appEl.appendChild(floatingBarEl);

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme(): void {
  const resolved =
    state.theme === "system" ? (darkMediaQuery.matches ? "dark" : "light") : state.theme;
  document.documentElement.dataset.theme = resolved;
}

darkMediaQuery.addEventListener("change", () => {
  if (state.theme === "system") applyTheme();
});

let toastTimer: number | null = null;
// [ID 3.10] 상단 브레드크럼 <-> 인라인 주소창 전환 상태
let addressBarEditing = false;

function showToast(message: string): void {
  state.toastMessage = message;
  renderStatusBar(statusBarEl, state);
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    state.toastMessage = null;
    renderStatusBar(statusBarEl, state);
  }, 2200);
}

function getParentDir(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : "";
}

// [ID 6.6] 현재 작업 대상 경로 목록 추출 (다중 선택 중이면 선택 전체, 아니면 단일 포커스 대상)
// [ID 6.6] 부모 폴더와 그 하위 항목이 함께 다중 선택된 경우 하위 경로를 자동 중복 제거 -> 이동·삭제 충돌 차단
function dedupeNestedPaths(paths: string[]): string[] {
  if (paths.length <= 1) return paths;
  const normalized = paths.map((raw) => ({ raw, norm: normalizePathKey(raw) }));
  normalized.sort((a, b) => a.norm.length - b.norm.length);
  const kept: Array<{ raw: string; norm: string }> = [];
  for (const item of normalized) {
    const covered = kept.some(
      (parent) => item.norm === parent.norm || item.norm.startsWith(`${parent.norm}/`),
    );
    if (!covered) kept.push(item);
  }
  return kept.map((k) => k.raw);
}

function resolveActionPaths(fallbackPath: string | null): string[] {
  if (state.selectedPaths.size > 0) {
    if (!fallbackPath || state.selectedPaths.has(fallbackPath)) {
      return dedupeNestedPaths(Array.from(state.selectedPaths));
    }
  }
  return fallbackPath ? [fallbackPath] : [];
}

// [ID 6.5] 새 파일/폴더/붙여넣기 대상 디렉토리 판별
function resolveFocusedTargetDir(): string | null {
  const active = getActiveTab(state);
  if (!active) return null;
  if (active.focusedItemPath) {
    const entry = findEntryByPath(state, active, active.focusedItemPath);
    if (entry?.isDir) return entry.path;
    const parent = getParentDir(active.focusedItemPath);
    if (parent) return parent;
  }
  const focusedCard = active.snapshot?.cards.find((c) => c.path === active.focusedCardPath);
  if (focusedCard?.isMemo) return active.rootPath;
  return active.focusedCardPath ?? active.rootPath;
}

// [ID 4.9] 폴더 메모 자동 저장 타이머 · 편집 중 보류된 watcher 새로고침 큐
let memoSaveTimer: number | null = null;
const pendingRefreshTabIds = new Set<string>();

function updateMemoStatusBadgeDom(
  tabId: string,
  cardPath: string,
  label: string,
  isEditing: boolean,
): void {
  const badge = boardPanesEl.querySelector<HTMLElement>(
    `.wfb-pane[data-tab-id="${CSS.escape(tabId)}"] .wfb-card[data-card-path="${CSS.escape(cardPath)}"] .wfb-memo-status`,
  );
  if (!badge) return;
  badge.textContent = label;
  badge.classList.toggle("is-editing", isEditing);
}

function syncMemoCardSnapshot(tabId: string, filePath: string, content: string): void {
  const tab = state.tabs.find((t) => t.id === tabId);
  const card = tab?.snapshot?.cards.find((c) => c.isMemo && c.path === filePath);
  if (!card) return;
  card.memoContent = content;
  card.totalCount = content.length === 0 ? 0 : content.split("\n").length;
}

// [ID 4.9] 폴더 메모 즉시 디스크 저장 (변경 없으면 스킵, exitAfter=true 시 보기 모드 복귀 + 보류 새로고침 실행)
async function flushMemoSave(exitAfter = false): Promise<void> {
  if (memoSaveTimer !== null) {
    window.clearTimeout(memoSaveTimer);
    memoSaveTimer = null;
  }
  const editor = state.memoEditor;
  if (!editor) return;

  const { tabId, rootPath, filePath, draft, savedContent } = editor;
  if (editor.dirty || draft !== savedContent) {
    editor.status = "saving";
    updateMemoStatusBadgeDom(tabId, filePath, "저장 중", true);
    try {
      await writeFolderMemo(rootPath, draft);
      syncMemoCardSnapshot(tabId, filePath, draft);
      if (state.memoEditor && state.memoEditor.filePath === filePath && state.memoEditor.tabId === tabId) {
        state.memoEditor.savedContent = draft;
        state.memoEditor.dirty = state.memoEditor.draft !== draft;
        state.memoEditor.status = state.memoEditor.dirty ? "editing" : "saved";
        if (!exitAfter) {
          updateMemoStatusBadgeDom(
            tabId,
            filePath,
            state.memoEditor.dirty ? "편집 중" : "저장됨",
            true,
          );
        }
      }
    } catch (err) {
      if (state.memoEditor && state.memoEditor.filePath === filePath) {
        state.memoEditor.status = "error";
        updateMemoStatusBadgeDom(tabId, filePath, "저장 실패", true);
      }
      showToast(`폴더 메모 저장 실패: ${String(err)}`);
    }
  } else {
    syncMemoCardSnapshot(tabId, filePath, draft);
  }

  if (exitAfter && state.memoEditor && state.memoEditor.filePath === filePath && state.memoEditor.tabId === tabId) {
    state.memoEditor = null;
    renderAll();
    if (pendingRefreshTabIds.size > 0) {
      const queued = Array.from(pendingRefreshTabIds);
      pendingRefreshTabIds.clear();
      for (const tid of queued) {
        void refreshTabQuietly(tid);
      }
    }
  }
}

// [ID 4.9] 폴더 메모 편집 시작 (접혀 있으면 자동 펼침 + 기존 편집 중 메모는 안전 저장)
function startEditMemoCard(tabId: string, cardPath: string): void {
  const tab = state.tabs.find((t) => t.id === tabId);
  const card = tab?.snapshot?.cards.find((c) => c.isMemo && c.path === cardPath);
  if (!tab || !card) return;
  if (card.memoReadOnlyReason) {
    showToast("이 메모는 읽기 전용입니다. 메모장으로 열어 편집해 주세요.");
    return;
  }
  if (state.memoEditor && (state.memoEditor.tabId !== tabId || state.memoEditor.filePath !== cardPath)) {
    void flushMemoSave(true);
  }
  if (state.memoEditor && state.memoEditor.tabId === tabId && state.memoEditor.filePath === cardPath) {
    return;
  }

  const cardStateKey = getCardStateKey(card);
  if (state.collapsedCards.has(cardStateKey)) {
    state.collapsedCards.delete(cardStateKey);
    scheduleSave(state);
  }

  tab.focusedCardPath = card.path;
  tab.focusedItemPath = null;
  const initial = card.memoContent ?? "";
  state.memoEditor = {
    tabId,
    rootPath: tab.rootPath,
    filePath: card.path,
    draft: initial,
    savedContent: initial,
    dirty: false,
    status: "editing",
  };
  renderAll();
}

function handleMemoDraftChange(tabId: string, card: FolderCard, value: string): void {
  if (!state.memoEditor || state.memoEditor.tabId !== tabId || state.memoEditor.filePath !== card.path) {
    return;
  }
  state.memoEditor.draft = value;
  state.memoEditor.dirty = value !== state.memoEditor.savedContent;
  state.memoEditor.status = "editing";
  syncMemoCardSnapshot(tabId, card.path, value);
  updateMemoStatusBadgeDom(tabId, card.path, "편집 중", true);

  if (memoSaveTimer !== null) {
    window.clearTimeout(memoSaveTimer);
  }
  memoSaveTimer = window.setTimeout(() => {
    memoSaveTimer = null;
    void flushMemoSave(false);
  }, 450);
}

function handleCommitEditMemo(tabId: string, card: FolderCard, value: string): void {
  if (!state.memoEditor || state.memoEditor.tabId !== tabId || state.memoEditor.filePath !== card.path) {
    return;
  }
  state.memoEditor.draft = value;
  state.memoEditor.dirty = value !== state.memoEditor.savedContent;
  void flushMemoSave(true);
}

// [ID 4.9] 우클릭 '폴더 메모 추가/편집' -> folder_memo.txt 생성 후 즉시 메모 카드 생성 및 편집 진입
async function createOrEditFolderMemo(tabId: string): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const existing = tab.snapshot?.cards.find((c) => c.isMemo);
  if (existing) {
    startEditMemoCard(tabId, existing.path);
    return;
  }
  try {
    const memoPath = await createFolderMemo(tab.rootPath);
    await refreshTabQuietly(tabId);
    const updatedTab = state.tabs.find((t) => t.id === tabId);
    const memoCard =
      updatedTab?.snapshot?.cards.find((c) => c.isMemo) ??
      updatedTab?.snapshot?.cards.find((c) => normalizePathKey(c.path) === normalizePathKey(memoPath));
    if (memoCard) {
      startEditMemoCard(tabId, memoCard.path);
    }
  } catch (err) {
    showToast(String(err));
  }
}

// [ID 4.9] 창 숨기기 전 편집 중이던 폴더 메모 즉시 안전 저장
async function hideWindowSafely(): Promise<void> {
  if (state.memoEditor) {
    await flushMemoSave(true);
  }
  await hideMainWindow();
}

// [ID 5.4] 내 작업공간 전체 검색용 추가 루트 수집 (폴더 즐겨찾기 + 설정에서 추가한 폴더, 파일 즐겨찾기 제외)
function collectWorkspaceSearchRoots(): string[] {
  const out: string[] = [];
  for (const fav of state.favorites) {
    if (fav.path && !fav.isFile) out.push(fav.path);
  }
  for (const extra of state.extraSearchRoots) {
    if (extra) out.push(extra);
  }
  return out;
}

// [ID 5.4] 내 작업공간 전체(기본) · 현재 폴더만('>' / 체크박스) 초고속 검색 컨트롤러
const searchController = createSearchController({
  getActiveRootPath: () => getActiveTab(state)?.rootPath ?? null,
  getActiveFolderLabel: () => getActiveTab(state)?.title ?? "",
  getWorkspaceExtraRoots: () => collectWorkspaceSearchRoots(),
  onExitToBoard: () => {
    const active = getActiveTab(state);
    if (!active) return;
    if (focusBoardFromOutside(boardPanesEl, state, active)) {
      renderStatusBar(statusBarEl, state);
    }
  },
  shouldHideWindowOnEmptyEsc: () => state.escToHideWindow,
  onHideWindow: () => {
    void hideWindowSafely();
  },
  isKoreanMode: () => resolveEffectiveLanguage(state) === "ko",
  onSearchFocused: () => {
    if (resolveEffectiveLanguage(state) === "ko" && state.autoKoreanImeOnSearch) {
      void ensureKoreanIme().catch(() => {});
    }
  },
  getSearchColumns: () => state.searchColumns,
  onUpdateSearchColumns: (columns) => {
    state.searchColumns = columns;
    scheduleSave(state);
  },
  onOpenHit: (hit: SearchHit) => {
    const active = getActiveTab(state);
    if (hit.entry.isDir && active) {
      enterFolder(active.id, hit.entry.path, hit.entry.name, false);
    } else {
      void openItem(hit.entry.path);
    }
  },
  onJumpToHit: (hit: SearchHit) => {
    void jumpToSearchHit(hit);
  },
});

// [ID 5.4] 검색 결과 위치로 보드 점프
// -> 현재 탭 하위면 접힌 카드·하위폴더 자동 펼침 + 포커스, 다른 폴더(전체 검색 결과)면 해당 상위 폴더로 이동 후 포커스
async function jumpToSearchHit(hit: SearchHit): Promise<void> {
  const active = getActiveTab(state);
  if (!active) return;

  const activeNorm = normalizePathKey(active.rootPath);
  const hitNorm = normalizePathKey(hit.entry.path);
  const inCurrentTab =
    Boolean(activeNorm) && (hitNorm === activeNorm || hitNorm.startsWith(`${activeNorm}/`));

  if (!inCurrentTab) {
    const parentDir = getParentDir(hit.entry.path);
    if (!parentDir) {
      if (hit.entry.isDir) {
        await navigateTab(active.id, hit.entry.path, hit.entry.name);
      }
      return;
    }
    await navigateTab(active.id, parentDir);
    const updatedTab = state.tabs.find((t) => t.id === active.id);
    if (!updatedTab?.snapshot) return;
    const isDetail = resolveFolderViewMode(state, updatedTab.rootPath) === "detail";
    const matchedCard = updatedTab.snapshot.cards.find(
      (c) => !c.isRootFiles && !c.isMemo && normalizePathKey(c.path) === hitNorm,
    );
    if (isDetail) {
      updatedTab.focusedCardPath = updatedTab.rootPath;
      updatedTab.focusedItemPath = hit.entry.path;
    } else if (matchedCard) {
      updatedTab.focusedCardPath = matchedCard.path;
      updatedTab.focusedItemPath = null;
    } else {
      const rootCard = updatedTab.snapshot.cards.find((c) => c.isRootFiles);
      updatedTab.focusedCardPath = rootCard?.path ?? updatedTab.rootPath;
      updatedTab.focusedItemPath = hit.entry.path;
    }
    state.inspectedEntry = hit.entry;
    renderAll();
    applyFocusDom(boardPanesEl, updatedTab, true);
    showToast(`위치로 이동: ${hit.entry.name}`);
    return;
  }

  state.collapsedCards.delete(hit.topCardPath);
  state.collapsedCards.delete(`${ROOT_FILES_STATE_PREFIX}${hit.topCardPath}`);

  // 대상 항목이 카드 내 중첩 하위폴더 안에 있으면 중간 폴더들을 순서대로 자동 펼침
  const sep = hit.entry.path.includes("\\") ? "\\" : "/";
  if (hit.entry.path.startsWith(`${hit.topCardPath}${sep}`)) {
    const remainder = hit.entry.path.slice(hit.topCardPath.length + 1);
    const parts = remainder.split(sep);
    let acc = hit.topCardPath;
    for (let i = 0; i < parts.length - 1; i++) {
      acc = `${acc}${sep}${parts[i]}`;
      if (!state.expandedSubfolders.has(acc)) {
        try {
          const children = await readFolderChildren(acc);
          state.expandedSubfolders.set(acc, children);
          state.persistedExpandedSubfolders.add(acc);
        } catch {
          break;
        }
      }
    }
    scheduleSave(state);
  }

  active.focusedCardPath = hit.topCardPath;
  active.focusedItemPath = hit.entry.path === hit.topCardPath ? null : hit.entry.path;
  state.inspectedEntry = hit.entry;
  renderAll();
  applyFocusDom(boardPanesEl, active, true);
  syncDirectoryWatcher();
}

// [ID 6.2] 7색 파스텔 형광펜 플로팅 팔레트 (다중 선택 일괄 적용 지원)
const highlightPalette = createHighlightPalette({
  onApplyColor: (targetPath, color) => applyHighlight(resolveActionPaths(targetPath), color),
  onQuickToggleLast: (targetPath) => {
    const paths = resolveActionPaths(targetPath);
    const cur = state.highlights.get(targetPath);
    if (cur === state.lastHighlightColor) {
      applyHighlight(paths, null);
    } else {
      applyHighlight(paths, state.lastHighlightColor);
    }
  },
});

function applyHighlight(paths: string[], color: HighlightColor | null): void {
  if (paths.length === 0) return;
  pushUndoSnapshot(state, color ? "형광펜 적용" : "형광펜 제거");
  for (const p of paths) {
    if (color) state.highlights.set(p, color);
    else state.highlights.delete(p);
  }
  if (color) state.lastHighlightColor = color;
  showToast(
    color
      ? paths.length > 1
        ? `형광펜 적용 (${paths.length}개)`
        : "형광펜 적용"
      : "형광펜 제거",
  );
  scheduleSave(state);
  renderAll();
}

function toggleBold(paths: string[]): void {
  if (paths.length === 0) return;
  const allBold = paths.every((p) => state.boldItems.has(p));
  pushUndoSnapshot(state, allBold ? "굵게 해제" : "굵게 적용");
  for (const p of paths) {
    if (allBold) state.boldItems.delete(p);
    else state.boldItems.add(p);
  }
  showToast(allBold ? "굵게 해제" : paths.length > 1 ? `굵게 적용 (${paths.length}개)` : "굵게 적용");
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

// [ID 6.1] 카드 순서 before/after 정밀 드롭 반영
function reorderFolderCard(
  rootPath: string,
  fromOrderKey: string,
  toOrderKey: string,
  position: "before" | "after",
): void {
  const order = getCurrentCardOrderKeysForRoot(rootPath);
  const fromIdx = order.indexOf(fromOrderKey);
  if (fromIdx === -1 || fromOrderKey === toOrderKey) return;

  pushUndoSnapshot(state, "카드 순서 변경");
  const [moved] = order.splice(fromIdx, 1);
  const targetIdx = order.indexOf(toOrderKey);
  if (targetIdx === -1) return;
  const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
  order.splice(insertIdx, 0, moved);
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

function getFolderDisplayName(folderPath: string): string {
  const cleaned = folderPath.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (idx >= 0 && idx < cleaned.length - 1) {
    return cleaned.slice(idx + 1);
  }
  return cleaned || folderPath;
}

function isFavoriteFolder(folderPath: string): boolean {
  const norm = normalizePathKey(folderPath);
  return state.favorites.some((f) => normalizePathKey(f.path) === norm);
}

// [ID 4.2] 즐겨찾기 폴더·파일 추가/제거 토글 (Windows 대소문자·슬래시 정규화로 중복 등록 차단)
function toggleFavoriteFolder(itemPath: string, labelOverride?: string, isFile = false): void {
  const norm = normalizePathKey(itemPath);
  const existingIdx = state.favorites.findIndex((f) => normalizePathKey(f.path) === norm);
  if (existingIdx !== -1) {
    const removed = state.favorites[existingIdx];
    state.favorites.splice(existingIdx, 1);
    scheduleSave(state);
    showToast(`즐겨찾기에서 제거: ${removed.label}`);
    renderAll();
    if (!removed.isFile) {
      void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
    }
    return;
  }
  const label = labelOverride?.trim() || getFolderDisplayName(itemPath);
  state.favorites.push({
    id: `fav-${Date.now()}`,
    label,
    path: itemPath,
    kind: "favorite",
    ...(isFile ? { isFile: true } : {}),
  });
  scheduleSave(state);
  showToast(`즐겨찾기 추가: ${label}`);
  renderAll();
  if (!isFile) {
    void preloadSnapshotIntoCache(itemPath);
    void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
  }
}

// [ID 4.2] 즐겨찾기 '+' 경로 직접 입력·붙여넣기 모달 (폴더·파일 모두 지원, 따옴표 자동 제거 + 실제 경로 검증)
function promptAddFavoriteByPath(): void {
  openNamePromptModal({
    title: "즐겨찾기에 폴더·파일 추가",
    placeholder: "폴더 또는 파일 경로 입력 (예: C:\\Users\\...\\업무 또는 ...\\보고서.xlsx)",
    confirmLabel: "추가",
    onConfirm: async (raw) => {
      try {
        const resolved = await resolveNavigationPath(raw);
        const targetPath = resolved.focusItemPath ?? resolved.dirPath;
        const isFile = Boolean(resolved.focusItemPath);
        if (isFavoriteFolder(targetPath)) {
          showToast("이미 즐겨찾기에 등록된 항목입니다");
          return;
        }
        toggleFavoriteFolder(targetPath, undefined, isFile);
      } catch (err) {
        showToast(String(err));
      }
    },
  });
}

// [ID 4.2] 보드 드래그 -> 좌측 사이드바 즐겨찾기 지정 위치 즉시 끼워 넣기 (폴더·파일 공용, 중복 시 안전 안내)
function addFavoriteFoldersAt(
  folders: Array<{ path: string; label: string; isFile?: boolean }>,
  insertIndex: number,
): void {
  if (folders.length === 0) return;
  const existingNorms = new Set(state.favorites.map((f) => normalizePathKey(f.path)));
  const toInsert: Array<{ id: string; label: string; path: string; kind: "favorite"; isFile?: boolean }> = [];
  const baseTs = Date.now();

  for (let i = 0; i < folders.length; i++) {
    const f = folders[i];
    const norm = normalizePathKey(f.path);
    if (!norm || existingNorms.has(norm)) continue;
    existingNorms.add(norm);
    toInsert.push({
      id: `fav-${baseTs}-${i}`,
      label: f.label.trim() || getFolderDisplayName(f.path),
      path: f.path,
      kind: "favorite",
      ...(f.isFile ? { isFile: true } : {}),
    });
  }

  if (toInsert.length === 0) {
    showToast("이미 즐겨찾기에 등록된 항목입니다");
    return;
  }

  const safeIdx = Math.max(0, Math.min(state.favorites.length, insertIndex));
  state.favorites.splice(safeIdx, 0, ...toInsert);
  scheduleSave(state);
  showToast(
    toInsert.length === 1
      ? `즐겨찾기 추가: ${toInsert[0].label}`
      : `즐겨찾기 ${toInsert.length}개 추가`,
  );
  renderAll();
  let addedAnyDir = false;
  for (const added of toInsert) {
    if (!added.isFile) {
      addedAnyDir = true;
      void preloadSnapshotIntoCache(added.path);
    }
  }
  if (addedAnyDir) {
    void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
  }
}

// [ID 4.2] 즐겨찾기 파일이 들어 있는 상위 폴더로 이동(또는 새 탭) 후 해당 파일 포커스
async function openFileLocationInBoard(filePath: string, openInNewTab: boolean): Promise<void> {
  const parentDir = getParentDir(filePath);
  if (!parentDir) return;
  const active = getActiveTab(state);
  let targetTabId: string;
  if (openInNewTab || !active) {
    const tab = createTab(parentDir, getFolderDisplayName(parentDir), false);
    state.tabs.push(tab);
    state.activeTabId = tab.id;
    targetTabId = tab.id;
  } else {
    targetTabId = active.id;
  }
  await navigateTab(targetTabId, parentDir);
  const tab = state.tabs.find((t) => t.id === targetTabId);
  if (!tab?.snapshot) return;
  const isDetail = resolveFolderViewMode(state, tab.rootPath) === "detail";
  const rootCard = tab.snapshot.cards.find((c) => c.isRootFiles);
  tab.focusedCardPath = isDetail ? tab.rootPath : (rootCard?.path ?? tab.rootPath);
  tab.focusedItemPath = filePath;
  state.inspectedEntry = findEntryByPath(state, tab, filePath);
  renderAll();
  applyFocusDom(boardPanesEl, tab, true);
}

// [ID 6.5] 폴더 이동 시 열려 있는 다른 탭·즐겨찾기 경로까지 자동 추적해 경로 깨짐 방지
function remapTabsAndFavoritesPaths(remaps: Array<{ oldPath: string; newPath: string }>): void {
  if (remaps.length === 0) return;
  const rewrite = (p: string): string => {
    const pNorm = normalizePathKey(p);
    for (const { oldPath, newPath } of remaps) {
      const oldNorm = normalizePathKey(oldPath);
      if (pNorm === oldNorm) return newPath;
      if (pNorm.startsWith(`${oldNorm}/`)) {
        const suffix = p.slice(oldPath.length);
        return `${newPath}${suffix}`;
      }
    }
    return p;
  };

  let changed = false;
  for (const fav of state.favorites) {
    const next = rewrite(fav.path);
    if (next !== fav.path) {
      fav.path = next;
      changed = true;
    }
  }
  for (const tab of state.tabs) {
    const nextRoot = rewrite(tab.rootPath);
    if (nextRoot !== tab.rootPath) {
      tab.rootPath = nextRoot;
      tab.title = getFolderDisplayName(nextRoot);
      changed = true;
    }
    tab.history = tab.history.map(rewrite);
  }
  if (changed) scheduleSave(state);
}

// [ID 6.5] 파일·폴더 안전 일괄 이동 + 경로 자동 추적 + 통합 Ctrl+Z 역이동 지원
async function performMoveItems(paths: string[], destDir: string): Promise<void> {
  const safePaths = dedupeNestedPaths(paths);
  if (safePaths.length === 0 || !destDir) return;
  try {
    const remaps = await moveEntries(safePaths, destDir);
    if (remaps.length === 0) return;

    const revertMoves = remaps
      .map((r) => ({ currentPath: r.newPath, originalParent: getParentDir(r.oldPath) }))
      .filter((r) => r.originalParent.length > 0);

    pushUndoSnapshot(state, `항목 이동 (${remaps.length}개)`, revertMoves);
    remapMetadataPaths(state, remaps);
    remapTabsAndFavoritesPaths(remaps);
    state.selectedPaths.clear();
    state.selectionAnchorPath = null;
    showToast(`${remaps.length}개 항목 이동됨`);
    await refreshVisibleTabs();
    // [ID 3.3] 이동 대상 폴더가 캐시에 있으면 백그라운드에서 최신화 -> Alt+N 직후 N 전환 시 새 항목 즉시 노출
    if (snapshotCache.has(normalizePathKey(destDir))) {
      void preloadSnapshotIntoCache(destDir);
    }
  } catch (err) {
    showToast(String(err));
  }
}

async function performRenameEntry(oldPath: string, newName: string): Promise<void> {
  state.renamingPath = null;
  try {
    const remap = await renameEntry(oldPath, newName);
    if (remap.oldPath !== remap.newPath) {
      pushUndoSnapshot(state, "이름 바꾸기");
      remapMetadataPaths(state, [remap]);
      remapTabsAndFavoritesPaths([remap]);
      const active = getActiveTab(state);
      if (active?.focusedItemPath === oldPath) active.focusedItemPath = remap.newPath;
      if (active?.focusedCardPath === oldPath) active.focusedCardPath = remap.newPath;
      showToast(`이름 변경: ${newName}`);
      await refreshVisibleTabs();
    } else {
      renderAll();
    }
  } catch (err) {
    showToast(String(err));
    renderAll();
  }
}

function promptNewFileIn(parentDir: string): void {
  openNamePromptModal({
    title: "새 파일 만들기",
    placeholder: "예: 메모.txt 또는 회의록.md",
    confirmLabel: "생성",
    onConfirm: async (name) => {
      try {
        await createNewFile(parentDir, name);
        showToast(`새 파일 생성: ${name}`);
        await refreshVisibleTabs();
      } catch (err) {
        showToast(String(err));
      }
    },
  });
}

function promptNewFolderIn(parentDir: string): void {
  openNamePromptModal({
    title: "새 폴더 만들기",
    placeholder: "새 폴더 이름",
    confirmLabel: "생성",
    onConfirm: async (name) => {
      try {
        await createNewFolder(parentDir, name);
        showToast(`새 폴더 생성: ${name}`);
        await refreshVisibleTabs();
      } catch (err) {
        showToast(String(err));
      }
    },
  });
}

async function performTrashPaths(paths: string[]): Promise<void> {
  const safePaths = dedupeNestedPaths(paths);
  if (safePaths.length === 0) return;
  try {
    const count = await trashEntries(safePaths);
    if (count > 0) {
      state.selectedPaths.clear();
      state.selectionAnchorPath = null;
      showToast(`${count}개 항목을 휴지통으로 이동했습니다`);
      await refreshVisibleTabs();
    }
  } catch (err) {
    showToast(String(err));
  }
}

// [ID 2.6 / 6.6] 앱 내부 시각 상태 + Windows OS 시스템 클립보드(CF_HDROP) 동시 기록
function performCopyOrCut(mode: "copy" | "cut", paths: string[]): void {
  if (paths.length === 0) return;
  state.clipboard = { mode, paths };
  void setClipboardFiles(paths, mode === "cut").catch((err) => {
    showToast(String(err));
  });
  showToast(
    mode === "cut"
      ? `${paths.length}개 항목 잘라냄 (Ctrl+V로 이동)`
      : `${paths.length}개 항목 복사됨 (Ctrl+V로 붙여넣기)`,
  );
  renderAll();
}

// [ID 2.6 / 6.6] OS 시스템 클립보드 우선 읽기 -> 탐색기·메신저에서 복사한 파일도 보드에 Ctrl+V 붙여넣기
async function performPasteInto(destDir: string): Promise<void> {
  let payload: { mode: "copy" | "cut"; paths: string[] } | null = null;
  try {
    const osClip = await getClipboardFiles();
    if (osClip && osClip.paths.length > 0) {
      payload = osClip;
    }
  } catch {
    // OS 클립보드 일시 점유 시 앱 내부 클립보드로 폴백
  }

  if (!payload && state.clipboard && state.clipboard.paths.length > 0) {
    payload = state.clipboard;
  }

  if (!payload || payload.paths.length === 0) {
    showToast("붙여넣을 파일이 클립보드에 없습니다");
    return;
  }

  const { mode, paths } = payload;
  try {
    if (mode === "cut") {
      state.clipboard = null;
      await performMoveItems(paths, destDir);
      await clearClipboardFiles().catch(() => {});
    } else {
      const created = await copyEntries(paths, destDir);
      showToast(`${created.length}개 항목 붙여넣기 완료`);
      await refreshVisibleTabs();
    }
  } catch (err) {
    showToast(String(err));
  }
}

// [ID 6.7] Windows 경로 대소문자/백슬래시 정규화 -> 순환 이동 차단 및 동일 부모 폴더 판별 안전성 보장
function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isInvalidCarryDest(destPath: string, movingPaths: string[]): boolean {
  const normDest = normalizePathKey(destPath);
  if (!normDest) return true;
  return movingPaths.some((src) => {
    const normSrc = normalizePathKey(src);
    if (!normSrc) return true;
    return normDest === normSrc || normDest.startsWith(`${normSrc}/`);
  });
}

function isAllSourcesAlreadyInFolder(destPath: string, movingPaths: string[]): boolean {
  if (movingPaths.length === 0) return false;
  const normDest = normalizePathKey(destPath);
  return movingPaths.every((p) => normalizePathKey(getParentDir(p)) === normDest);
}

function resolveCarrySourcePaths(): string[] {
  const active = getActiveTab(state);
  if (!active?.snapshot) return [];
  if (state.selectedPaths.size > 0) {
    return Array.from(state.selectedPaths);
  }
  if (active.focusedItemPath) {
    return [active.focusedItemPath];
  }
  if (active.focusedCardPath) {
    const card = active.snapshot.cards.find((c) => c.path === active.focusedCardPath);
    if (card && !card.isRootFiles) {
      return [card.path];
    }
  }
  return [];
}

// [ID 6.7] O(1) DOM Carry 타겟 하이라이트 동기화 -> 전체 보드 리렌더 없이 즉시 반응 + 뷰포트 자동 스크롤
function syncCarryDom(tabId?: string): void {
  const activeId = tabId ?? state.activeTabId;
  const pane = activeId
    ? boardPanesEl.querySelector<HTMLElement>(`.wfb-pane[data-tab-id="${CSS.escape(activeId)}"]`)
    : null;

  boardPanesEl
    .querySelectorAll<HTMLElement>(".wfb-card.is-carry-target, .wfb-row.is-carry-target")
    .forEach((el) => el.classList.remove("is-carry-target"));

  if (pane && state.carry) {
    const { targetCardPath, targetFolderPath } = state.carry;
    let scrollEl: HTMLElement | null = null;
    if (targetFolderPath === targetCardPath) {
      const cardEl = pane.querySelector<HTMLElement>(
        `.wfb-card[data-card-path="${CSS.escape(targetCardPath)}"]`,
      );
      if (cardEl) {
        cardEl.classList.add("is-carry-target");
        scrollEl = cardEl.querySelector<HTMLElement>(".wfb-card-header") ?? cardEl;
      }
    } else {
      const rowEl = pane.querySelector<HTMLElement>(
        `.wfb-row[data-card-path="${CSS.escape(targetCardPath)}"][data-item-path="${CSS.escape(targetFolderPath)}"]`,
      );
      if (rowEl) {
        rowEl.classList.add("is-carry-target");
        scrollEl = rowEl;
      }
    }
    scrollEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  renderFloatingBar();
}

function ensureCardWindowIncludesPos(
  pane: HTMLElement,
  tabId: string,
  card: FolderCard,
  pos: number,
): void {
  if (pos < 0) return;
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const cardEl = pane.querySelector<HTMLElement>(
    `.wfb-card[data-card-path="${CSS.escape(card.path)}"]`,
  );
  if (!cardEl || cardEl.dataset.windowed !== "true") return;

  const paneHeight = pane.clientHeight || boardPanesEl.clientHeight || window.innerHeight - 100;
  const limit = computeCardRowLimit(getCardSizeConfig(state, card.path), paneHeight);
  if (!Number.isFinite(limit)) return;

  const winKey = cardWindowKey(tabId, card.path);
  const curOffset = state.cardWindowOffsets.get(winKey) ?? 0;
  let desiredDelta = 0;
  if (pos < curOffset) {
    desiredDelta = pos - curOffset;
  } else if (pos >= curOffset + limit) {
    desiredDelta = pos - (curOffset + limit - 1);
  }
  if (desiredDelta !== 0) {
    scrollCardWindowInPlace(cardEl, card, tab, paneHeight, desiredDelta, state, createBoardCallbacks());
  }
}

// [ID 6.7] Alt+방향키 들고 이동 (←/→ 카드 순서 이동 · ↑/↓ 폴더 순회 · 양 끝 경계 정지)
function stepCarryMode(direction: CarryDirection): void {
  const active = getActiveTab(state);
  if (!active?.snapshot) return;
  const pane = boardPanesEl.querySelector<HTMLElement>(
    `.wfb-pane[data-tab-id="${CSS.escape(active.id)}"]`,
  );
  if (!pane) return;

  const ordered = getOrderedCards(state, active.rootPath, active.snapshot.cards);
  if (ordered.length === 0) return;

  const justStarted = state.carry === null;
  const paths = justStarted ? resolveCarrySourcePaths() : state.carry!.paths;
  if (paths.length === 0) return;

  if (direction === "left" || direction === "right") {
    const curPath = justStarted ? active.focusedCardPath : state.carry!.targetCardPath;
    const curIdx = ordered.findIndex((c) => c.path === curPath);
    const delta = direction === "right" ? 1 : -1;
    let probe = (curIdx === -1 ? (delta > 0 ? -1 : ordered.length) : curIdx) + delta;

    // [ID 6.7] 카드 순서대로 1칸씩 이동하며 유효하지 않은 대상(자기 자신 등)만 건너뜀 + 양 끝 경계 정지
    while (probe >= 0 && probe < ordered.length) {
      const candidate = ordered[probe];
      if (!isInvalidCarryDest(candidate.path, paths)) {
        state.carry = {
          paths,
          targetCardPath: candidate.path,
          targetFolderPath: candidate.path,
          targetName: candidate.name,
        };
        syncCarryDom(active.id);
        return;
      }
      probe += delta;
    }
    return;
  }

  // [ID 6.7] Alt + ↑/↓: 보드 내 모든 유효 폴더 타겟(카드 루트 + 펼쳐진 카드의 하위 폴더) 위→아래 순회
  interface FolderCarryTarget {
    cardIdx: number;
    card: FolderCard;
    folderPath: string;
    name: string;
    pos: number;
  }

  const allTargets: FolderCarryTarget[] = [];
  ordered.forEach((card, cardIdx) => {
    if (!isInvalidCarryDest(card.path, paths)) {
      allTargets.push({
        cardIdx,
        card,
        folderPath: card.path,
        name: card.name,
        pos: -1,
      });
    }
    if (!state.collapsedCards.has(getCardStateKey(card))) {
      const flatRows = flattenCardRows(state, card);
      flatRows.forEach((row, idx) => {
        if (row.entry.isDir && !isInvalidCarryDest(row.entry.path, paths)) {
          allTargets.push({
            cardIdx,
            card,
            folderPath: row.entry.path,
            name: row.entry.name,
            pos: idx,
          });
        }
      });
    }
  });

  if (allTargets.length === 0) return;

  let chosen: FolderCarryTarget | null = null;
  if (justStarted) {
    const originCardIdx = ordered.findIndex((c) => c.path === active.focusedCardPath);
    let originPos = -1;
    if (originCardIdx >= 0 && active.focusedItemPath) {
      const flat = flattenCardRows(state, ordered[originCardIdx]);
      originPos = flat.findIndex((r) => r.entry.path === active.focusedItemPath);
    }

    const nonSameParent = allTargets.filter((t) => !isAllSourcesAlreadyInFolder(t.folderPath, paths));
    const pool = nonSameParent.length > 0 ? nonSameParent : allTargets;

    if (direction === "up") {
      const before = pool.filter(
        (t) => t.cardIdx < originCardIdx || (t.cardIdx === originCardIdx && t.pos < originPos),
      );
      chosen = before.length > 0 ? before[before.length - 1] : null;
    } else {
      const after = pool.filter(
        (t) => t.cardIdx > originCardIdx || (t.cardIdx === originCardIdx && t.pos > originPos),
      );
      chosen = after.length > 0 ? after[0] : null;
    }
  } else {
    const curTargetNorm = normalizePathKey(state.carry!.targetFolderPath);
    const curCardNorm = normalizePathKey(state.carry!.targetCardPath);
    const curFlatIdx = allTargets.findIndex(
      (t) =>
        normalizePathKey(t.card.path) === curCardNorm &&
        normalizePathKey(t.folderPath) === curTargetNorm,
    );
    const delta = direction === "down" ? 1 : -1;
    const nextFlatIdx = curFlatIdx === -1 ? 0 : curFlatIdx + delta;
    if (nextFlatIdx >= 0 && nextFlatIdx < allTargets.length) {
      chosen = allTargets[nextFlatIdx];
    }
  }

  if (!chosen) return;

  if (chosen.pos >= 0) {
    ensureCardWindowIncludesPos(pane, active.id, chosen.card, chosen.pos);
  }

  state.carry = {
    paths,
    targetCardPath: chosen.card.path,
    targetFolderPath: chosen.folderPath,
    targetName: chosen.name,
  };
  syncCarryDom(active.id);
}

function commitCarryMode(): void {
  if (!state.carry) return;
  const { paths, targetFolderPath } = state.carry;
  state.carry = null;
  syncCarryDom();
  if (!isAllSourcesAlreadyInFolder(targetFolderPath, paths)) {
    void performMoveItems(paths, targetFolderPath);
  }
}

function cancelCarryMode(): void {
  if (!state.carry) return;
  state.carry = null;
  syncCarryDom();
}

// [ID 6.8] [ / ] 일괄 접기/펼치기 (포커스 카드 하위폴더 일괄, 직속 카드에서는 전체 카드 일괄)
async function bulkFoldSubfolders(expand: boolean): Promise<void> {
  const active = getActiveTab(state);
  if (!active?.snapshot) return;
  const focusedCard = active.snapshot.cards.find((c) => c.path === active.focusedCardPath);

  if (!focusedCard || focusedCard.isRootFiles) {
    if (expand) {
      // [ID 6.8] 현재 탭의 카드들만 펼침 -> 다른 탭에 접어둔 폴더 상태 보존
      for (const c of active.snapshot.cards) {
        state.collapsedCards.delete(getCardStateKey(c));
      }
      showToast("모든 폴더 카드 펼침");
    } else {
      for (const c of active.snapshot.cards) {
        if (!c.isRootFiles) state.collapsedCards.add(getCardStateKey(c));
      }
      showToast("모든 폴더 카드 접음");
    }
    scheduleSave(state);
    renderAll();
    return;
  }

  const subdirs = focusedCard.items.filter((i) => i.isDir);
  if (subdirs.length === 0) return;

  if (!expand) {
    for (const sub of subdirs) {
      const subNorm = normalizePathKey(sub.path);
      if (state.autoExpandOneLevelSubfolders) {
        state.manuallyCollapsedSubfolders.add(subNorm);
      }
      for (const key of Array.from(state.expandedSubfolders.keys())) {
        const keyNorm = normalizePathKey(key);
        if (keyNorm === subNorm || keyNorm.startsWith(`${subNorm}/`)) {
          state.expandedSubfolders.delete(key);
        }
      }
      for (const key of Array.from(state.persistedExpandedSubfolders)) {
        const keyNorm = normalizePathKey(key);
        if (keyNorm === subNorm || keyNorm.startsWith(`${subNorm}/`)) {
          state.persistedExpandedSubfolders.delete(key);
        }
      }
    }
    showToast("하위 폴더 모두 접음");
  } else {
    await Promise.all(
      subdirs.map(async (sub) => {
        state.manuallyCollapsedSubfolders.delete(normalizePathKey(sub.path));
        if (!state.expandedSubfolders.has(sub.path)) {
          try {
            const children = await readFolderChildren(sub.path);
            state.expandedSubfolders.set(sub.path, children);
            state.persistedExpandedSubfolders.add(sub.path);
          } catch {
            // 접근 불가 폴더는 건너뜀
          }
        } else {
          state.persistedExpandedSubfolders.add(sub.path);
        }
      }),
    );
    showToast("하위 폴더 모두 펼침");
  }
  scheduleSave(state);
  renderAll();
  syncDirectoryWatcher();
}

// [ID 2.5] Windows 원본 셸 우클릭 메뉴 호출 헬퍼 -> background=true 시 폴더 배경('새로 만들기') 메뉴 호출
async function openWindowsShellContextMenu(
  paths: string[],
  extended: boolean,
  background = false,
): Promise<void> {
  if (state.basecamp?.platform !== "windows") {
    showToast("Windows 원본 셸 메뉴(IContextMenu)는 Windows PC에서 지원됩니다");
    return;
  }
  if (paths.length === 0) return;
  try {
    const invoked = await showNativeContextMenu(paths, extended, background);
    if (invoked) {
      window.setTimeout(() => {
        void refreshVisibleTabs();
      }, 350);
    }
  } catch (err) {
    showToast(String(err));
  }
}

// [ID 6.3] 0ms 하이브리드 우클릭 컨텍스트 메뉴 빌더 (설정에서 Windows 원본 기본 전환 지원)
function handleContextMenu(e: MouseEvent, target: ContextMenuTarget): void {
  const active = getActiveTab(state);
  const isBackgroundTarget = target.kind === "card-empty" || target.kind === "empty";

  // [ID 2.5 / 6.3] 하이브리드 모드: Shift+우클릭 = 원본 셸 메뉴 / 원본 기본 모드: 일반 우클릭 = 원본 셸 메뉴
  const useNativeShell =
    state.basecamp?.platform === "windows" &&
    (state.contextMenuMode === "native" ? !e.shiftKey : e.shiftKey);

  if (useNativeShell) {
    if (isBackgroundTarget) {
      const bgDir = target.parentPath || target.cardPath || active?.rootPath || "";
      if (bgDir) {
        void openWindowsShellContextMenu([bgDir], e.shiftKey, true);
      }
      return;
    }

    let nativePaths: string[] = [];
    if (target.kind === "row" && target.entry) {
      const isMulti = state.selectedPaths.size >= 2 && state.selectedPaths.has(target.entry.path);
      nativePaths = isMulti ? Array.from(state.selectedPaths) : [target.entry.path];
    } else if (target.kind === "card" && target.card && !target.card.isRootFiles) {
      nativePaths = [target.card.path];
    } else if (target.parentPath || active?.rootPath) {
      nativePaths = [target.parentPath || active!.rootPath];
    }
    void openWindowsShellContextMenu(nativePaths, e.shiftKey, false);
    return;
  }

  const canShowPaste =
    state.basecamp?.platform === "windows" ||
    Boolean(state.clipboard && state.clipboard.paths.length > 0);
  const items: ContextMenuItem[] = [];

  if (target.kind === "row" && target.entry) {
    const entry = target.entry;
    const isMultiTarget = state.selectedPaths.size >= 2 && state.selectedPaths.has(entry.path);
    const actionPaths = isMultiTarget ? Array.from(state.selectedPaths) : [entry.path];
    const deleteLabel = actionPaths.length > 1 ? `삭제 (${actionPaths.length}개)` : "삭제";
    const pinned = isItemPinned(state, target.parentPath, entry.path);

    items.push({
      label: entry.isDir ? "폴더로 진입" : "열기",
      shortcut: "Enter",
      icon: entry.isDir ? "arrow-right" : "external-link",
      onSelect: () => {
        if (entry.isDir) enterFolder(target.tabId, entry.path, entry.name, false);
        else void openItem(entry.path);
      },
    });
    if (entry.isDir) {
      items.push({
        label: "새 탭에서 열기",
        shortcut: "Ctrl+Enter",
        icon: "plus",
        onSelect: () => enterFolder(target.tabId, entry.path, entry.name, true),
      });
    }

    items.push({ separator: true });
    // [ID 6.3] 파일 위 우클릭 시에도 소속 폴더에 즉시 새 파일/새 폴더 생성
    const createParent = entry.isDir ? entry.path : target.parentPath;
    items.push({
      label: "새 파일",
      shortcut: "N",
      icon: "file-plus",
      onSelect: () => promptNewFileIn(createParent),
    });
    items.push({
      label: "새 폴더",
      shortcut: "Shift+N",
      icon: "folder-plus",
      onSelect: () => promptNewFolderIn(createParent),
    });

    items.push({ separator: true });
    items.push({
      label: actionPaths.length > 1 ? `복사 (${actionPaths.length}개)` : "복사",
      shortcut: "Ctrl+C",
      icon: "copy",
      onSelect: () => performCopyOrCut("copy", actionPaths),
    });
    items.push({
      label: actionPaths.length > 1 ? `잘라내기 (${actionPaths.length}개)` : "잘라내기",
      shortcut: "Ctrl+X",
      icon: "scissors",
      onSelect: () => performCopyOrCut("cut", actionPaths),
    });
    if (canShowPaste) {
      items.push({
        label: "붙여넣기",
        shortcut: "Ctrl+V",
        icon: "clipboard",
        onSelect: () => void performPasteInto(createParent),
      });
    }
    items.push({
      label: "이름 바꾸기",
      shortcut: "F2",
      icon: "pencil",
      disabled: actionPaths.length > 1,
      onSelect: () => {
        state.renamingPath = entry.path;
        renderAll();
      },
    });
    items.push({
      label: "경로 복사",
      icon: "copy",
      onSelect: () => {
        void navigator.clipboard?.writeText(actionPaths.join("\n"));
        showToast("경로가 클립보드에 복사되었습니다");
      },
    });

    items.push({ separator: true });
    items.push({
      label: pinned ? "상단 고정 해제" : "상단 고정",
      shortcut: "P",
      icon: "pin",
      onSelect: () => togglePinItem(target.parentPath, entry.path),
    });
    items.push({
      label: "형광펜",
      shortcut: "=",
      icon: "highlighter",
      onSelect: () => {
        const anchor = boardPanesEl.querySelector<HTMLElement>(
          `.wfb-row[data-item-path="${CSS.escape(entry.path)}"]`,
        );
        highlightPalette.open(
          anchor,
          entry.path,
          state.highlights.get(entry.path) ?? null,
          state.lastHighlightColor,
        );
      },
    });
    items.push({
      label: state.boldItems.has(entry.path) ? "굵게 해제" : "굵게",
      shortcut: "Ctrl+B",
      icon: "bold",
      onSelect: () => toggleBold(actionPaths),
    });

    items.push({ separator: true });
    items.push({
      label: deleteLabel,
      shortcut: "Del",
      icon: "trash-2",
      danger: true,
      onSelect: () => void performTrashPaths(actionPaths),
    });
    items.push({
      label: "탐색기에서 보기",
      icon: "external-link",
      onSelect: () => void revealItem(entry.path),
    });
    if (actionPaths.length === 1) {
      const fav = isFavoriteFolder(entry.path);
      items.push({
        label: fav ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
        icon: "star",
        onSelect: () => toggleFavoriteFolder(entry.path, entry.name, !entry.isDir),
      });
    }
    items.push({ separator: true });
    items.push({
      label: "Windows 원본 메뉴 더보기 ▸",
      onSelect: () => void openWindowsShellContextMenu(actionPaths, false, false),
    });
  } else if (target.card?.isMemo) {
    // [ID 4.9] 폴더 메모 카드 전용 우클릭 메뉴 (편집 · 접기 · 독립 형광펜/굵게 · 메모장 열기 · 삭제)
    const card = target.card;
    const cardStateKey = getCardStateKey(card);
    const cardStyleKey = getCardStyleKey(card);
    const isCollapsed = state.collapsedCards.has(cardStateKey);
    items.push({
      label: "메모 편집",
      shortcut: "Enter",
      icon: "pencil",
      disabled: Boolean(card.memoReadOnlyReason),
      onSelect: () => startEditMemoCard(target.tabId, card.path),
    });
    items.push({
      label: isCollapsed ? "메모 카드 펼치기" : "메모 카드 접기",
      shortcut: "Space",
      icon: isCollapsed ? "chevron-down" : "chevron-right",
      onSelect: () => toggleCardCollapse(cardStateKey),
    });
    items.push({ separator: true });
    items.push({
      label: "형광펜",
      shortcut: "=",
      icon: "highlighter",
      onSelect: () => {
        const anchor = boardPanesEl.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(card.path)}"] .wfb-card-header`,
        );
        highlightPalette.open(
          anchor,
          cardStyleKey,
          state.highlights.get(cardStyleKey) ?? null,
          state.lastHighlightColor,
        );
      },
    });
    items.push({
      label: state.boldItems.has(cardStyleKey) ? "굵게 해제" : "굵게",
      shortcut: "Ctrl+B",
      icon: "bold",
      onSelect: () => toggleBold([cardStyleKey]),
    });
    items.push({ separator: true });
    items.push({
      label: "메모장(기본 앱)으로 열기",
      icon: "file-text",
      onSelect: () => void openItem(card.path),
    });
    items.push({
      label: "탐색기에서 보기",
      icon: "external-link",
      onSelect: () => void revealItem(card.path),
    });
    items.push({ separator: true });
    items.push({
      label: "메모 삭제 (휴지통)",
      icon: "trash-2",
      danger: true,
      onSelect: () => {
        if (state.memoEditor?.filePath === card.path) {
          state.memoEditor = null;
        }
        void performTrashPaths([card.path]);
      },
    });
  } else if (target.kind === "card-empty" || target.kind === "empty") {
    // [ID 6.3 / 4.9] 카드 내부 빈 공간 / 보드 빈 캔버스 우클릭 -> 새로 만들기·폴더 메모 추가·붙여넣기·정렬·배경 원본 메뉴
    const destDir = target.parentPath || target.cardPath || active?.rootPath || "";
    const targetTab = state.tabs.find((t) => t.id === target.tabId) ?? active;
    const isRootLevelEmpty = target.kind === "empty" || Boolean(target.card?.isRootFiles);
    if (isRootLevelEmpty && targetTab) {
      const hasMemo = Boolean(targetTab.snapshot?.cards.some((c) => c.isMemo));
      items.push({
        label: hasMemo ? "폴더 메모 편집" : "폴더 메모 추가",
        icon: "file-text",
        onSelect: () => void createOrEditFolderMemo(targetTab.id),
      });
      items.push({ separator: true });
    }
    items.push({
      label: "새 파일",
      shortcut: "N",
      icon: "file-plus",
      onSelect: () => promptNewFileIn(destDir),
    });
    items.push({
      label: "새 폴더",
      shortcut: "Shift+N",
      icon: "folder-plus",
      onSelect: () => promptNewFolderIn(destDir),
    });
    if (canShowPaste && destDir) {
      items.push({
        label: "붙여넣기",
        shortcut: "Ctrl+V",
        icon: "clipboard",
        onSelect: () => void performPasteInto(destDir),
      });
    }

    if (target.kind === "card-empty" && target.cardPath) {
      const curSort = resolveFolderSortMode(state, target.cardPath);
      items.push({ separator: true });
      items.push({
        label: curSort === "modified" ? "이 폴더 정렬: 이름순으로 변경" : "이 폴더 정렬: 최근 수정순으로 변경",
        icon: curSort === "modified" ? "arrow-down-az" : "clock",
        onSelect: () => toggleCardSortMode(target.cardPath, false),
      });
    }

    if (destDir) {
      const fav = isFavoriteFolder(destDir);
      items.push({ separator: true });
      items.push({
        label: fav ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
        icon: "star",
        onSelect: () => toggleFavoriteFolder(destDir, target.card?.isRootFiles ? active?.title : target.card?.name),
      });
      items.push({
        label: "탐색기에서 보기",
        icon: "external-link",
        onSelect: () => void revealItem(destDir),
      });
      items.push({ separator: true });
      items.push({
        label: "Windows 원본 메뉴 더보기 ▸",
        onSelect: () => void openWindowsShellContextMenu([destDir], false, true),
      });
    }
  } else {
    const destDir = target.parentPath || active?.rootPath || "";
    const isRealFolderCard = target.kind === "card" && target.card && !target.card.isRootFiles;

    if (isRealFolderCard && target.card) {
      const card = target.card;
      items.push({
        label: "이 폴더로 들어가기",
        shortcut: "Enter",
        icon: "arrow-right",
        onSelect: () => enterFolder(target.tabId, card.path, card.name, false),
      });
      items.push({
        label: "새 탭에서 열기",
        shortcut: "Ctrl+Enter",
        icon: "plus",
        onSelect: () => enterFolder(target.tabId, card.path, card.name, true),
      });
      items.push({ separator: true });
    }

    items.push({
      label: "새 파일",
      shortcut: "N",
      icon: "file-plus",
      onSelect: () => promptNewFileIn(destDir),
    });
    items.push({
      label: "새 폴더",
      shortcut: "Shift+N",
      icon: "folder-plus",
      onSelect: () => promptNewFolderIn(destDir),
    });

    if (canShowPaste) {
      items.push({
        label: "붙여넣기",
        shortcut: "Ctrl+V",
        icon: "clipboard",
        onSelect: () => void performPasteInto(destDir),
      });
    }

    if (isRealFolderCard && target.card) {
      const card = target.card;
      const cardActionPaths = resolveActionPaths(card.path);
      const isMultiCard = cardActionPaths.length > 1;
      const curSort = resolveFolderSortMode(state, card.path);
      items.push({ separator: true });
      items.push({
        label: isMultiCard ? `복사 (${cardActionPaths.length}개)` : "복사",
        shortcut: "Ctrl+C",
        icon: "copy",
        onSelect: () => performCopyOrCut("copy", cardActionPaths),
      });
      items.push({
        label: isMultiCard ? `잘라내기 (${cardActionPaths.length}개)` : "잘라내기",
        shortcut: "Ctrl+X",
        icon: "scissors",
        onSelect: () => performCopyOrCut("cut", cardActionPaths),
      });
      if (!isMultiCard) {
        items.push({ separator: true });
        items.push({
          label: curSort === "modified" ? "이 폴더 정렬: 이름순으로 변경" : "이 폴더 정렬: 최근 수정순으로 변경",
          icon: curSort === "modified" ? "arrow-down-az" : "clock",
          onSelect: () => toggleCardSortMode(card.path, false),
        });
      }
      items.push({ separator: true });
      if (!isMultiCard) {
        items.push({
          label: "이름 바꾸기",
          shortcut: "F2",
          icon: "pencil",
          onSelect: () => {
            state.renamingPath = card.path;
            renderAll();
          },
        });
      }
      items.push({
        label: isMultiCard ? `형광펜 (${cardActionPaths.length}개)` : "형광펜",
        shortcut: "=",
        icon: "highlighter",
        onSelect: () => {
          const anchor = boardPanesEl.querySelector<HTMLElement>(
            `.wfb-card[data-card-path="${CSS.escape(card.path)}"] .wfb-card-header`,
          );
          highlightPalette.open(
            anchor,
            card.path,
            state.highlights.get(card.path) ?? null,
            state.lastHighlightColor,
          );
        },
      });
      items.push({
        label: isMultiCard
          ? `굵게 (${cardActionPaths.length}개)`
          : state.boldItems.has(card.path)
            ? "굵게 해제"
            : "굵게",
        shortcut: "Ctrl+B",
        icon: "bold",
        onSelect: () => toggleBold(cardActionPaths),
      });
      items.push({ separator: true });
      items.push({
        label: isMultiCard ? `삭제 (${cardActionPaths.length}개)` : "삭제",
        shortcut: "Del",
        icon: "trash-2",
        danger: true,
        onSelect: () => void performTrashPaths(cardActionPaths),
      });
    }

    if (destDir) {
      items.push({ separator: true });
      if (isRealFolderCard && target.card) {
        const card = target.card;
        const cardActionPaths = resolveActionPaths(card.path);
        if (cardActionPaths.length === 1) {
          const fav = isFavoriteFolder(card.path);
          items.push({
            label: fav ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
            icon: "star",
            onSelect: () => toggleFavoriteFolder(card.path, card.name),
          });
        }
      }
      items.push({
        label: "탐색기에서 보기",
        icon: "external-link",
        onSelect: () => void revealItem(destDir),
      });
      if (isRealFolderCard && target.card) {
        const cardActionPaths = resolveActionPaths(target.card.path);
        items.push({
          label: "Windows 원본 메뉴 더보기 ▸",
          onSelect: () => void openWindowsShellContextMenu(cardActionPaths, false),
        });
      }
    }
  }

  openContextMenu(e.clientX, e.clientY, items);
}

// [ID 4.10] 현재 탭 폴더의 뷰 모드 전환 (2D Flow 보드 <-> 1열 자세히 보기, 폴더별 기억)
function setActiveFolderViewMode(mode: FolderViewMode): void {
  const active = getActiveTab(state);
  if (!active) return;
  const cur = resolveFolderViewMode(state, active.rootPath);
  if (cur === mode) return;
  if (state.memoEditor) {
    void flushMemoSave(true);
  }
  if (mode === "detail") {
    state.folderViewModes.set(active.rootPath, "detail");
    active.focusedCardPath = active.rootPath;
    active.focusedItemPath = null;
  } else {
    state.folderViewModes.delete(active.rootPath);
    active.focusedCardPath = null;
    active.focusedItemPath = null;
  }
  state.selectedPaths.clear();
  state.selectionAnchorPath = null;
  scheduleSave(state);
  showToast(mode === "detail" ? "1열 자세히 보기 (이 폴더에 기억됨)" : "2D Flow 보드 보기");
  renderAll();
}

function toggleActiveFolderViewMode(): void {
  const active = getActiveTab(state);
  if (!active) return;
  const next: FolderViewMode = resolveFolderViewMode(state, active.rootPath) === "detail" ? "board" : "detail";
  setActiveFolderViewMode(next);
}

// [ID 4.10] 1열 자세히 보기 컬럼 정렬 토글 (동일 컬럼 클릭 시 오름/내림차순 전환)
function changeDetailSort(key: DetailSortKey): void {
  if (state.detailSort.key === key) {
    state.detailSort = { key, dir: state.detailSort.dir === "asc" ? "desc" : "asc" };
  } else {
    const defaultDir = key === "name" || key === "type" ? "asc" : "desc";
    state.detailSort = { key, dir: defaultDir };
  }
  scheduleSave(state);
  renderAll();
}

// [ID 6.1] 폴더별 개별 파일 정렬 토글 (전역 기본값과 같아지면 오버라이드 자동 해제)
function toggleCardSortMode(cardPath: string, resetToDefault: boolean): void {
  if (resetToDefault) {
    if (state.folderSortModes.delete(cardPath)) {
      scheduleSave(state);
      showToast("폴더 정렬: 전역 기본값으로 복귀");
      renderAll();
    }
    return;
  }

  const current = resolveFolderSortMode(state, cardPath);
  const next = current === "modified" ? "name" : "modified";
  if (next === state.fileSortMode) {
    state.folderSortModes.delete(cardPath);
    showToast(`폴더 정렬: ${next === "modified" ? "최근 수정순" : "이름순"} (기본값)`);
  } else {
    state.folderSortModes.set(cardPath, next);
    showToast(`이 폴더 개별 정렬: ${next === "modified" ? "최근 수정순" : "이름순"}`);
  }
  scheduleSave(state);
  renderAll();
}

// [ID 1.4] 설정 모달 오픈 (글로벌 단축키 변경 · 초절전 토글 · 탐색/우클릭/화면 표시 통합 관리)
function openSettingsDialog(): void {
  closeShortcutModal();
  toggleSettingsModal(state, {
    onApplyGlobalHotkey: async (shortcut) => {
      try {
        await setGlobalHotkey(shortcut);
        state.globalHotkey = shortcut;
        scheduleSave(state);
        showToast(shortcut ? `호출 단축키 변경됨: ${shortcut}` : "글로벌 호출 단축키 꺼짐");
        return true;
      } catch (err) {
        showToast(String(err));
        return false;
      }
    },
    onToggleAutoFocusSearchOnSummon: (enabled) => {
      state.autoFocusSearchOnSummon = enabled;
      scheduleSave(state);
      showToast(
        enabled ? "호출 시 검색창 자동 포커스 켜짐" : "호출 시 검색창 자동 포커스 꺼짐",
      );
    },
    onToggleEscToHideWindow: (enabled) => {
      state.escToHideWindow = enabled;
      scheduleSave(state);
      showToast(enabled ? "Esc 키로 창 숨기기 켜짐" : "Esc 키로 창 숨기기 꺼짐");
    },
    onChangeLanguage: (lang) => {
      state.language = lang;
      scheduleSave(state);
      const eff = resolveEffectiveLanguage(state);
      showToast(
        lang === "auto"
          ? `언어 모드: 자동 (${eff === "ko" ? "한국어" : "English"})`
          : lang === "ko"
            ? "언어 모드: 한국어"
            : "Language mode: English",
      );
    },
    onToggleAutoKoreanIme: (enabled) => {
      state.autoKoreanImeOnSearch = enabled;
      scheduleSave(state);
      showToast(enabled ? "검색 시 한글 IME 자동 전환 켜짐" : "검색 시 한글 IME 자동 전환 꺼짐");
    },
    onAddExtraSearchRoot: () =>
      new Promise<boolean>((resolve) => {
        let resolved = false;
        openNamePromptModal({
          title: "전체 검색 포함 폴더 추가",
          placeholder: "폴더 또는 드라이브 경로 (예: D:\\업무 또는 D:\\)",
          confirmLabel: "추가",
          onConfirm: async (raw) => {
            try {
              const res = await resolveNavigationPath(raw);
              const norm = normalizePathKey(res.dirPath);
              if (state.extraSearchRoots.some((p) => normalizePathKey(p) === norm)) {
                showToast("이미 전체 검색 포함 폴더에 등록되어 있습니다");
                resolved = true;
                resolve(false);
                return;
              }
              state.extraSearchRoots.push(res.dirPath);
              scheduleSave(state);
              void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
              showToast(`전체 검색 폴더 추가: ${res.dirPath}`);
              resolved = true;
              resolve(true);
            } catch (err) {
              showToast(String(err));
              resolved = true;
              resolve(false);
            }
          },
        });
        // 모달이 취소로 닫히는 경우는 UI 리렌더가 필요 없으므로 false 반환
        window.setTimeout(() => {
          if (!resolved) resolve(false);
        }, 60_000);
      }),
    onRemoveExtraSearchRoot: (path) => {
      const norm = normalizePathKey(path);
      state.extraSearchRoots = state.extraSearchRoots.filter((p) => normalizePathKey(p) !== norm);
      scheduleSave(state);
      void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
      showToast("전체 검색 추가 폴더에서 제거됨");
    },
    onToggleTraySuspend: async (enabled) => {
      state.traySuspendEnabled = enabled;
      scheduleSave(state);
      try {
        await setTraySuspendEnabled(enabled);
        showToast(
          enabled ? "트레이 숨김 시 초절전 모드 켜짐" : "트레이 숨김 시 즉시 호출 모드 (초절전 꺼짐)",
        );
      } catch (err) {
        showToast(String(err));
      }
    },
    onTogglePinnedTabNewTab: (enabled) => {
      state.pinnedTabOpensNewTab = enabled;
      scheduleSave(state);
    },
    // [ID 4.1] 1단계 하위 폴더 자동 펼침 토글 -> ON 시 현재 보드 즉시 반영, OFF 시 자동 펼침분만 깔끔히 정리
    onToggleAutoExpandOneLevelSubfolders: (enabled) => {
      state.autoExpandOneLevelSubfolders = enabled;
      scheduleSave(state);
      const active = getActiveTab(state);
      if (enabled && active?.snapshot) {
        void autoExpandBoardCardsFirstLevel(active.snapshot).then((loaded) => {
          if (loaded) {
            renderAll();
            syncDirectoryWatcher();
          }
        });
      } else if (!enabled) {
        for (const key of Array.from(state.expandedSubfolders.keys())) {
          if (!state.persistedExpandedSubfolders.has(key)) {
            state.expandedSubfolders.delete(key);
          }
        }
        renderAll();
        syncDirectoryWatcher();
      }
      showToast(enabled ? "1단계 하위 폴더 자동 펼침 켜짐" : "1단계 하위 폴더 자동 펼침 꺼짐");
    },
    onChangeContextMenuMode: (mode) => {
      state.contextMenuMode = mode;
      scheduleSave(state);
      showToast(
        mode === "native"
          ? "기본 우클릭: Windows 원본 메뉴 (Shift+우클릭 전용 메뉴)"
          : "기본 우클릭: 하이브리드 0ms 메뉴 (Shift+우클릭 원본)",
      );
    },
    onChangeTheme: (theme) => {
      state.theme = theme;
      applyTheme();
      scheduleSave(state);
      renderToolbar();
    },
    onChangeFileSortMode: (mode) => {
      state.fileSortMode = mode;
      scheduleSave(state);
      renderAll();
    },
    onToggleFlowSplitMode: (enabled) => {
      state.flowSplitMode = enabled;
      scheduleSave(state);
      renderAll();
    },
    onToggleSubfolderGuides: (enabled) => {
      state.showSubfolderGuides = enabled;
      scheduleSave(state);
      renderAll();
    },
    onToggleCardBorders: (enabled) => {
      state.showCardBorders = enabled;
      scheduleSave(state);
      renderAll();
    },
    onToggleCompactDate: (enabled) => {
      state.showCompactDate = enabled;
      scheduleSave(state);
      renderAll();
    },
  });
}

// [ID 6.6 / 6.7] 다중 선택 / Alt 들고 이동 플로팅 상태 바 렌더링
function renderFloatingBar(): void {
  floatingBarEl.textContent = "";

  if (state.carry) {
    floatingBarEl.classList.remove("is-hidden");
    floatingBarEl.classList.add("is-carry");
    const msg = document.createElement("span");
    msg.textContent = `${state.carry.paths.length}개 항목 들고 이동 → ${state.carry.targetName}  (Alt 떼면 드롭 · Esc 취소)`;
    floatingBarEl.appendChild(msg);
    return;
  }

  floatingBarEl.classList.remove("is-carry");
  if (state.selectedPaths.size < 2) {
    floatingBarEl.classList.add("is-hidden");
    return;
  }

  floatingBarEl.classList.remove("is-hidden");

  const count = document.createElement("span");
  count.className = "wfb-floating-count";
  count.textContent = `${state.selectedPaths.size}개 선택됨`;
  floatingBarEl.appendChild(count);

  const trashBtn = document.createElement("button");
  trashBtn.type = "button";
  trashBtn.className = "wfb-tool-btn";
  trashBtn.title = "선택 항목 휴지통으로 삭제 (Delete)";
  trashBtn.appendChild(createIcon("trash-2", 13));
  trashBtn.addEventListener("click", () => void performTrashPaths(Array.from(state.selectedPaths)));
  floatingBarEl.appendChild(trashBtn);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "wfb-tool-btn";
  clearBtn.title = "선택 해제 (Esc)";
  clearBtn.appendChild(createIcon("x", 13));
  clearBtn.addEventListener("click", () => {
    state.selectedPaths.clear();
    state.selectionAnchorPath = null;
    renderAll();
  });
  floatingBarEl.appendChild(clearBtn);
}

function syncDirectoryWatcher(): void {
  const roots = new Set<string>();
  const active = getActiveTab(state);
  if (active?.rootPath) roots.add(active.rootPath);

  const extraSubfolders = Array.from(state.expandedSubfolders.keys());
  void watchDirectories(Array.from(roots), extraSubfolders);
}

async function refreshVisibleTabs(): Promise<void> {
  const active = getActiveTab(state);
  if (active) await refreshTabQuietly(active.id);
}

function applyBulkCardSize(action: string): void {
  const active = getActiveTab(state);
  if (!active?.snapshot) return;

  pushUndoSnapshot(state, "카드 크기 일괄 적용");
  for (const card of active.snapshot.cards) {
    const key = getCardStateKey(card);
    if (action === "reset") {
      state.cardSizes.delete(key);
    } else if (action === "lock-all") {
      const cur = getCardSizeConfig(state, key);
      state.cardSizes.set(key, {
        preset: cur.preset === "inf" ? "l" : cur.preset,
        colRatio: cur.colRatio,
        rows: cur.rows,
        locked: true,
      });
    } else if (action === "unlock-all") {
      const cur = getCardSizeConfig(state, key);
      state.cardSizes.set(key, { ...cur, locked: false });
    } else {
      const preset = action as CardSizePreset;
      const cur = getCardSizeConfig(state, key);
      state.cardSizes.set(key, {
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

  // [ID 3.11] Windows 탐색기 동일 3버튼 내비게이션: 뒤로(Alt+←) · 앞으로(Alt+→) · 위로(Alt+↑ / Backspace)
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "wfb-tool-btn";
  backBtn.title = "뒤로 이동 (Alt+← 또는 마우스 뒤로 버튼)";
  backBtn.disabled = !active || active.historyIndex <= 0;
  backBtn.appendChild(createIcon("arrow-left", 15));
  backBtn.addEventListener("click", () => {
    if (active) void goHistoryStep(active.id, -1);
  });
  left.appendChild(backBtn);

  const forwardBtn = document.createElement("button");
  forwardBtn.type = "button";
  forwardBtn.className = "wfb-tool-btn";
  forwardBtn.title = "앞으로 이동 (Alt+→ 또는 마우스 앞으로 버튼)";
  forwardBtn.disabled = !active || active.historyIndex < 0 || active.historyIndex >= active.history.length - 1;
  forwardBtn.appendChild(createIcon("arrow-right", 15));
  forwardBtn.addEventListener("click", () => {
    if (active) void goHistoryStep(active.id, 1);
  });
  left.appendChild(forwardBtn);

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "wfb-tool-btn";
  upBtn.title = "상위 폴더로 이동 (Alt+↑ 또는 Backspace)";
  upBtn.disabled = !active?.snapshot?.parentPath;
  upBtn.appendChild(createIcon("arrow-up", 15));
  upBtn.addEventListener("click", () => {
    const parent = active?.snapshot?.parentPath;
    if (active && parent) {
      void navigateTab(active.id, parent, undefined, { focusChildPath: active.rootPath });
    }
  });
  left.appendChild(upBtn);

  if (addressBarEditing && active) {
    // [ID 3.10] 탐색기 스타일 인라인 주소창 (Ctrl+L / Alt+D / 브레드크럼 클릭)
    const addrInput = document.createElement("input");
    addrInput.type = "text";
    addrInput.className = "wfb-address-input";
    addrInput.value = active.rootPath;
    addrInput.placeholder = "이동할 폴더 또는 파일 경로를 입력하거나 붙여넣으세요 (Enter 이동 · Esc 취소)";
    let isSubmitting = false;

    const finishEdit = () => {
      if (!addressBarEditing) return;
      addressBarEditing = false;
      renderToolbar();
    };

    const submitAddress = async () => {
      if (isSubmitting) return;
      const raw = addrInput.value.trim();
      if (!raw || normalizePathKey(raw) === normalizePathKey(active.rootPath)) {
        finishEdit();
        return;
      }
      isSubmitting = true;
      try {
        const resolved = await resolveNavigationPath(raw);
        addressBarEditing = false;
        await navigateTab(active.id, resolved.dirPath);
        if (resolved.focusItemPath && active.snapshot) {
          const targetNorm = normalizePathKey(resolved.focusItemPath);
          const ownerCard = active.snapshot.cards.find((c) =>
            c.items.some((item) => normalizePathKey(item.path) === targetNorm),
          );
          const matchedItem = ownerCard?.items.find((item) => normalizePathKey(item.path) === targetNorm);
          if (ownerCard && matchedItem) {
            active.focusedCardPath = ownerCard.path;
            active.focusedItemPath = matchedItem.path;
            state.inspectedEntry = matchedItem;
            applyFocusDom(boardPanesEl, active, true);
            renderStatusBar(statusBarEl, state);
          }
        }
      } catch (err) {
        showToast(String(err));
        addrInput.focus();
        addrInput.select();
      } finally {
        isSubmitting = false;
      }
    };

    addrInput.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.code === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void submitAddress();
      } else if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finishEdit();
      }
    });
    addrInput.addEventListener("blur", () => {
      if (!isSubmitting) finishEdit();
    });

    left.appendChild(addrInput);
    requestAnimationFrame(() => {
      addrInput.focus();
      addrInput.select();
    });
  } else {
    const crumb = document.createElement("div");
    crumb.className = "wfb-root-crumb";
    crumb.title = active?.rootPath
      ? `${active.rootPath}\n(클릭 또는 Ctrl+L / Alt+D로 경로 직접 입력·복사)`
      : "";
    crumb.addEventListener("click", () => {
      if (!active) return;
      addressBarEditing = true;
      renderToolbar();
    });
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
  }

  const right = document.createElement("div");
  right.className = "wfb-toolbar-right";

  // [ID 5.4] 캡슐형 Search... 창 (Rust 인메모리 + 한글 초성 검색 연결)
  const searchBox = document.createElement("label");
  searchBox.className = "wfb-search-box";
  searchBox.appendChild(createIcon("search", 13));
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "wfb-search-input";
  searchInput.placeholder = "전체 검색... (> 현재 폴더)";
  searchInput.title = "내 작업공간 전체 초고속 검색 · 맨 앞 '>' 또는 체크박스로 현재 폴더만 검색 (/ · Ctrl+F)";
  searchBox.appendChild(searchInput);
  searchController.attachInput(searchInput, searchBox);
  right.appendChild(searchBox);

  // [ID 4.10] 2D Flow 보드 <-> 1열 자세히 보기 1클릭 세그먼트 스위치 (현재 탭·폴더별 기억, 단축키 V)
  const activeViewMode = resolveFolderViewMode(state, active?.snapshot?.rootPath ?? active?.rootPath);
  const isDetailView = activeViewMode === "detail";

  const viewToggle = document.createElement("div");
  viewToggle.className = "wfb-view-toggle";

  const boardModeBtn = document.createElement("button");
  boardModeBtn.type = "button";
  boardModeBtn.className = `wfb-view-toggle-btn${!isDetailView ? " is-active" : ""}`;
  boardModeBtn.title = "2D Flow 보드 보기 (V)";
  boardModeBtn.appendChild(createIcon("layout-grid", 13));
  boardModeBtn.addEventListener("click", () => setActiveFolderViewMode("board"));
  viewToggle.appendChild(boardModeBtn);

  const detailModeBtn = document.createElement("button");
  detailModeBtn.type = "button";
  detailModeBtn.className = `wfb-view-toggle-btn${isDetailView ? " is-active" : ""}`;
  detailModeBtn.title = "1열 자세히 보기 — 수정일·유형·크기 정렬 (V)";
  detailModeBtn.appendChild(createIcon("list", 13));
  detailModeBtn.addEventListener("click", () => setActiveFolderViewMode("detail"));
  viewToggle.appendChild(detailModeBtn);

  right.appendChild(viewToggle);

  if (!isDetailView) {
    const fileSortBtn = document.createElement("button");
    fileSortBtn.type = "button";
    fileSortBtn.className = "wfb-tool-btn";
    fileSortBtn.title =
      state.fileSortMode === "modified"
        ? "파일 정렬: 최근 수정순 (클릭하여 이름순 전환)"
        : "파일 정렬: 이름순 (클릭하여 최근 수정순 전환)";
    fileSortBtn.appendChild(createIcon(state.fileSortMode === "modified" ? "clock" : "arrow-down-az", 15));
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
        { id: "s", label: "전체 1/3열", onSelect: () => applyBulkCardSize("s") },
        { id: "m", label: "전체 1/2열 (기본)", onSelect: () => applyBulkCardSize("m") },
        { id: "l", label: "전체 1열 (꽉참)", onSelect: () => applyBulkCardSize("l") },
        { id: "inf", label: "전체 ∞ (자동 확장)", onSelect: () => applyBulkCardSize("inf") },
        { id: "sep1", label: "", separator: true, onSelect: () => {} },
        { id: "lock-all", label: "전체 높이 강제 고정", icon: "lock", onSelect: () => applyBulkCardSize("lock-all") },
        { id: "unlock-all", label: "전체 높이 고정 해제", icon: "unlock", onSelect: () => applyBulkCardSize("unlock-all") },
        { id: "sep2", label: "", separator: true, onSelect: () => {} },
        { id: "reset", label: "기본 크기로 초기화", icon: "refresh-cw", onSelect: () => applyBulkCardSize("reset") },
      ]);
    });
    right.appendChild(bulkSizeBtn);

    // [ID 4.1.7] Flow 열 N분할 스냅 토글 <-> 자유 열 너비 단순 토글 버튼 (옵시디언 원본 스타일)
    const splitSnapBtn = document.createElement("button");
    splitSnapBtn.type = "button";
    splitSnapBtn.className = `wfb-tool-btn${state.flowSplitMode ? " is-active" : ""}`;
    splitSnapBtn.title = state.flowSplitMode
      ? `열 분할 스냅 (${state.flowCols}분할) — 클릭하여 자유 너비로 전환`
      : "자유 열 너비 — 클릭하여 N분할 스냅으로 전환";
    splitSnapBtn.appendChild(createIcon("columns-3", 15));
    splitSnapBtn.addEventListener("click", () => {
      state.flowSplitMode = !state.flowSplitMode;
      scheduleSave(state);
      showToast(state.flowSplitMode ? `열 분할 스냅 (${state.flowCols}분할)` : "자유 열 너비 모드");
      renderAll();
    });
    right.appendChild(splitSnapBtn);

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
  }

  const themeBtn = document.createElement("button");
  themeBtn.type = "button";
  themeBtn.className = "wfb-tool-btn";
  const themeIcon = state.theme === "dark" ? "moon" : state.theme === "light" ? "sun" : "monitor";
  const themeLabel =
    state.theme === "dark" ? "다크 모드" : state.theme === "light" ? "라이트 모드" : "시스템 테마";
  themeBtn.title = `테마: ${themeLabel} (클릭하여 전환)`;
  themeBtn.appendChild(createIcon(themeIcon, 15));
  themeBtn.addEventListener("click", () => {
    state.theme = state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
    applyTheme();
    scheduleSave(state);
    const nextLabel =
      state.theme === "dark" ? "다크 모드" : state.theme === "light" ? "라이트 모드" : "시스템 테마";
    showToast(`테마: ${nextLabel}`);
    renderToolbar();
  });
  right.appendChild(themeBtn);

  const helpBtn = document.createElement("button");
  helpBtn.type = "button";
  helpBtn.className = "wfb-tool-btn";
  helpBtn.title = "단축키 도움말 (?)";
  helpBtn.appendChild(createIcon("help-circle", 15));
  helpBtn.addEventListener("click", () => {
    closeSettingsModal();
    toggleShortcutModal();
  });
  right.appendChild(helpBtn);

  const settingsBtn = document.createElement("button");
  settingsBtn.type = "button";
  settingsBtn.className = "wfb-tool-btn";
  settingsBtn.title = "설정 (Ctrl+,)";
  settingsBtn.appendChild(createIcon("settings", 15));
  settingsBtn.addEventListener("click", () => openSettingsDialog());
  right.appendChild(settingsBtn);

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
      // [ID 6.6] 카드 헤더 클릭 등 일반 포커스 변경 시 이전 Shift 앵커와 다중 선택 초기화
      state.selectionAnchorPath = itemPath ?? cardPath;
      if (state.selectedPaths.size > 0) {
        state.selectedPaths.clear();
        boardPanesEl
          .querySelectorAll<HTMLElement>(".wfb-row.is-selected, .wfb-card.is-selected, .wfb-card-header.is-selected")
          .forEach((el) => el.classList.remove("is-selected"));
        renderFloatingBar();
      }
      state.inspectedEntry = findEntryByPath(state, tab, itemPath ?? cardPath);
      applyFocusDom(boardPanesEl, tab, false);
      renderStatusBar(statusBarEl, state);
    },
    // [ID 6.6] 1단계 폴더 카드 헤더 Ctrl/Shift+클릭 다중 선택
    onSelectFolderCardClick: (tabId, card, modifiers) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab?.snapshot || card.isRootFiles || card.isMemo) return;
      const realFolders = getOrderedCards(state, tab.rootPath, tab.snapshot.cards).filter(
        (c) => !c.isRootFiles && !c.isMemo,
      );
      const folderPaths = realFolders.map((c) => c.path);

      if (modifiers.shift) {
        const anchor =
          state.selectionAnchorPath && folderPaths.includes(state.selectionAnchorPath)
            ? state.selectionAnchorPath
            : tab.focusedCardPath && folderPaths.includes(tab.focusedCardPath)
              ? tab.focusedCardPath
              : card.path;
        const aIdx = folderPaths.indexOf(anchor);
        const bIdx = folderPaths.indexOf(card.path);
        state.selectedPaths.clear();
        if (aIdx !== -1 && bIdx !== -1) {
          const [start, end] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
          for (let i = start; i <= end; i++) {
            state.selectedPaths.add(folderPaths[i]);
          }
        } else {
          state.selectedPaths.add(card.path);
        }
        state.selectionAnchorPath = anchor;
        tab.focusedCardPath = card.path;
        tab.focusedItemPath = null;
        state.inspectedEntry = findEntryByPath(state, tab, card.path);
        renderAll();
        return;
      }

      if (modifiers.ctrl) {
        // 기존 단일 포커스된 다른 실제 폴더 카드가 있으면 함께 다중 선택에 포함
        if (
          state.selectedPaths.size === 0 &&
          tab.focusedItemPath === null &&
          tab.focusedCardPath &&
          tab.focusedCardPath !== card.path &&
          folderPaths.includes(tab.focusedCardPath)
        ) {
          state.selectedPaths.add(tab.focusedCardPath);
        }
        if (state.selectedPaths.has(card.path)) {
          state.selectedPaths.delete(card.path);
        } else {
          state.selectedPaths.add(card.path);
        }
        state.selectionAnchorPath = card.path;
        tab.focusedCardPath = card.path;
        tab.focusedItemPath = null;
        state.inspectedEntry = findEntryByPath(state, tab, card.path);
        renderAll();
      }
    },
    onSelectRowClick: (tabId, cardPath, entry, flatRows, modifiers) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab) return;

      if (modifiers.shift) {
        const anchor = state.selectionAnchorPath ?? tab.focusedItemPath ?? entry.path;
        const aIdx = flatRows.findIndex((r) => r.entry.path === anchor);
        const bIdx = flatRows.findIndex((r) => r.entry.path === entry.path);
        state.selectedPaths.clear();
        if (aIdx !== -1 && bIdx !== -1) {
          const [start, end] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
          for (let i = start; i <= end; i++) {
            state.selectedPaths.add(flatRows[i].entry.path);
          }
        } else {
          state.selectedPaths.add(entry.path);
        }
        state.selectionAnchorPath = anchor;
        tab.focusedCardPath = cardPath;
        tab.focusedItemPath = entry.path;
        state.inspectedEntry = entry;
        renderAll();
        return;
      }

      if (modifiers.ctrl) {
        // [ID 6.6] 단일 포커스(예비 선택) 상태에서 Cmd/Ctrl+클릭 시 기존 포커스 항목도 함께 다중 선택에 포함
        if (
          state.selectedPaths.size === 0 &&
          tab.focusedItemPath &&
          tab.focusedItemPath !== entry.path
        ) {
          state.selectedPaths.add(tab.focusedItemPath);
        }
        if (state.selectedPaths.has(entry.path)) {
          state.selectedPaths.delete(entry.path);
        } else {
          state.selectedPaths.add(entry.path);
        }
        state.selectionAnchorPath = entry.path;
        tab.focusedCardPath = cardPath;
        tab.focusedItemPath = entry.path;
        state.inspectedEntry = entry;
        renderAll();
        return;
      }

      const hadSelection = state.selectedPaths.size > 0;
      state.selectedPaths.clear();
      state.selectionAnchorPath = entry.path;
      tab.focusedCardPath = cardPath;
      tab.focusedItemPath = entry.path;
      state.inspectedEntry = entry;
      if (hadSelection) {
        renderAll();
      } else {
        applyFocusDom(boardPanesEl, tab, false);
        renderStatusBar(statusBarEl, state);
      }
    },
    onUpdateCardSize: (cardPath, config) => {
      pushUndoSnapshot(state, "카드 크기 변경");
      state.cardSizes.set(cardPath, config);
      scheduleSave(state);
      renderAll();
    },
    onToggleCardSortMode: (cardPath, resetToDefault) => {
      toggleCardSortMode(cardPath, resetToDefault);
    },
    onColumnWidthChange: (width) => {
      state.columnWidth = width;
      scheduleSave(state);
      renderToolbar();
    },
    onFlowColsChange: (cols) => {
      state.flowCols = cols;
      scheduleSave(state);
      renderToolbar();
    },
    onTogglePinItem: (parentPath, itemPath) => {
      togglePinItem(parentPath, itemPath);
    },
    onCommitInlineRename: (oldPath, newName) => {
      void performRenameEntry(oldPath, newName);
    },
    onCancelInlineRename: () => {
      state.renamingPath = null;
      renderAll();
    },
    onEmptyAreaClick: (tabId, _cardPath) => {
      // [ID 6.6] 보드 빈 여백·카드 빈 여백 클릭 -> 선택 및 카드/항목 포커스 완전 해제 (카드 제목으로 튀는 현상 제거)
      const tab = state.tabs.find((t) => t.id === tabId);
      let changed = false;
      if (state.selectedPaths.size > 0) {
        state.selectedPaths.clear();
        state.selectionAnchorPath = null;
        changed = true;
      }
      if (tab && (tab.focusedCardPath !== null || tab.focusedItemPath !== null)) {
        tab.focusedCardPath = null;
        tab.focusedItemPath = null;
        state.inspectedEntry = null;
        changed = true;
      }
      if (changed) {
        boardPanesEl
          .querySelectorAll<HTMLElement>(".wfb-row.is-selected, .wfb-card.is-selected, .wfb-card-header.is-selected")
          .forEach((el) => el.classList.remove("is-selected"));
        if (tab) applyFocusDom(boardPanesEl, tab, false);
        renderFloatingBar();
        renderStatusBar(statusBarEl, state);
      }
    },
    onContextMenu: (e, target) => {
      handleContextMenu(e, target);
    },
    onStartEditMemo: (tabId, card) => {
      startEditMemoCard(tabId, card.path);
    },
    onMemoDraftChange: (tabId, card, value) => {
      handleMemoDraftChange(tabId, card, value);
    },
    onCommitEditMemo: (tabId, card, value) => {
      handleCommitEditMemo(tabId, card, value);
    },
    onChangeDetailSort: (key) => {
      changeDetailSort(key);
    },
    onUpdateDetailColumns: (columns) => {
      state.detailColumns = columns;
      scheduleSave(state);
      renderAll();
    },
  };
}

function renderAll(): void {
  applyTheme();
  appEl.classList.toggle("has-subfolder-guides", state.showSubfolderGuides);
  appEl.classList.toggle("has-card-borders", state.showCardBorders);

  renderTabBar(tabBarEl, state, {
    onSelectTab: (tabId) => {
      if (state.memoEditor && state.memoEditor.tabId !== tabId) {
        void flushMemoSave(true);
      }
      state.activeTabId = tabId;
      state.selectedPaths.clear();
      state.selectionAnchorPath = null;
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
    onOpenFavoriteFile: (path, revealInNewTab) => {
      if (revealInNewTab) {
        void openFileLocationInBoard(path, true);
      } else {
        void openItem(path);
      }
    },
    onFavoriteContextMenu: (e, fav) => {
      const menuItems: ContextMenuItem[] = [];
      if (fav.isFile) {
        menuItems.push({
          label: "열기 (실행)",
          icon: "external-link",
          onSelect: () => void openItem(fav.path),
        });
        menuItems.push({
          label: "파일 위치로 이동",
          icon: "arrow-right",
          onSelect: () => void openFileLocationInBoard(fav.path, false),
        });
        menuItems.push({
          label: "새 탭에서 위치 열기",
          icon: "plus",
          onSelect: () => void openFileLocationInBoard(fav.path, true),
        });
      } else {
        menuItems.push({
          label: "폴더 열기",
          icon: "arrow-right",
          onSelect: () => {
            const active = getActiveTab(state);
            if (active) void navigateTab(active.id, fav.path, fav.label);
            else void openTab(fav.path, fav.label, false);
          },
        });
        menuItems.push({
          label: "새 탭에서 열기",
          icon: "plus",
          onSelect: () => void openTab(fav.path, fav.label, false),
        });
      }
      menuItems.push({ separator: true });
      menuItems.push({
        label: "탐색기에서 보기",
        icon: "external-link",
        onSelect: () => void revealItem(fav.path),
      });
      menuItems.push({
        label: "즐겨찾기에서 제거",
        icon: "x",
        danger: true,
        onSelect: () => toggleFavoriteFolder(fav.path, fav.label, Boolean(fav.isFile)),
      });
      openContextMenu(e.clientX, e.clientY, menuItems);
    },
    onOpenAddFavoriteMenu: (anchorEl) => {
      const active = getActiveTab(state);
      const curAlreadyFav = active ? isFavoriteFolder(active.rootPath) : false;
      togglePopoverMenu(anchorEl, [
        {
          id: "add-current",
          label: active
            ? curAlreadyFav
              ? `현재 폴더 이미 등록됨 (${active.title})`
              : `현재 폴더 추가 (${active.title})`
            : "현재 폴더 추가",
          icon: "star",
          onSelect: () => {
            if (!active) return;
            if (curAlreadyFav) {
              showToast("이미 즐겨찾기에 등록되어 있습니다");
              return;
            }
            toggleFavoriteFolder(active.rootPath, active.title);
          },
        },
        {
          id: "add-by-path",
          label: "폴더·파일 경로 직접 추가...",
          icon: "folder-plus",
          onSelect: () => promptAddFavoriteByPath(),
        },
      ]);
    },
    onRemoveFavorite: (path) => {
      const norm = normalizePathKey(path);
      const removed = state.favorites.find((f) => normalizePathKey(f.path) === norm);
      state.favorites = state.favorites.filter((f) => normalizePathKey(f.path) !== norm);
      scheduleSave(state);
      renderAll();
      if (removed && !removed.isFile) {
        void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
      }
    },
    onOpenRecycleBin: () => {
      void openRecycleBin();
    },
  });

  renderBoardPanes(boardPanesEl, state, createBoardCallbacks());
  renderFloatingBar();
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

// [ID 7.1] 영속 저장된 하위 폴더 펼침 상태 지연 복원 -> 현재 스냅샷에 노출되는 카드 하위 경로만 선별 로딩
async function hydrateExpandedSubfoldersForCards(cardPaths: string[]): Promise<boolean> {
  if (state.persistedExpandedSubfolders.size === 0 || cardPaths.length === 0) return false;

  const activeCardNorms = cardPaths
    .filter((p) => !state.collapsedCards.has(p))
    .map((p) => normalizePathKey(p));
  if (activeCardNorms.length === 0) return false;

  const toLoad: string[] = [];
  for (const subPath of state.persistedExpandedSubfolders) {
    if (state.expandedSubfolders.has(subPath)) continue;
    const normSub = normalizePathKey(subPath);
    if (activeCardNorms.some((cardNorm) => normSub.startsWith(`${cardNorm}/`))) {
      toLoad.push(subPath);
    }
  }

  if (toLoad.length === 0) return false;

  let loadedAny = false;
  await Promise.all(
    toLoad.map(async (subPath) => {
      try {
        const children = await readFolderChildren(subPath);
        state.expandedSubfolders.set(subPath, children);
        loadedAny = true;
      } catch {
        // 일시적으로 없는 경로는 메모리 캐시에만 건너뛰고 14일 유예 GC에 위임
      }
    }),
  );
  return loadedAny;
}

async function hydrateExpandedSubfoldersForSnapshot(snapshot: BoardSnapshot): Promise<boolean> {
  const folderCardPaths = snapshot.cards.filter((c) => !c.isRootFiles).map((c) => c.path);
  return hydrateExpandedSubfoldersForCards(folderCardPaths);
}

// [ID 4.1] 드라이브 루트(C:\, D:\) 판별 -> 시스템 대량 폴더 자동 펼침 폭주 방지
function isDriveRootPath(p: string): boolean {
  const t = p.trim();
  return /^[a-zA-Z]:[\\/]?$/.test(t) || t === "/";
}

// [ID 4.1] 주어진 항목 목록의 직계 1단계 하위 폴더만 자동 펼침 (손자 폴더 미펼침 · 사용자가 직접 접은 폴더는 예외 존중)
async function autoExpandImmediateChildDirs(entries: FsEntry[], maxCount = 40): Promise<boolean> {
  if (!state.autoExpandOneLevelSubfolders || entries.length === 0) return false;
  const targets = entries
    .filter(
      (e) =>
        e.isDir &&
        !state.expandedSubfolders.has(e.path) &&
        !state.manuallyCollapsedSubfolders.has(normalizePathKey(e.path)),
    )
    .slice(0, maxCount);
  if (targets.length === 0) return false;

  let loadedAny = false;
  await Promise.all(
    targets.map(async (dir) => {
      try {
        const children = await readFolderChildren(dir.path);
        // 로딩 도중 사용자가 수동으로 접었거나 옵션을 껐으면 무시
        if (
          !state.autoExpandOneLevelSubfolders ||
          state.manuallyCollapsedSubfolders.has(normalizePathKey(dir.path))
        ) {
          return;
        }
        state.expandedSubfolders.set(dir.path, children);
        loadedAny = true;
      } catch {
        // 접근 불가 폴더는 조용히 건너뜀
      }
    }),
  );
  return loadedAny;
}

// [ID 4.1] 현재 보드의 펼쳐진 폴더 카드들 바로 아래 1단계 하위 폴더 자동 펼침 (상한 40개 · 드라이브 루트 제외)
async function autoExpandBoardCardsFirstLevel(snapshot: BoardSnapshot): Promise<boolean> {
  if (!state.autoExpandOneLevelSubfolders) return false;
  if (isDriveRootPath(snapshot.rootPath)) return false;
  if (resolveFolderViewMode(state, snapshot.rootPath) !== "board") return false;

  const dirs: FsEntry[] = [];
  for (const card of snapshot.cards) {
    if (card.isRootFiles || card.isMemo) continue;
    if (state.collapsedCards.has(getCardStateKey(card))) continue;
    for (const item of card.items) {
      if (item.isDir) dirs.push(item);
    }
  }
  return autoExpandImmediateChildDirs(dirs, 40);
}

function toggleCardCollapse(cardStateKey: string): void {
  const wasCollapsed = state.collapsedCards.has(cardStateKey);
  if (wasCollapsed) {
    state.collapsedCards.delete(cardStateKey);
  } else {
    state.collapsedCards.add(cardStateKey);
  }
  scheduleSave(state);
  renderAll();
  if (wasCollapsed && !cardStateKey.startsWith(ROOT_FILES_STATE_PREFIX)) {
    const active = getActiveTab(state);
    const card = active?.snapshot?.cards.find(
      (c) => !c.isRootFiles && !c.isMemo && getCardStateKey(c) === cardStateKey,
    );
    void Promise.all([
      hydrateExpandedSubfoldersForCards([cardStateKey]),
      card ? autoExpandImmediateChildDirs(card.items, 30) : Promise.resolve(false),
    ]).then(([hydrated, autoLoaded]) => {
      if (hydrated || autoLoaded) {
        renderAll();
        syncDirectoryWatcher();
      }
    });
  }
}

function resolveActiveCardStateKey(cardPath: string): { key: string; isUnmovedRoot: boolean } {
  const active = getActiveTab(state);
  if (!active?.snapshot) return { key: cardPath, isUnmovedRoot: false };
  const ordered = getOrderedCards(state, active.rootPath, active.snapshot.cards);
  const idx = ordered.findIndex((c) => c.path === cardPath);
  if (idx < 0) return { key: cardPath, isUnmovedRoot: false };
  const card = ordered[idx];
  return {
    key: getCardStateKey(card),
    isUnmovedRoot: card.isRootFiles && idx === 0,
  };
}

// [ID 3.11] 탭별 독립 뒤로/앞으로 이동 (경로 삭제 시 현재 화면 유지 + 토스트 안내)
async function goHistoryStep(tabId: string, delta: -1 | 1): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const nextIdx = tab.historyIndex + delta;
  if (nextIdx < 0 || nextIdx >= tab.history.length) return;
  const targetPath = tab.history[nextIdx];
  try {
    await resolveNavigationPath(targetPath);
  } catch {
    showToast(`경로를 찾을 수 없습니다: ${targetPath}`);
    return;
  }
  const prevRootPath = tab.rootPath;
  tab.historyIndex = nextIdx;
  await navigateTab(tab.id, targetPath, undefined, {
    recordHistory: false,
    focusChildPath: delta < 0 ? prevRootPath : undefined,
  });
}

// [ID 4.10] 탭별 폴더 이동 시퀀스 -> 연타 이동 시 늦게 도착한 이전 스냅샷의 화면 덮어쓰기 차단
const tabNavSeq = new Map<string, number>();

// [ID 3.11 / 5.2] 탭·폴더별 마지막 포커스 & 스크롤 위치 기억 -> 뒤로가기 · 상위 폴더 · 즐겨찾기 왕복 시 정확한 위치 복원
interface FolderViewMemory {
  focusedCardPath: string | null;
  focusedItemPath: string | null;
  scrollLeft: number;
  scrollTop: number;
}
const folderViewMemory = new Map<string, FolderViewMemory>();

function folderMemoryKey(tabId: string, rootPath: string): string {
  return `${tabId}::${normalizePathKey(rootPath)}`;
}

function saveTabFolderViewMemory(tab: (typeof state.tabs)[number]): void {
  if (!tab.rootPath || !tab.snapshot) return;
  const pane = boardPanesEl.querySelector<HTMLElement>(
    `.wfb-pane[data-tab-id="${CSS.escape(tab.id)}"]`,
  );
  const detailList = pane?.querySelector<HTMLElement>(".wfb-detail-list");
  folderViewMemory.set(folderMemoryKey(tab.id, tab.rootPath), {
    focusedCardPath: tab.focusedCardPath,
    focusedItemPath: tab.focusedItemPath,
    scrollLeft: pane?.scrollLeft ?? 0,
    scrollTop: detailList?.scrollTop ?? pane?.scrollTop ?? 0,
  });
}

function resolveRestoredFolderFocus(
  tab: (typeof state.tabs)[number],
  snapshot: BoardSnapshot,
  focusChildPath?: string,
): { focusedCardPath: string | null; focusedItemPath: string | null; scrollLeft: number; scrollTop: number; hasSavedScroll: boolean } {
  const mem = folderViewMemory.get(folderMemoryKey(tab.id, snapshot.rootPath));
  const isDetail = resolveFolderViewMode(state, snapshot.rootPath) === "detail";

  if (mem && (mem.focusedCardPath !== null || mem.focusedItemPath !== null)) {
    if (isDetail) {
      if (mem.focusedItemPath) {
        const targetNorm = normalizePathKey(mem.focusedItemPath);
        const matched = getDetailOrderedEntries(state, snapshot).find(
          (e) => normalizePathKey(e.path) === targetNorm,
        );
        if (matched) {
          return {
            focusedCardPath: snapshot.rootPath,
            focusedItemPath: matched.path,
            scrollLeft: mem.scrollLeft,
            scrollTop: mem.scrollTop,
            hasSavedScroll: true,
          };
        }
      }
    } else if (mem.focusedCardPath) {
      const cardNorm = normalizePathKey(mem.focusedCardPath);
      const card = snapshot.cards.find((c) => normalizePathKey(c.path) === cardNorm);
      if (card) {
        if (mem.focusedItemPath === null) {
          if (!card.isRootFiles) {
            return {
              focusedCardPath: card.path,
              focusedItemPath: null,
              scrollLeft: mem.scrollLeft,
              scrollTop: mem.scrollTop,
              hasSavedScroll: true,
            };
          }
        } else {
          const itemNorm = normalizePathKey(mem.focusedItemPath);
          const row = flattenCardRows(state, card).find(
            (r) => normalizePathKey(r.entry.path) === itemNorm,
          );
          if (row) {
            return {
              focusedCardPath: card.path,
              focusedItemPath: row.entry.path,
              scrollLeft: mem.scrollLeft,
              scrollTop: mem.scrollTop,
              hasSavedScroll: true,
            };
          }
          if (!card.isRootFiles) {
            return {
              focusedCardPath: card.path,
              focusedItemPath: null,
              scrollLeft: mem.scrollLeft,
              scrollTop: mem.scrollTop,
              hasSavedScroll: true,
            };
          }
        }
      }
    }
  }

  // 저장된 포커스가 없거나 삭제된 경우, 상위 폴더로 빠져나온 자식 폴더에 자동 포커스
  if (focusChildPath) {
    const childNorm = normalizePathKey(focusChildPath);
    if (isDetail) {
      const matched = getDetailOrderedEntries(state, snapshot).find(
        (e) => normalizePathKey(e.path) === childNorm,
      );
      if (matched) {
        return {
          focusedCardPath: snapshot.rootPath,
          focusedItemPath: matched.path,
          scrollLeft: mem?.scrollLeft ?? 0,
          scrollTop: mem?.scrollTop ?? 0,
          hasSavedScroll: Boolean(mem),
        };
      }
    } else {
      const matchedCard = snapshot.cards.find(
        (c) => !c.isRootFiles && !c.isMemo && normalizePathKey(c.path) === childNorm,
      );
      if (matchedCard) {
        return {
          focusedCardPath: matchedCard.path,
          focusedItemPath: null,
          scrollLeft: mem?.scrollLeft ?? 0,
          scrollTop: mem?.scrollTop ?? 0,
          hasSavedScroll: Boolean(mem),
        };
      }
    }
  }

  return {
    focusedCardPath: null,
    focusedItemPath: null,
    scrollLeft: mem?.scrollLeft ?? 0,
    scrollTop: mem?.scrollTop ?? 0,
    hasSavedScroll: Boolean(mem),
  };
}

function applyRestoredScrollAndFocus(
  tab: (typeof state.tabs)[number],
  scrollLeft: number,
  scrollTop: number,
): void {
  const pane = boardPanesEl.querySelector<HTMLElement>(
    `.wfb-pane[data-tab-id="${CSS.escape(tab.id)}"]`,
  );
  if (pane) {
    pane.scrollLeft = scrollLeft;
    const detailList = pane.querySelector<HTMLElement>(".wfb-detail-list");
    if (detailList) {
      detailList.scrollTop = scrollTop;
    } else {
      pane.scrollTop = scrollTop;
    }
  }
  if (tab.focusedCardPath !== null || tab.focusedItemPath !== null) {
    applyFocusDom(boardPanesEl, tab, true);
  }
}

// [ID 3.3 / 4.2] 스냅샷 LRU 메모리 캐시 -> 최대 70개 + 총 항목 40,000개 이중 상한 + 즐겨찾기 1~9번 우선 보호
const MAX_SNAPSHOT_CACHE = 70;
const MAX_SNAPSHOT_CACHE_ENTRIES = 40_000;
const MAX_VISIBLE_PREFETCH_CARDS = 20;

interface CachedSnapshotItem {
  snapshot: BoardSnapshot;
  entryCount: number;
}

const snapshotCache = new Map<string, CachedSnapshotItem>();
let snapshotCacheTotalEntries = 0;
const inFlightPreloads = new Set<string>();
let visiblePrefetchSeq = 0;
let visiblePrefetchTimer: number | null = null;

function countSnapshotEntries(snapshot: BoardSnapshot): number {
  let total = 0;
  for (const card of snapshot.cards) {
    total += 1 + card.items.length;
  }
  return total;
}

function getProtectedFavoriteKeys(): Set<string> {
  const protectedKeys = new Set<string>();
  for (const fav of state.favorites.slice(0, 9)) {
    protectedKeys.add(normalizePathKey(fav.path));
  }
  return protectedKeys;
}

function deleteCachedSnapshot(rootPath: string): void {
  const key = normalizePathKey(rootPath);
  const existing = snapshotCache.get(key);
  if (!existing) return;
  snapshotCacheTotalEntries = Math.max(0, snapshotCacheTotalEntries - existing.entryCount);
  snapshotCache.delete(key);
}

function getCachedSnapshot(rootPath: string): BoardSnapshot | null {
  const key = normalizePathKey(rootPath);
  const hit = snapshotCache.get(key);
  if (!hit) return null;
  // LRU 갱신: 최근 사용 키를 맨 뒤로 이동
  snapshotCache.delete(key);
  snapshotCache.set(key, hit);
  return hit.snapshot;
}

function putCachedSnapshot(snapshot: BoardSnapshot): void {
  const key = normalizePathKey(snapshot.rootPath);
  const entryCount = countSnapshotEntries(snapshot);
  const prev = snapshotCache.get(key);
  if (prev) {
    snapshotCacheTotalEntries = Math.max(0, snapshotCacheTotalEntries - prev.entryCount);
    snapshotCache.delete(key);
  }
  snapshotCache.set(key, { snapshot, entryCount });
  snapshotCacheTotalEntries += entryCount;

  const protectedKeys = getProtectedFavoriteKeys();
  while (
    snapshotCache.size > MAX_SNAPSHOT_CACHE ||
    (snapshotCacheTotalEntries > MAX_SNAPSHOT_CACHE_ENTRIES && snapshotCache.size > 1)
  ) {
    // 1순위: 즐겨찾기 1~9번이 아닌 가장 오래된 일반 폴더부터 방출 (캐시 오염 방지)
    let victimKey: string | null = null;
    for (const candKey of snapshotCache.keys()) {
      if (candKey === key) continue;
      if (!protectedKeys.has(candKey)) {
        victimKey = candKey;
        break;
      }
    }
    // 2순위: 모든 항목이 보호 대상인데 총 항목 상한을 초과한 극단적 경우에만 가장 오래된 타 항목 방출
    if (victimKey === null) {
      for (const candKey of snapshotCache.keys()) {
        if (candKey !== key) {
          victimKey = candKey;
          break;
        }
      }
    }
    if (victimKey === null) break;
    const victim = snapshotCache.get(victimKey);
    if (victim) {
      snapshotCacheTotalEntries = Math.max(0, snapshotCacheTotalEntries - victim.entryCount);
    }
    snapshotCache.delete(victimKey);
  }
}

function snapshotsEqual(a: BoardSnapshot, b: BoardSnapshot): boolean {
  if (a.rootPath !== b.rootPath || a.rootName !== b.rootName || a.parentPath !== b.parentPath) {
    return false;
  }
  if (a.cards.length !== b.cards.length) return false;
  for (let i = 0; i < a.cards.length; i++) {
    const ca = a.cards[i];
    const cb = b.cards[i];
    if (
      ca.path !== cb.path ||
      ca.name !== cb.name ||
      ca.isRootFiles !== cb.isRootFiles ||
      Boolean(ca.isMemo) !== Boolean(cb.isMemo) ||
      ca.memoContent !== cb.memoContent ||
      ca.memoReadOnlyReason !== cb.memoReadOnlyReason ||
      ca.modifiedMs !== cb.modifiedMs ||
      ca.totalCount !== cb.totalCount ||
      ca.items.length !== cb.items.length
    ) {
      return false;
    }
    for (let j = 0; j < ca.items.length; j++) {
      const ia = ca.items[j];
      const ib = cb.items[j];
      if (
        ia.path !== ib.path ||
        ia.name !== ib.name ||
        ia.size !== ib.size ||
        ia.modifiedMs !== ib.modifiedMs ||
        ia.isDir !== ib.isDir ||
        ia.isCloudPlaceholder !== ib.isCloudPlaceholder
      ) {
        return false;
      }
    }
  }
  return true;
}

async function preloadSnapshotIntoCache(rootPath: string): Promise<void> {
  if (!rootPath) return;
  const key = normalizePathKey(rootPath);
  if (inFlightPreloads.has(key)) return;
  inFlightPreloads.add(key);
  try {
    const snap = await loadBoardSnapshot(rootPath, { skipSearchWarmup: true });
    putCachedSnapshot(snap);
  } catch {
    // 일시적 접근 불가/외장 드라이브 미연결 경로는 조용히 건너뜀
  } finally {
    inFlightPreloads.delete(key);
  }
}

// [ID 3.3 / 4.2] 앱 시작 유휴 시 즐겨찾기 1~9번(폴더만) 스냅샷 순차 1회 예열 (검색 인덱싱 생략 · UI 무차단)
async function warmupFavoriteSnapshots(): Promise<void> {
  const targets = state.favorites.slice(0, 9);
  for (const fav of targets) {
    if (fav.isFile) continue;
    if (snapshotCache.has(normalizePathKey(fav.path))) continue;
    await preloadSnapshotIntoCache(fav.path);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 40));
  }
}

// [ID 3.3] 현재 화면에 떠 있는 1단계 폴더 카드 최대 20개 백그라운드 순차 예열 (펼쳐진 카드 우선 · 이동 시 즉시 취소)
function scheduleVisibleCardsPrefetch(rootPath: string, snapshot: BoardSnapshot): void {
  const mySeq = ++visiblePrefetchSeq;
  if (visiblePrefetchTimer !== null) {
    window.clearTimeout(visiblePrefetchTimer);
    visiblePrefetchTimer = null;
  }

  const rootNorm = normalizePathKey(rootPath);
  visiblePrefetchTimer = window.setTimeout(() => {
    visiblePrefetchTimer = null;
    void (async () => {
      if (mySeq !== visiblePrefetchSeq) return;
      const active = getActiveTab(state);
      if (!active || normalizePathKey(active.rootPath) !== rootNorm) return;

      const realFolders = getOrderedCards(state, rootPath, snapshot.cards).filter(
        (c) => !c.isRootFiles && !c.isMemo,
      );
      if (realFolders.length === 0) return;

      const expandedFirst = realFolders.filter((c) => !state.collapsedCards.has(getCardStateKey(c)));
      const collapsedAfter = realFolders.filter((c) => state.collapsedCards.has(getCardStateKey(c)));
      const targets = [...expandedFirst, ...collapsedAfter].slice(0, MAX_VISIBLE_PREFETCH_CARDS);

      for (const card of targets) {
        if (mySeq !== visiblePrefetchSeq) return;
        const curActive = getActiveTab(state);
        if (!curActive || normalizePathKey(curActive.rootPath) !== rootNorm) return;
        if (snapshotCache.has(normalizePathKey(card.path))) continue;

        await preloadSnapshotIntoCache(card.path);
        if (mySeq !== visiblePrefetchSeq) return;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
      }
    })();
  }, 400);
}

function recordTabHistory(tab: (typeof state.tabs)[number], rootPath: string, shouldRecord: boolean): void {
  if (!shouldRecord) return;
  const curHistPath = tab.historyIndex >= 0 ? tab.history[tab.historyIndex] : null;
  if (!curHistPath || normalizePathKey(curHistPath) !== normalizePathKey(rootPath)) {
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push(rootPath);
    if (tab.history.length > 100) {
      tab.history.shift();
    }
    tab.historyIndex = tab.history.length - 1;
  }
}

async function navigateTab(
  tabId: string,
  rootPath: string,
  titleOverride?: string,
  options?: { recordHistory?: boolean; focusChildPath?: string },
): Promise<void> {
  if (state.memoEditor && state.memoEditor.tabId === tabId) {
    await flushMemoSave(true);
  }
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  // [ID 3.11 / 5.2] 다른 폴더로 떠나기 직전 현재 폴더의 포커스 & 스크롤 위치를 세션 메모리에 저장
  if (tab.rootPath && normalizePathKey(tab.rootPath) !== normalizePathKey(rootPath)) {
    saveTabFolderViewMemory(tab);
  }

  const mySeq = (tabNavSeq.get(tabId) ?? 0) + 1;
  tabNavSeq.set(tabId, mySeq);

  // [ID 3.3 / 4.2] SWR 즉시 전환 -> 캐시 적중 시 0ms 화면 전환 후 백그라운드 무음 검증(변화 없으면 재렌더 0회)
  const cached = getCachedSnapshot(rootPath);
  if (cached) {
    recordTabHistory(tab, rootPath, options?.recordHistory !== false);
    const restored = resolveRestoredFolderFocus(tab, cached, options?.focusChildPath);
    tab.rootPath = rootPath;
    tab.snapshot = cached;
    tab.title = titleOverride ?? cached.rootName;
    tab.loading = false;
    tab.error = null;
    tab.focusedCardPath = restored.focusedCardPath;
    tab.focusedItemPath = restored.focusedItemPath;
    state.selectedPaths.clear();
    state.selectionAnchorPath = null;
    state.inspectedEntry = findEntryByPath(
      state,
      tab,
      restored.focusedItemPath ?? restored.focusedCardPath,
    );
    scheduleSave(state);
    renderAll();
    applyRestoredScrollAndFocus(tab, restored.scrollLeft, restored.scrollTop);
    syncDirectoryWatcher();
    if (tab.id === state.activeTabId) {
      scheduleVisibleCardsPrefetch(rootPath, cached);
      void autoExpandBoardCardsFirstLevel(cached).then((loaded) => {
        if (loaded && tabNavSeq.get(tabId) === mySeq) {
          // 1단계 하위 폴더가 뒤늦게 펼쳐진 경우 기억해 둔 하위 항목 포커스가 있으면 재시도
          if (tab.focusedItemPath === null) {
            const retried = resolveRestoredFolderFocus(tab, cached, options?.focusChildPath);
            if (retried.focusedItemPath !== null) {
              tab.focusedCardPath = retried.focusedCardPath;
              tab.focusedItemPath = retried.focusedItemPath;
              state.inspectedEntry = findEntryByPath(state, tab, retried.focusedItemPath);
            }
          }
          renderAll();
          if (tab.focusedCardPath !== null || tab.focusedItemPath !== null) {
            applyFocusDom(boardPanesEl, tab, false);
          }
          syncDirectoryWatcher();
        }
      });
    }

    try {
      const fresh = await loadBoardSnapshot(rootPath);
      putCachedSnapshot(fresh);
      if (tabNavSeq.get(tabId) !== mySeq) return;

      let hydratedNew = false;
      if (resolveFolderViewMode(state, rootPath) === "board") {
        hydratedNew = await hydrateExpandedSubfoldersForSnapshot(fresh);
        if (tabNavSeq.get(tabId) !== mySeq) return;
      }

      if (!snapshotsEqual(cached, fresh) || hydratedNew) {
        tab.snapshot = fresh;
        tab.title = titleOverride ?? fresh.rootName;
        renderAll();
        syncDirectoryWatcher();
        if (tab.id === state.activeTabId) {
          scheduleVisibleCardsPrefetch(rootPath, fresh);
        }
      }
    } catch (err) {
      deleteCachedSnapshot(rootPath);
      if (tabNavSeq.get(tabId) !== mySeq) return;
      tab.error = String(err);
      renderAll();
    }
    return;
  }

  // [ID 4.10] 이미 스냅샷이 있는 탭은 중간 renderAll()을 건너뛰어 '이전 폴더 + 새 뷰 모드' 유령 프레임(2단계 깜빡임) 원천 제거
  const isInitialEmptyTab = !tab.snapshot;
  if (isInitialEmptyTab) {
    tab.rootPath = rootPath;
    if (titleOverride) tab.title = titleOverride;
    tab.loading = true;
    tab.error = null;
    renderAll();
  } else {
    tab.loading = true;
  }

  let restoredScroll = { scrollLeft: 0, scrollTop: 0 };
  try {
    const snapshot = await loadBoardSnapshot(rootPath);
    putCachedSnapshot(snapshot);
    if (tabNavSeq.get(tabId) !== mySeq) return;

    // 자세히 보기 모드에서는 하위 폴더 트리를 쓰지 않으므로 보드 모드일 때만 복원해 진입 지연 최소화
    if (resolveFolderViewMode(state, rootPath) === "board") {
      await hydrateExpandedSubfoldersForSnapshot(snapshot);
      if (tabNavSeq.get(tabId) !== mySeq) return;
    }

    recordTabHistory(tab, rootPath, options?.recordHistory !== false);
    const restored = resolveRestoredFolderFocus(tab, snapshot, options?.focusChildPath);
    restoredScroll = { scrollLeft: restored.scrollLeft, scrollTop: restored.scrollTop };

    // 경로·스냅샷·포커스를 원자적으로 일괄 교체한 뒤 단 1회만 렌더링
    tab.rootPath = rootPath;
    tab.snapshot = snapshot;
    tab.title = titleOverride ?? snapshot.rootName;
    tab.loading = false;
    tab.error = null;
    tab.focusedCardPath = restored.focusedCardPath;
    tab.focusedItemPath = restored.focusedItemPath;
    state.selectedPaths.clear();
    state.selectionAnchorPath = null;
    state.inspectedEntry = findEntryByPath(
      state,
      tab,
      restored.focusedItemPath ?? restored.focusedCardPath,
    );
  } catch (err) {
    if (tabNavSeq.get(tabId) !== mySeq) return;
    tab.rootPath = rootPath;
    if (titleOverride) tab.title = titleOverride;
    tab.loading = false;
    tab.error = String(err);
  }
  scheduleSave(state);
  renderAll();
  applyRestoredScrollAndFocus(tab, restoredScroll.scrollLeft, restoredScroll.scrollTop);
  syncDirectoryWatcher();
  if (tab.id === state.activeTabId && tab.snapshot) {
    scheduleVisibleCardsPrefetch(tab.rootPath, tab.snapshot);
    void autoExpandBoardCardsFirstLevel(tab.snapshot).then((loaded) => {
      if (loaded && tabNavSeq.get(tabId) === mySeq) {
        if (tab.focusedItemPath === null && tab.snapshot) {
          const retried = resolveRestoredFolderFocus(tab, tab.snapshot, options?.focusChildPath);
          if (retried.focusedItemPath !== null) {
            tab.focusedCardPath = retried.focusedCardPath;
            tab.focusedItemPath = retried.focusedItemPath;
            state.inspectedEntry = findEntryByPath(state, tab, retried.focusedItemPath);
          }
        }
        renderAll();
        if (tab.focusedCardPath !== null || tab.focusedItemPath !== null) {
          applyFocusDom(boardPanesEl, tab, false);
        }
        syncDirectoryWatcher();
      }
    });
  }
}

async function refreshTabQuietly(tabId: string): Promise<void> {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || tab.loading) return;
  // [ID 4.9] 메모 편집 중 watcher 리렌더로 커서·작성 중인 텍스트가 증발하지 않도록 편집 종료 시점까지 연기
  if (state.memoEditor && state.memoEditor.tabId === tabId) {
    pendingRefreshTabIds.add(tabId);
    return;
  }

  try {
    const snapshot = await loadBoardSnapshot(tab.rootPath);
    putCachedSnapshot(snapshot);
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
): Promise<void> {
  const tab = createTab(rootPath, title, pinned);
  state.tabs.push(tab);
  state.activeTabId = tab.id;
  await navigateTab(tab.id, rootPath, title);
}

function closeTab(tabId: string): void {
  if (state.tabs.length <= 1) return;
  if (state.memoEditor && state.memoEditor.tabId === tabId) {
    void flushMemoSave(true);
  }
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  state.tabs.splice(idx, 1);

  const memPrefix = `${tabId}::`;
  for (const key of Array.from(folderViewMemory.keys())) {
    if (key.startsWith(memPrefix)) folderViewMemory.delete(key);
  }

  if (state.activeTabId === tabId) {
    state.activeTabId = state.tabs[Math.max(0, idx - 1)]?.id ?? null;
  }
  scheduleSave(state);
  renderAll();
  syncDirectoryWatcher();
}

async function toggleSubfolder(folderPath: string): Promise<void> {
  const norm = normalizePathKey(folderPath);
  if (state.expandedSubfolders.has(folderPath)) {
    state.expandedSubfolders.delete(folderPath);
    state.persistedExpandedSubfolders.delete(folderPath);
    // [ID 4.1] 자동 1단계 펼침 ON 시 사용자가 직접 접은 하위 폴더를 예외로 기억
    if (state.autoExpandOneLevelSubfolders) {
      state.manuallyCollapsedSubfolders.add(norm);
    }
    scheduleSave(state);
    renderAll();
    syncDirectoryWatcher();
    return;
  }
  state.manuallyCollapsedSubfolders.delete(norm);
  let children: FsEntry[] = [];
  try {
    children = await readFolderChildren(folderPath);
    state.expandedSubfolders.set(folderPath, children);
  } catch {
    state.expandedSubfolders.set(folderPath, []);
  }
  state.persistedExpandedSubfolders.add(folderPath);
  // [ID 4.1] 하위 폴더를 펼칠 때 옵션 ON이면 그 바로 아래 1단계 직계 하위 폴더들도 자동 펼침 (손자 폴더 미펼침)
  if (state.autoExpandOneLevelSubfolders && children.length > 0) {
    await autoExpandImmediateChildDirs(children, 30);
  }
  scheduleSave(state);
  renderAll();
  syncDirectoryWatcher();
}

async function bootstrap(): Promise<void> {
  applyTheme();

  // [ID 6.7] Pointer Events 기반 내부 드래그 엔진 바인딩 (초록 '+' 복사 커서 영구 제거 + Windows OLE 연계 대비)
  bindPointerDrag(state, {
    boardPanesEl,
    sidebarEl,
    onReorderFolderCard: (rootPath, fromOrderKey, toOrderKey, position) => {
      reorderFolderCard(rootPath, fromOrderKey, toOrderKey, position);
    },
    onReorderPinnedItem: (parentPath, fromItemPath, toItemPath) => {
      reorderPinnedItem(parentPath, fromItemPath, toItemPath);
    },
    onMoveItemsToFolder: (paths, destDir) => {
      void performMoveItems(paths, destDir);
    },
    onExpandSubfolder: (folderPath) => {
      if (!state.expandedSubfolders.has(folderPath)) {
        void toggleSubfolder(folderPath);
      }
    },
    onScrollWindowedCard: (tabId, cardPath, deltaRows) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      const card = tab?.snapshot?.cards.find((c) => c.path === cardPath);
      if (!tab || !card) return;
      const paneEl = boardPanesEl.querySelector<HTMLElement>(
        `.wfb-pane[data-tab-id="${CSS.escape(tabId)}"]`,
      );
      const cardEl = paneEl?.querySelector<HTMLElement>(
        `.wfb-card[data-card-path="${CSS.escape(cardPath)}"]`,
      );
      if (!paneEl || !cardEl) return;
      scrollCardWindowInPlace(
        cardEl,
        card,
        tab,
        paneEl.clientHeight || window.innerHeight - 100,
        deltaRows,
        state,
        createBoardCallbacks(),
      );
    },
    // [ID 6.6] 빈 공간 사각형 드래그(마퀴) 다중 선택 동기화 -> 파일 행 & 폴더 카드 헤더 모두 포커스·플로팅 바·상태바 갱신
    onMarqueeSelectionUpdate: (tabId, lastCardPath, lastItemPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (tab && lastCardPath) {
        tab.focusedCardPath = lastCardPath;
        tab.focusedItemPath = lastItemPath;
        state.selectionAnchorPath = lastItemPath ?? lastCardPath;
        state.inspectedEntry = findEntryByPath(state, tab, lastItemPath ?? lastCardPath);
        applyFocusDom(boardPanesEl, tab, false);
      } else if (state.selectedPaths.size === 0) {
        state.selectionAnchorPath = null;
      }
      renderFloatingBar();
      renderStatusBar(statusBarEl, state);
    },
    // [ID 2.3] Windows 외부 앱(카카오톡·소통메신저·한글·탐색기) OLE DoDragDrop 첨부/이동 핸드오프
    onStartExternalDrag: async (paths) => {
      if (state.basecamp?.platform !== "windows" || paths.length === 0) return;
      try {
        const outcome = await startExternalDrag(paths);
        if (outcome === "move") {
          state.selectedPaths.clear();
          state.selectionAnchorPath = null;
          showToast(`${paths.length}개 항목 외부로 이동됨`);
          await refreshVisibleTabs();
        } else if (outcome === "copy") {
          showToast(`${paths.length}개 항목 외부 앱에 첨부/복사됨`);
        }
      } catch (err) {
        showToast(String(err));
      }
    },
    onAddFavoriteFolders: (folders, insertIndex) => {
      addFavoriteFoldersAt(folders, insertIndex);
    },
    // [ID 4.2] 즐겨찾기 내부 드래그 순서 변경 -> state.favorites 재정렬 후 1~9 번호 자동 갱신·저장
    onReorderFavorite: (fromIndex, insertIndex) => {
      if (
        fromIndex < 0 ||
        fromIndex >= state.favorites.length ||
        insertIndex === fromIndex ||
        insertIndex === fromIndex + 1
      ) {
        return;
      }
      const [moved] = state.favorites.splice(fromIndex, 1);
      if (!moved) return;
      const targetIdx = Math.max(
        0,
        Math.min(state.favorites.length, insertIndex > fromIndex ? insertIndex - 1 : insertIndex),
      );
      state.favorites.splice(targetIdx, 0, moved);
      scheduleSave(state);
      renderAll();
    },
  });

  bindKeyboardNavigation(state, {
    boardPanesEl,
    onFocusUpdated: () => {
      renderFloatingBar();
      renderStatusBar(statusBarEl, state);
    },
    onOpenFilePath: (path) => void openItem(path),
    onEnterFolder: (tabId, folderPath, folderName, forceNewTab) =>
      enterFolder(tabId, folderPath, folderName, forceNewTab),
    onStartEditMemoCard: (tabId, cardPath) => startEditMemoCard(tabId, cardPath),
    onToggleCardCollapse: (cardPath) => {
      const { key, isUnmovedRoot } = resolveActiveCardStateKey(cardPath);
      if (isUnmovedRoot) return;
      toggleCardCollapse(key);
    },
    onToggleSubfolder: (folderPath) => void toggleSubfolder(folderPath),
    onToggleCardHeightLock: (cardPath) => {
      const { key } = resolveActiveCardStateKey(cardPath);
      pushUndoSnapshot(state, "카드 높이 고정 토글");
      const cur = getCardSizeConfig(state, key);
      const nextLocked = !cur.locked;
      state.cardSizes.set(key, {
        preset: nextLocked && cur.preset === "inf" ? "l" : cur.preset,
        colRatio: cur.colRatio,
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
        boardPanesEl.clientHeight || window.innerHeight - 100,
        deltaRows,
        state,
        createBoardCallbacks(),
      );
    },
    onMoveFolderCardByDelta: (rootPath, orderKey, delta) =>
      moveFolderCardByDelta(rootPath, orderKey, delta),
    onTogglePinFocusedItem: (parentPath, itemPath) => togglePinItem(parentPath, itemPath),
    onOpenHighlightPalette: (anchorEl, targetPath) => {
      const active = getActiveTab(state);
      const focusedMemo =
        active && active.focusedItemPath === null
          ? active.snapshot?.cards.find((c) => c.isMemo && c.path === targetPath)
          : undefined;
      const styleKey = focusedMemo ? getCardStyleKey(focusedMemo) : targetPath;
      highlightPalette.open(
        anchorEl,
        styleKey,
        state.highlights.get(styleKey) ?? null,
        state.lastHighlightColor,
      );
    },
    onToggleBoldTarget: (targetPath) => {
      const active = getActiveTab(state);
      const focusedMemo =
        active && active.focusedItemPath === null
          ? active.snapshot?.cards.find((c) => c.isMemo && c.path === targetPath)
          : undefined;
      if (focusedMemo) {
        toggleBold([getCardStyleKey(focusedMemo)]);
        return;
      }
      toggleBold(resolveActionPaths(targetPath));
    },
    onUndo: () => {
      const snap = popUndoSnapshot(state);
      if (!snap) return;
      if (snap.revertMoves && snap.revertMoves.length > 0) {
        void (async () => {
          for (const mv of snap.revertMoves!) {
            try {
              await moveEntries([mv.currentPath], mv.originalParent);
            } catch {
              // 이미 수동 이동된 항목은 건너뜀
            }
          }
          showToast(`실행 취소: ${snap.label}`);
          await refreshVisibleTabs();
        })();
      } else {
        showToast(`실행 취소: ${snap.label}`);
        renderAll();
      }
    },
    onHandleOverlayKey: (e) => {
      if (isSettingsModalOpen()) {
        return handleSettingsModalKey(e);
      }
      if (isShortcutModalOpen()) {
        if (e.code === "Escape" || e.key === "?" || (e.shiftKey && e.code === "Slash")) {
          e.preventDefault();
          closeShortcutModal();
          return true;
        }
        return true;
      }
      // [ID 1.7] 이름 입력 모달 · 컨텍스트 메뉴 · 팝오버 · 검색 드롭다운을 중앙 체인으로 일원화 -> Esc 1회당 1개 레이어만 닫기
      if (isNameModalOpen()) {
        if (e.code === "Escape") {
          e.preventDefault();
          closeNameModal();
        }
        return true;
      }
      if (isContextMenuOpen() && e.code === "Escape") {
        e.preventDefault();
        closeContextMenu();
        return true;
      }
      if (isPopoverMenuOpen() && e.code === "Escape") {
        e.preventDefault();
        closePopoverMenu();
        return true;
      }
      if (searchController.isOpen() && e.code === "Escape") {
        e.preventDefault();
        searchController.close();
        return true;
      }
      return highlightPalette.handleKey(e);
    },
    onFocusSearch: () => searchController.focusSearch(),
    onFocusAddressBar: () => {
      if (!getActiveTab(state)) return;
      addressBarEditing = true;
      renderToolbar();
    },
    onToggleShortcutModal: () => {
      closeSettingsModal();
      toggleShortcutModal();
    },
    onToggleSettingsModal: () => openSettingsDialog(),
    onRangeSelect: (tabId, cardPath, anchorPath, focusPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab?.snapshot) return;
      const isDetail = resolveFolderViewMode(state, tab.rootPath) === "detail";
      let orderedPaths: string[] = [];
      if (isDetail) {
        orderedPaths = getDetailOrderedEntries(state, tab.snapshot).map((entry) => entry.path);
      } else {
        const card = tab.snapshot.cards.find((c) => c.path === cardPath);
        if (!card) return;
        orderedPaths = flattenCardRows(state, card).map((r) => r.entry.path);
      }
      const aIdx = orderedPaths.indexOf(anchorPath);
      const bIdx = orderedPaths.indexOf(focusPath);
      state.selectedPaths.clear();
      if (aIdx !== -1 && bIdx !== -1) {
        const [start, end] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
        for (let i = start; i <= end; i++) {
          state.selectedPaths.add(orderedPaths[i]);
        }
      }
      state.selectionAnchorPath = anchorPath;
      tab.focusedCardPath = isDetail ? tab.rootPath : cardPath;
      tab.focusedItemPath = focusPath;
      state.inspectedEntry = findEntryByPath(state, tab, focusPath);
      renderAll();
      applyFocusDom(boardPanesEl, tab, true);
    },
    // [ID 6.6] Shift + 4방향 -> 1단계 폴더 카드 범위 다중 선택
    onRangeSelectFolderCards: (tabId, anchorCardPath, focusCardPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab?.snapshot) return;
      const folderPaths = getOrderedCards(state, tab.rootPath, tab.snapshot.cards)
        .filter((c) => !c.isRootFiles && !c.isMemo)
        .map((c) => c.path);
      const aIdx = folderPaths.indexOf(anchorCardPath);
      const bIdx = folderPaths.indexOf(focusCardPath);
      state.selectedPaths.clear();
      if (aIdx !== -1 && bIdx !== -1) {
        const [start, end] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
        for (let i = start; i <= end; i++) {
          state.selectedPaths.add(folderPaths[i]);
        }
      } else {
        state.selectedPaths.add(focusCardPath);
      }
      state.selectionAnchorPath = anchorCardPath;
      tab.focusedCardPath = focusCardPath;
      tab.focusedItemPath = null;
      state.inspectedEntry = findEntryByPath(state, tab, focusCardPath);
      renderAll();
      applyFocusDom(boardPanesEl, tab, true);
    },
    // [ID 6.6] Ctrl/⌘ + A -> 현재 포커스된 항목이 속한 직속 부모 폴더 내부(같은 계층) 항목만 전체 선택
    // -> 펼쳐진 다른 하위 폴더의 파일까지 몽땅 선택되는 삭제·이동 사고 원천 방지
    onSelectAllInCard: (tabId, cardPath) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab?.snapshot) return;
      const isDetail = resolveFolderViewMode(state, tab.rootPath) === "detail";
      state.selectedPaths.clear();
      let scopeLabel = "";
      if (isDetail) {
        for (const entry of getDetailOrderedEntries(state, tab.snapshot)) {
          state.selectedPaths.add(entry.path);
        }
        scopeLabel = tab.title;
      } else {
        const card = tab.snapshot.cards.find((c) => c.path === cardPath);
        if (!card) return;
        const flat = flattenCardRows(state, card);
        let targetParentPath = card.path;
        if (tab.focusedItemPath) {
          const focusedNorm = normalizePathKey(tab.focusedItemPath);
          const focusedRow = flat.find((r) => normalizePathKey(r.entry.path) === focusedNorm);
          if (focusedRow) {
            targetParentPath = focusedRow.parentPath;
          }
        }
        const targetParentNorm = normalizePathKey(targetParentPath);
        for (const r of flat) {
          if (normalizePathKey(r.parentPath) === targetParentNorm) {
            state.selectedPaths.add(r.entry.path);
          }
        }
        scopeLabel =
          targetParentNorm === normalizePathKey(card.path)
            ? card.name
            : getFolderDisplayName(targetParentPath);
      }
      showToast(`${scopeLabel} 내 ${state.selectedPaths.size}개 항목 선택`);
      renderAll();
    },
    onClearTransientStates: () => {
      let changed = false;
      if (state.carry) {
        state.carry = null;
        showToast("항목 이동 취소됨");
        changed = true;
      }
      if (state.selectedPaths.size > 0) {
        state.selectedPaths.clear();
        state.selectionAnchorPath = null;
        changed = true;
      }
      if (state.clipboard?.mode === "cut") {
        state.clipboard = null;
        void clearClipboardFiles().catch(() => {});
        changed = true;
      }
      if (changed) {
        renderAll();
        return true;
      }

      // [ID 1.7] 단계별 안정감 Esc -> 일시 상태가 없으면 남아 있는 카드·항목 포커스를 먼저 해제하고,
      // 포커스까지 완전히 비어 있을 때만 다음 Esc에서 창을 트레이로 숨김
      const active = getActiveTab(state);
      if (active && (active.focusedCardPath !== null || active.focusedItemPath !== null)) {
        active.focusedCardPath = null;
        active.focusedItemPath = null;
        state.inspectedEntry = null;
        applyFocusDom(boardPanesEl, active, false);
        renderStatusBar(statusBarEl, state);
        return true;
      }
      return false;
    },
    onHideWindow: () => {
      void hideWindowSafely();
    },
    onCopySelected: () => {
      const active = getActiveTab(state);
      const cardObj = active?.snapshot?.cards.find((c) => c.path === active.focusedCardPath);
      const fallback =
        active?.focusedItemPath ?? (cardObj && !cardObj.isRootFiles && !cardObj.isMemo ? cardObj.path : null);
      const paths = resolveActionPaths(fallback);
      performCopyOrCut("copy", paths);
    },
    onCutSelected: () => {
      const active = getActiveTab(state);
      const cardObj = active?.snapshot?.cards.find((c) => c.path === active.focusedCardPath);
      const fallback =
        active?.focusedItemPath ?? (cardObj && !cardObj.isRootFiles && !cardObj.isMemo ? cardObj.path : null);
      const paths = resolveActionPaths(fallback);
      performCopyOrCut("cut", paths);
    },
    onPasteToFocused: () => {
      const dest = resolveFocusedTargetDir();
      if (dest) void performPasteInto(dest);
    },
    onStartRename: (path) => {
      state.renamingPath = path;
      renderAll();
    },
    onNewFile: () => {
      const dest = resolveFocusedTargetDir();
      if (dest) promptNewFileIn(dest);
    },
    onNewFolder: () => {
      const dest = resolveFocusedTargetDir();
      if (dest) promptNewFolderIn(dest);
    },
    onTrashSelected: () => {
      const active = getActiveTab(state);
      const focusedCard = active?.snapshot?.cards.find((c) => c.path === active.focusedCardPath);
      // [ID 4.9] 메모 카드 헤더 포커스 시 실수 Del 삭제 차단 (우클릭 '메모 삭제'로만 명시적 삭제)
      if (active?.focusedItemPath === null && focusedCard?.isMemo) return;
      const fallback = active?.focusedItemPath ?? active?.focusedCardPath ?? null;
      const paths = resolveActionPaths(fallback);
      if (paths.length > 0 && !(paths.length === 1 && paths[0] === active?.rootPath)) {
        void performTrashPaths(paths);
      }
    },
    onBulkFoldSubfolders: (expand) => {
      void bulkFoldSubfolders(expand);
    },
    onStepCarry: (direction) => stepCarryMode(direction),
    onCommitCarry: () => commitCarryMode(),
    onCancelCarry: () => cancelCarryMode(),
    // [ID 4.2 / 5.2] 1~9 / Shift+1~9 -> 즐겨찾기 N번 폴더 이동(새 탭) 또는 파일 즉시 실행(Shift: 파일 위치 새 탭)
    onNavigateFavoriteByIndex: (idx, openInNewTab) => {
      const fav = state.favorites[idx];
      if (!fav) return;
      if (fav.isFile) {
        if (openInNewTab) {
          void openFileLocationInBoard(fav.path, true);
        } else {
          void openItem(fav.path);
        }
        return;
      }
      const active = getActiveTab(state);
      if (openInNewTab || !active) {
        void openTab(fav.path, fav.label, false);
      } else if (normalizePathKey(active.rootPath) !== normalizePathKey(fav.path)) {
        void navigateTab(active.id, fav.path, fav.label);
      }
    },
    // [ID 4.2 / 6.7] Alt+1~9 -> 선택/포커스 항목(파일·폴더 카드)을 즐겨찾기 N번 폴더로 원키 즉시 이동 (파일 즐겨찾기는 안전 차단)
    onMoveSelectedToFavoriteIndex: (idx) => {
      const fav = state.favorites[idx];
      const active = getActiveTab(state);
      if (!fav || !active) return;
      if (fav.isFile) {
        showToast("파일 즐겨찾기로는 항목을 이동할 수 없습니다");
        return;
      }
      const cardObj = active.snapshot?.cards.find((c) => c.path === active.focusedCardPath);
      const fallback =
        active.focusedItemPath ?? (cardObj && !cardObj.isRootFiles && !cardObj.isMemo ? cardObj.path : null);
      const paths = resolveActionPaths(fallback);
      if (paths.length > 0) {
        void performMoveItems(paths, fav.path);
      }
    },
    onGoBack: () => {
      const active = getActiveTab(state);
      if (active) void goHistoryStep(active.id, -1);
    },
    onGoForward: () => {
      const active = getActiveTab(state);
      if (active) void goHistoryStep(active.id, 1);
    },
    onGoParent: () => {
      const active = getActiveTab(state);
      const parent = active?.snapshot?.parentPath;
      if (active && parent) {
        void navigateTab(active.id, parent, undefined, { focusChildPath: active.rootPath });
      }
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
    onToggleViewMode: () => {
      toggleActiveFolderViewMode();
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

  await onFsChanged((watchedRoots) => {
    const active = getActiveTab(state);
    if (active && watchedRoots.includes(active.rootPath)) {
      void refreshTabQuietly(active.id);
    }
  });

  // [ID 4.9] 앱 종료·창 숨김 시 편집 중이던 폴더 메모 미저장 내용 최후 플러시
  window.addEventListener("beforeunload", () => {
    if (state.memoEditor) {
      void flushMemoSave(false);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.memoEditor) {
      void flushMemoSave(false);
    }
  });

  // [ID 5.4] 글로벌 단축키·트레이 호출 시 Everything 스타일 검색창 자동 포커스
  await onBoardSummoned(() => {
    if (!state.autoFocusSearchOnSummon) return;
    if (
      isSettingsModalOpen() ||
      isShortcutModalOpen() ||
      isNameModalOpen() ||
      state.renamingPath ||
      state.memoEditor
    ) {
      return;
    }
    if (addressBarEditing) {
      addressBarEditing = false;
      renderToolbar();
    }
    closeContextMenu();
    closePopoverMenu();
    highlightPalette.close();
    searchController.focusSearch();
    window.requestAnimationFrame(() => {
      searchController.focusSearch();
    });
  });

  state.basecamp = await getBasecampInfo();
  const persisted = await hydratePersistedState(state);

  // [ID 1.2 / 1.3] 저장된 트레이 초절전 옵션 및 사용자 지정 글로벌 단축키를 백엔드에 동기화
  void setTraySuspendEnabled(state.traySuspendEnabled).catch(() => {});
  if (state.globalHotkey !== "Alt+Space") {
    void setGlobalHotkey(state.globalHotkey).catch((err) => {
      showToast(String(err));
    });
  }

  if (state.favorites.length === 0) {
    state.favorites = [...state.basecamp.favorites];
  }

  if (persisted && Array.isArray(persisted.tabs) && persisted.tabs.length > 0) {
    for (const savedTab of persisted.tabs) {
      const tab = createTab(savedTab.rootPath, savedTab.title, savedTab.pinned);
      state.tabs.push(tab);
    }
    const activeIdx = Math.max(0, Math.min(state.tabs.length - 1, persisted.activeTabIndex ?? 0));
    state.activeTabId = state.tabs[activeIdx].id;
    await Promise.all(state.tabs.map((t) => navigateTab(t.id, t.rootPath, t.title)));
  } else {
    const firstFav = state.favorites[0];
    await openTab(
      firstFav?.path ?? state.basecamp.defaultRoot,
      firstFav?.label ?? "바탕화면",
      true,
    );
  }

  let resizeTimer: number | null = null;
  let lastBoardW = boardPanesEl.clientWidth;
  let lastBoardH = boardPanesEl.clientHeight;
  const ro = new ResizeObserver(() => {
    const nextW = boardPanesEl.clientWidth;
    const nextH = boardPanesEl.clientHeight;
    const heightChanged = nextH !== lastBoardH;
    const widthChanged = nextW !== lastBoardW;
    lastBoardW = nextW;
    lastBoardH = nextH;
    // [ID 4.1.1] 고정 열 너비 모드에서는 가로 크기만 바뀔 때 보드 전체 리렌더를 생략 -> 창 리사이즈 무깜빡임 60fps
    if (!heightChanged && (!state.flowSplitMode || !widthChanged)) {
      return;
    }
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      if (state.tabs.length > 0) renderAll();
    }, 120);
  });
  ro.observe(boardPanesEl);

  // [ID 5.4] 앱 시작 0.8초 후 내 작업공간 전체(사용자 주요 폴더 + 즐겨찾기 + 추가 검색 폴더) 백그라운드 1회 예열
  window.setTimeout(() => {
    void warmupWorkspaceSearch(collectWorkspaceSearchRoots());
  }, 800);

  // [ID 3.3 / 4.2] 앱 시작 1.2초 후 즐겨찾기 1~9번 스냅샷 백그라운드 1회 예열 -> 첫 1~9 진입부터 0ms 전환
  window.setTimeout(() => {
    void warmupFavoriteSnapshots();
  }, 1200);

  window.setTimeout(() => {
    void runOrphanGcIfDue(state);
  }, 3000);
}

void bootstrap();
