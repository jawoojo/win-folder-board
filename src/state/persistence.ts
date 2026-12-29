import {
  findMissingPaths,
  loadPersistedStateRaw,
  savePersistedStateRaw,
} from "../services/ipc";
import type {
  CardSizeConfig,
  FileSortMode,
  FolderViewMode,
  HighlightColor,
  PathRemap,
  PersistedState,
} from "../types";
import type { AppState, UndoSnapshot } from "./store";
import {
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_DETAIL_COLUMNS,
  DEFAULT_FLOW_COLS,
  DEFAULT_SEARCH_COLUMNS,
  MAX_COLUMN_WIDTH,
  MEMO_CARD_ORDER_KEY,
  MEMO_CARD_STATE_PREFIX,
  MIN_COLUMN_WIDTH,
  MIN_FLOW_COLS,
  ROOT_FILES_ORDER_KEY,
  ROOT_FILES_STATE_PREFIX,
  normalizeColumnLayout,
  stripCardStateKeyPrefix,
} from "./store";

const SAVE_DEBOUNCE_MS = 250;
const MAX_UNDO_DEPTH = 50;
const GC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 일 1회
const GC_GRACE_PERIOD_MS = 14 * 24 * 60 * 60 * 1000; // 14일 유예

let saveTimer: number | null = null;

function mapToRecord<V>(map: Map<string, V>): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [k, v] of map.entries()) {
    out[k] = v;
  }
  return out;
}

function cloneRecord<T>(rec: Record<string, T>): Record<string, T> {
  return JSON.parse(JSON.stringify(rec)) as Record<string, T>;
}

// [ID 7.1] 현재 앱 상태를 직렬화 가능한 PersistedState JSON으로 변환
export function serializeState(state: AppState): PersistedState {
  const activeIdx = Math.max(
    0,
    state.tabs.findIndex((t) => t.id === state.activeTabId),
  );

  return {
    version: 1,
    theme: state.theme,
    showSubfolderGuides: state.showSubfolderGuides,
    showCardBorders: state.showCardBorders,
    columnWidth: state.columnWidth,
    flowSplitMode: state.flowSplitMode,
    flowCols: state.flowCols,
    globalHotkey: state.globalHotkey,
    traySuspendEnabled: state.traySuspendEnabled,
    autoFocusSearchOnSummon: state.autoFocusSearchOnSummon,
    escToHideWindow: state.escToHideWindow,
    language: state.language,
    autoKoreanImeOnSearch: state.autoKoreanImeOnSearch,
    extraSearchRoots: state.extraSearchRoots,
    pinnedTabOpensNewTab: state.pinnedTabOpensNewTab,
    autoExpandOneLevelSubfolders: state.autoExpandOneLevelSubfolders,
    contextMenuMode: state.contextMenuMode,
    sidebarOpen: state.sidebarOpen,
    showCompactDate: state.showCompactDate,
    fileSortMode: state.fileSortMode,
    lastHighlightColor: state.lastHighlightColor,
    favorites: state.favorites,
    tabs: state.tabs.map((t) => ({
      rootPath: t.rootPath,
      title: t.title,
      pinned: t.pinned,
    })),
    activeTabIndex: activeIdx,
    folderOrder: mapToRecord(state.folderOrder),
    folderSortModes: mapToRecord(state.folderSortModes),
    folderViewModes: mapToRecord(state.folderViewModes),
    detailSort: state.detailSort,
    detailColumns: state.detailColumns,
    searchColumns: state.searchColumns,
    cardSizes: mapToRecord(state.cardSizes),
    collapsedCards: Array.from(state.collapsedCards),
    expandedSubfolders: Array.from(state.persistedExpandedSubfolders),
    manuallyCollapsedSubfolders: Array.from(state.manuallyCollapsedSubfolders),
    pinnedItems: mapToRecord(state.pinnedItems),
    highlights: mapToRecord(state.highlights),
    boldItems: Array.from(state.boldItems),
    missingSince: mapToRecord(state.missingSince),
    lastGcAt: state.lastGcAt,
  };
}

// [ID 7.1] 디바운스 자동 저장 -> 연속 드래그·연타 조작 시 디스크 쓰기 부하 최소화
export function scheduleSave(state: AppState): void {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
  }
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    const payload = JSON.stringify(serializeState(state), null, 2);
    void savePersistedStateRaw(payload).catch((err) => {
      console.error("[WinFolderBoard] 상태 저장 실패:", err);
    });
  }, SAVE_DEBOUNCE_MS);
}

// [ID 7.1] 앱 기동 시 state.json 복원 (손상되거나 최초 실행이면 안전하게 null 반환)
export async function hydratePersistedState(state: AppState): Promise<PersistedState | null> {
  try {
    const raw = await loadPersistedStateRaw();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== 1) return null;

    if (typeof parsed.columnWidth === "number") {
      state.columnWidth = Math.max(
        MIN_COLUMN_WIDTH,
        Math.min(MAX_COLUMN_WIDTH, Math.round(parsed.columnWidth)),
      );
    } else {
      state.columnWidth = DEFAULT_COLUMN_WIDTH;
    }

    if (typeof parsed.flowSplitMode === "boolean") {
      state.flowSplitMode = parsed.flowSplitMode;
    }
    if (typeof parsed.flowCols === "number" && Number.isFinite(parsed.flowCols)) {
      state.flowCols = Math.max(MIN_FLOW_COLS, Math.round(parsed.flowCols));
    } else {
      state.flowCols = DEFAULT_FLOW_COLS;
    }

    if (typeof parsed.globalHotkey === "string") {
      state.globalHotkey = parsed.globalHotkey;
    }
    if (typeof parsed.traySuspendEnabled === "boolean") {
      state.traySuspendEnabled = parsed.traySuspendEnabled;
    }
    if (typeof parsed.autoFocusSearchOnSummon === "boolean") {
      state.autoFocusSearchOnSummon = parsed.autoFocusSearchOnSummon;
    }
    if (typeof parsed.escToHideWindow === "boolean") {
      state.escToHideWindow = parsed.escToHideWindow;
    }
    if (parsed.language === "auto" || parsed.language === "ko" || parsed.language === "en") {
      state.language = parsed.language;
    }
    if (typeof parsed.autoKoreanImeOnSearch === "boolean") {
      state.autoKoreanImeOnSearch = parsed.autoKoreanImeOnSearch;
    }
    if (Array.isArray(parsed.extraSearchRoots)) {
      state.extraSearchRoots = parsed.extraSearchRoots.filter(
        (p): p is string => typeof p === "string" && p.trim().length > 0,
      );
    }
    if (typeof parsed.pinnedTabOpensNewTab === "boolean") {
      state.pinnedTabOpensNewTab = parsed.pinnedTabOpensNewTab;
    }
    if (typeof parsed.autoExpandOneLevelSubfolders === "boolean") {
      state.autoExpandOneLevelSubfolders = parsed.autoExpandOneLevelSubfolders;
    }
    if (parsed.contextMenuMode === "hybrid" || parsed.contextMenuMode === "native") {
      state.contextMenuMode = parsed.contextMenuMode;
    }

    if (typeof parsed.sidebarOpen === "boolean") state.sidebarOpen = parsed.sidebarOpen;
    if (typeof parsed.showCompactDate === "boolean") state.showCompactDate = parsed.showCompactDate;
    if (parsed.theme === "system" || parsed.theme === "light" || parsed.theme === "dark") {
      state.theme = parsed.theme;
    }
    if (typeof parsed.showSubfolderGuides === "boolean") {
      state.showSubfolderGuides = parsed.showSubfolderGuides;
    }
    if (typeof parsed.showCardBorders === "boolean") {
      state.showCardBorders = parsed.showCardBorders;
    }
    if (parsed.fileSortMode === "modified" || parsed.fileSortMode === "name") {
      state.fileSortMode = parsed.fileSortMode;
    }
    if (parsed.lastHighlightColor) {
      state.lastHighlightColor = parsed.lastHighlightColor;
    }
    if (Array.isArray(parsed.favorites)) {
      state.favorites = parsed.favorites;
    }

    if (parsed.folderOrder && typeof parsed.folderOrder === "object") {
      state.folderOrder = new Map(Object.entries(parsed.folderOrder));
    }
    if (parsed.folderSortModes && typeof parsed.folderSortModes === "object") {
      const next = new Map<string, FileSortMode>();
      for (const [k, v] of Object.entries(parsed.folderSortModes)) {
        if (v === "modified" || v === "name") next.set(k, v);
      }
      state.folderSortModes = next;
    }
    if (parsed.folderViewModes && typeof parsed.folderViewModes === "object") {
      const next = new Map<string, FolderViewMode>();
      for (const [k, v] of Object.entries(parsed.folderViewModes)) {
        if (v === "detail") next.set(k, v);
      }
      state.folderViewModes = next;
    }
    if (
      parsed.detailSort &&
      (parsed.detailSort.key === "name" ||
        parsed.detailSort.key === "modified" ||
        parsed.detailSort.key === "type" ||
        parsed.detailSort.key === "size") &&
      (parsed.detailSort.dir === "asc" || parsed.detailSort.dir === "desc")
    ) {
      state.detailSort = { key: parsed.detailSort.key, dir: parsed.detailSort.dir };
    }
    if (parsed.detailColumns) {
      state.detailColumns = normalizeColumnLayout(parsed.detailColumns, DEFAULT_DETAIL_COLUMNS);
    }
    if (parsed.searchColumns) {
      state.searchColumns = normalizeColumnLayout(parsed.searchColumns, DEFAULT_SEARCH_COLUMNS);
    }
    if (parsed.cardSizes && typeof parsed.cardSizes === "object") {
      state.cardSizes = new Map(Object.entries(parsed.cardSizes));
    }
    if (Array.isArray(parsed.collapsedCards)) {
      state.collapsedCards = new Set(parsed.collapsedCards);
    }
    if (Array.isArray(parsed.expandedSubfolders)) {
      state.persistedExpandedSubfolders = new Set(parsed.expandedSubfolders);
    }
    if (Array.isArray(parsed.manuallyCollapsedSubfolders)) {
      state.manuallyCollapsedSubfolders = new Set(parsed.manuallyCollapsedSubfolders);
    }
    if (parsed.pinnedItems && typeof parsed.pinnedItems === "object") {
      state.pinnedItems = new Map(Object.entries(parsed.pinnedItems));
    }
    if (parsed.highlights && typeof parsed.highlights === "object") {
      state.highlights = new Map(Object.entries(parsed.highlights));
    }
    if (Array.isArray(parsed.boldItems)) {
      state.boldItems = new Set(parsed.boldItems);
    }
    if (parsed.missingSince && typeof parsed.missingSince === "object") {
      state.missingSince = new Map(Object.entries(parsed.missingSince));
    }
    if (typeof parsed.lastGcAt === "number") {
      state.lastGcAt = parsed.lastGcAt;
    }

    return parsed as PersistedState;
  } catch (err) {
    console.warn("[WinFolderBoard] 영속 상태 복원 건너뜀:", err);
    return null;
  }
}

// [ID 6.4] 변경 직전 메타데이터 스냅샷을 통합 Undo 스택에 기록 (파일 이동 역매핑 선택 포함)
export function pushUndoSnapshot(
  state: AppState,
  label: string,
  revertMoves?: Array<{ currentPath: string; originalParent: string }>,
): void {
  const snap: UndoSnapshot = {
    label,
    folderOrder: cloneRecord(mapToRecord(state.folderOrder)),
    cardSizes: cloneRecord(mapToRecord(state.cardSizes)),
    pinnedItems: cloneRecord(mapToRecord(state.pinnedItems)),
    highlights: cloneRecord(mapToRecord(state.highlights)),
    boldItems: Array.from(state.boldItems),
    revertMoves,
  };
  state.undoStack.push(snap);
  if (state.undoStack.length > MAX_UNDO_DEPTH) {
    state.undoStack.shift();
  }
}

// [ID 6.4] 통합 Ctrl+Z 실행 취소 복원 -> 복원된 스냅샷(파일 역이동 정보 포함) 반환
export function popUndoSnapshot(state: AppState): UndoSnapshot | null {
  const snap = state.undoStack.pop();
  if (!snap) return null;

  state.folderOrder = new Map<string, string[]>(Object.entries(snap.folderOrder));
  state.cardSizes = new Map<string, CardSizeConfig>(Object.entries(snap.cardSizes));
  state.pinnedItems = new Map<string, string[]>(Object.entries(snap.pinnedItems));
  state.highlights = new Map<string, HighlightColor>(Object.entries(snap.highlights));
  state.boldItems = new Set<string>(snap.boldItems);

  scheduleSave(state);
  return snap;
}

// [ID 6.5] 파일·폴더 이름 변경·이동 시 하위 경로까지 핀/형광펜/굵게/카드 메타데이터 전역 자동 추적
export function remapMetadataPaths(state: AppState, remaps: PathRemap[]): void {
  if (remaps.length === 0) return;

  const rewritePath = (p: string): string => {
    for (const { oldPath, newPath } of remaps) {
      if (p === oldPath) return newPath;
      if (p.startsWith(`${oldPath}/`) || p.startsWith(`${oldPath}\\`)) {
        return `${newPath}${p.slice(oldPath.length)}`;
      }
    }
    return p;
  };

  const rewriteStateKey = (k: string): string => {
    const { prefix, rawPath } = stripCardStateKeyPrefix(k);
    const nextPath = rewritePath(rawPath);
    return prefix ? `${prefix}${nextPath}` : nextPath;
  };

  const nextHighlights = new Map<string, HighlightColor>();
  for (const [k, v] of state.highlights.entries()) {
    nextHighlights.set(rewriteStateKey(k), v);
  }
  state.highlights = nextHighlights;

  const nextBold = new Set<string>();
  for (const k of state.boldItems) {
    nextBold.add(rewriteStateKey(k));
  }
  state.boldItems = nextBold;

  const nextCardSizes = new Map<string, CardSizeConfig>();
  for (const [k, v] of state.cardSizes.entries()) {
    nextCardSizes.set(rewriteStateKey(k), v);
  }
  state.cardSizes = nextCardSizes;

  const nextSortModes = new Map<string, FileSortMode>();
  for (const [k, v] of state.folderSortModes.entries()) {
    nextSortModes.set(rewritePath(k), v);
  }
  state.folderSortModes = nextSortModes;

  const nextViewModes = new Map<string, FolderViewMode>();
  for (const [k, v] of state.folderViewModes.entries()) {
    nextViewModes.set(rewritePath(k), v);
  }
  state.folderViewModes = nextViewModes;

  const nextCollapsed = new Set<string>();
  for (const k of state.collapsedCards) {
    nextCollapsed.add(rewriteStateKey(k));
  }
  state.collapsedCards = nextCollapsed;

  const nextPersistedExpanded = new Set<string>();
  for (const k of state.persistedExpandedSubfolders) {
    nextPersistedExpanded.add(rewritePath(k));
  }
  state.persistedExpandedSubfolders = nextPersistedExpanded;

  const nextExpandedMap = new Map(state.expandedSubfolders);
  state.expandedSubfolders.clear();
  for (const [k, v] of nextExpandedMap.entries()) {
    state.expandedSubfolders.set(rewritePath(k), v);
  }

  const nextPinned = new Map<string, string[]>();
  for (const [parent, items] of state.pinnedItems.entries()) {
    const newParent = rewritePath(parent);
    const updatedItems = items.map(rewritePath);
    // 파일이 다른 폴더로 이동한 경우 원래 부모의 핀 목록에서는 제거하고 새 부모와 일치하는 항목만 유지
    const kept = updatedItems.filter((itemPath) => {
      const idx = Math.max(itemPath.lastIndexOf("/"), itemPath.lastIndexOf("\\"));
      const actualParent = idx > 0 ? itemPath.slice(0, idx) : "";
      return actualParent === newParent;
    });
    if (kept.length > 0) {
      nextPinned.set(newParent, kept);
    }
  }
  state.pinnedItems = nextPinned;

  const nextOrder = new Map<string, string[]>();
  for (const [root, list] of state.folderOrder.entries()) {
    nextOrder.set(rewritePath(root), list.map(rewritePath));
  }
  state.folderOrder = nextOrder;

  scheduleSave(state);
}

// [ID 7.2] 14일 유예 기간 기반 Mark-and-Sweep 고아 경로 자동 정리 (일 1회 유휴 시점 실행)
// -> 클라우드 동기화·Git 브랜치 전환 중 일시적으로 사라진 경로의 오삭제 방지
export async function runOrphanGcIfDue(state: AppState): Promise<number> {
  const now = Date.now();
  if (now - state.lastGcAt < GC_INTERVAL_MS) {
    return 0;
  }

  const tracked = new Set<string>();
  for (const k of state.cardSizes.keys()) tracked.add(stripCardStateKeyPrefix(k).rawPath);
  for (const p of state.folderSortModes.keys()) tracked.add(p);
  for (const p of state.folderViewModes.keys()) tracked.add(p);
  for (const k of state.collapsedCards) tracked.add(stripCardStateKeyPrefix(k).rawPath);
  for (const p of state.persistedExpandedSubfolders) tracked.add(p);
  for (const k of state.highlights.keys()) tracked.add(stripCardStateKeyPrefix(k).rawPath);
  for (const k of state.boldItems) tracked.add(stripCardStateKeyPrefix(k).rawPath);
  for (const [parent, items] of state.pinnedItems.entries()) {
    tracked.add(parent);
    for (const item of items) tracked.add(item);
  }
  for (const [root, list] of state.folderOrder.entries()) {
    tracked.add(root);
    for (const folder of list) {
      // [ID 6.1.1 / 4.9 / 7.2] 직속 파일·폴더 메모 가상 키는 디스크 경로가 아니므로 GC 검사 대상에서 보호 제외
      if (folder !== ROOT_FILES_ORDER_KEY && folder !== MEMO_CARD_ORDER_KEY) tracked.add(folder);
    }
  }

  if (tracked.size === 0) {
    state.lastGcAt = now;
    scheduleSave(state);
    return 0;
  }

  const missingSet = new Set(await findMissingPaths(Array.from(tracked)));
  const expired = new Set<string>();

  for (const p of tracked) {
    if (!missingSet.has(p)) {
      // 복귀한 경로는 누락 기록 즉시 해제
      state.missingSince.delete(p);
      continue;
    }
    const firstMissing = state.missingSince.get(p);
    if (firstMissing === undefined) {
      state.missingSince.set(p, now);
    } else if (now - firstMissing >= GC_GRACE_PERIOD_MS) {
      expired.add(p);
    }
  }

  // Sweep: 14일 이상 연속 부재한 고아 경로만 정리
  for (const p of expired) {
    state.cardSizes.delete(p);
    state.cardSizes.delete(`${ROOT_FILES_STATE_PREFIX}${p}`);
    state.cardSizes.delete(`${MEMO_CARD_STATE_PREFIX}${p}`);
    state.folderSortModes.delete(p);
    state.folderViewModes.delete(p);
    state.collapsedCards.delete(p);
    state.collapsedCards.delete(`${ROOT_FILES_STATE_PREFIX}${p}`);
    state.collapsedCards.delete(`${MEMO_CARD_STATE_PREFIX}${p}`);
    state.persistedExpandedSubfolders.delete(p);
    state.expandedSubfolders.delete(p);
    state.highlights.delete(p);
    state.highlights.delete(`${MEMO_CARD_STATE_PREFIX}${p}`);
    state.boldItems.delete(p);
    state.boldItems.delete(`${MEMO_CARD_STATE_PREFIX}${p}`);
    state.pinnedItems.delete(p);
    state.folderOrder.delete(p);
    state.missingSince.delete(p);
  }

  if (expired.size > 0) {
    for (const [parent, list] of state.pinnedItems.entries()) {
      const next = list.filter((item) => !expired.has(item));
      if (next.length === 0) state.pinnedItems.delete(parent);
      else state.pinnedItems.set(parent, next);
    }
    for (const [root, list] of state.folderOrder.entries()) {
      const next = list.filter((folder) => !expired.has(folder));
      if (next.length === 0) state.folderOrder.delete(root);
      else state.folderOrder.set(root, next);
    }
  }

  state.lastGcAt = now;
  scheduleSave(state);
  return expired.size;
}
