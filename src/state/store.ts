import type {
  AppLanguage,
  BasecampInfo,
  BoardSnapshot,
  CardSizeConfig,
  ColumnLayoutItem,
  ContextMenuMode,
  DetailSortConfig,
  DetailSortKey,
  FileSortMode,
  FolderCard,
  FolderViewMode,
  FsEntry,
  HighlightColor,
  QuickPlace,
  SearchColumnKey,
  TabState,
  ThemeMode,
} from "../types";

// [ID 4.1.1] Flow 열 너비 기본값 및 허용 범위 (자유 너비 & N분할 스냅 공용)
export const DEFAULT_COLUMN_WIDTH = 260;
export const MIN_COLUMN_WIDTH = 180;
export const MAX_COLUMN_WIDTH = 520;
export const DEFAULT_FLOW_COLS = 4;
export const MIN_FLOW_COLS = 1;
export const FLOW_SPLIT_MIN_COL_WIDTH = 160;
export const DEFAULT_GLOBAL_HOTKEY = "Alt+Space";
export const ROW_HEIGHT_PX = 25;
// [ID 4.10 / 5.6] 1열 자세히 보기 & Everything식 검색 드롭다운 기본 컬럼 순서
export const DEFAULT_DETAIL_COLUMNS: DetailSortKey[] = ["name", "modified", "type", "size"];
export const DEFAULT_SEARCH_COLUMNS: SearchColumnKey[] = ["name", "path", "modified", "size"];

export function createDefaultColumns<K extends string>(keys: readonly K[]): Array<ColumnLayoutItem<K>> {
  return keys.map((key) => ({ key }));
}

export function normalizeColumnLayout<K extends string>(
  raw: unknown,
  allowedKeys: readonly K[],
): Array<ColumnLayoutItem<K>> {
  const allowed = new Set<string>(allowedKeys);
  const seen = new Set<string>();
  const out: Array<ColumnLayoutItem<K>> = [];

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const key = (item as { key?: unknown }).key;
      const width = (item as { width?: unknown }).width;
      if (typeof key !== "string" || !allowed.has(key) || seen.has(key)) continue;
      seen.add(key);
      const safeWidth =
        typeof width === "number" && Number.isFinite(width) && width >= 48 && width <= 800
          ? Math.round(width)
          : undefined;
      out.push(safeWidth !== undefined ? { key: key as K, width: safeWidth } : { key: key as K });
    }
  }

  for (const k of allowedKeys) {
    if (!seen.has(k)) out.push({ key: k });
  }
  return out;
}
// [ID 6.1.1 / 4.9] 직속 파일 카드 & 폴더 메모 카드 자유 순서 배치용 가상 키 & 상태 분리 접두사
// -> 부모 탭의 일반 폴더 카드·직속 파일 행(folder_memo.txt)과 접힘·크기·형광펜·굵게 키 충돌 방지
export const ROOT_FILES_ORDER_KEY = "__ROOT_FILES__";
export const ROOT_FILES_STATE_PREFIX = "__ROOT_FILES__::";
export const MEMO_CARD_ORDER_KEY = "__FOLDER_MEMO__";
export const MEMO_CARD_STATE_PREFIX = "__FOLDER_MEMO__::";

export function getCardOrderKey(card: Pick<FolderCard, "path" | "isRootFiles" | "isMemo">): string {
  if (card.isMemo) return MEMO_CARD_ORDER_KEY;
  return card.isRootFiles ? ROOT_FILES_ORDER_KEY : card.path;
}

export function getCardStateKey(card: Pick<FolderCard, "path" | "isRootFiles" | "isMemo">): string {
  if (card.isMemo) return `${MEMO_CARD_STATE_PREFIX}${card.path}`;
  return card.isRootFiles ? `${ROOT_FILES_STATE_PREFIX}${card.path}` : card.path;
}

// [ID 4.9] 카드 제목 스타일(형광펜·굵게) 키 -> 메모 카드는 직속 파일 목록의 folder_memo.txt 행과 독립 적용
export function getCardStyleKey(card: Pick<FolderCard, "path" | "isMemo">): string {
  return card.isMemo ? `${MEMO_CARD_STATE_PREFIX}${card.path}` : card.path;
}

export function stripCardStateKeyPrefix(key: string): {
  prefix: string;
  isRootKey: boolean;
  isMemoKey: boolean;
  rawPath: string;
} {
  if (key.startsWith(ROOT_FILES_STATE_PREFIX)) {
    return {
      prefix: ROOT_FILES_STATE_PREFIX,
      isRootKey: true,
      isMemoKey: false,
      rawPath: key.slice(ROOT_FILES_STATE_PREFIX.length),
    };
  }
  if (key.startsWith(MEMO_CARD_STATE_PREFIX)) {
    return {
      prefix: MEMO_CARD_STATE_PREFIX,
      isRootKey: false,
      isMemoKey: true,
      rawPath: key.slice(MEMO_CARD_STATE_PREFIX.length),
    };
  }
  return { prefix: "", isRootKey: false, isMemoKey: false, rawPath: key };
}

// [ID 6.2] 7색 파스텔 형광펜 팔레트 정의 (단축키 1~7 매핑)
export const HIGHLIGHT_PALETTE: Array<{
  id: HighlightColor;
  key: string;
  label: string;
  swatch: string;
}> = [
  { id: "gray", key: "1", label: "회색", swatch: "#d4d4d8" },
  { id: "yellow", key: "2", label: "노랑", swatch: "#fef08a" },
  { id: "green", key: "3", label: "초록", swatch: "#bbf7d0" },
  { id: "blue", key: "4", label: "파랑", swatch: "#bfdbfe" },
  { id: "purple", key: "5", label: "보라", swatch: "#e9d5ff" },
  { id: "pink", key: "6", label: "분홍", swatch: "#fbcfe8" },
  { id: "orange", key: "7", label: "주황", swatch: "#fed7aa" },
];

// [ID 6.4] 통합 Ctrl+Z 실행 취소 스냅샷 (메타데이터 조작 + 파일 이동 되돌리기 통합 지원)
export interface UndoSnapshot {
  label: string;
  folderOrder: Record<string, string[]>;
  cardSizes: Record<string, CardSizeConfig>;
  pinnedItems: Record<string, string[]>;
  highlights: Record<string, HighlightColor>;
  boldItems: string[];
  // [ID 6.5] 파일 이동 실행 취소용 역이동 매핑 (newPath -> 원래 부모 폴더)
  revertMoves?: Array<{ currentPath: string; originalParent: string }>;
}

// [ID 6.6] 보드 내 복사/잘라내기 클립보드 상태
export interface ClipboardState {
  mode: "copy" | "cut";
  paths: string[];
}

// [ID 6.7] Alt+방향키 들고 이동(Carry Mode) 상태 (↑/↓ 폴더 순회 · ←/→ 카드 순서 이동)
export type CarryDirection = "left" | "right" | "up" | "down";

export interface CarryState {
  paths: string[];
  targetCardPath: string;
  targetFolderPath: string;
  targetName: string;
}

// [ID 4.9] 폴더 메모 카드 인라인 편집 상태 -> watcher 리렌더 시 작성 중인 내용·커서 유실 방지
export interface MemoEditorState {
  tabId: string;
  rootPath: string;
  filePath: string;
  draft: string;
  savedContent: string;
  dirty: boolean;
  status: "editing" | "saving" | "saved" | "error";
}

// [ID 5.1] 앱 전역 UI 상태 저장소 (Vanilla TS 경량 단일 스토어)
export interface AppState {
  basecamp: BasecampInfo | null;
  favorites: QuickPlace[];
  tabs: TabState[];
  activeTabId: string | null;
  // [ID 4.2] 좌측 베이스캠프 사이드바 접기/펼치기 상태
  sidebarOpen: boolean;
  // [ID 4.5] 고정 탭에서 1단계 폴더 진입 시 자동으로 새 탭 생성 옵션
  pinnedTabOpensNewTab: boolean;
  // [ID 4.1] 폴더 진입 · 카드 펼침 · 하위 폴더 펼침 시 바로 아래 1단계 직계 하위 폴더 자동 펼침 (기본 ON)
  autoExpandOneLevelSubfolders: boolean;
  // [ID 1.2 / 1.3] 글로벌 호출 단축키 (빈 문자열=사용 안 함) 및 트레이 숨김 시 WebView2 초절전 옵션(기본 OFF)
  globalHotkey: string;
  traySuspendEnabled: boolean;
  // [ID 5.4] 글로벌 단축키·트레이 호출 시 상단 검색창 자동 포커스 (Everything 스타일, 기본 ON)
  autoFocusSearchOnSummon: boolean;
  // [ID 1.7] 취소할 상태가 없거나 빈 검색창일 때 Esc 키로 창을 트레이로 숨기기 (Everything 스타일, 기본 ON)
  escToHideWindow: boolean;
  // [ID 5.5] 언어·입력 모드 (auto=OS 추종, ko=한국어, en=English) 및 한국어 모드 검색창 한글 IME 자동 전환
  language: AppLanguage;
  autoKoreanImeOnSearch: boolean;
  // [ID 5.4] 작업공간 전체 검색에 추가 포함할 사용자 지정 폴더·드라이브 경로 목록 (예: D:\업무)
  extraSearchRoots: string[];
  // [ID 6.3] 우클릭 기본 메뉴 모드 ("hybrid"=0ms 전용 메뉴 / "native"=Windows 원본 셸 메뉴)
  contextMenuMode: ContextMenuMode;
  // [ID 4.6] Flow 카드 내 5글자 압축 날짜 표시 토글
  showCompactDate: boolean;
  // [ID 4.8] 테마 모드 (시스템 / 라이트 / 다크)
  theme: ThemeMode;
  // [ID 4.1.4] 2단계 이상 하위 폴더 세로 계층선 표시 토글 (호버·포커스 카드에서 부드럽게 노출)
  showSubfolderGuides: boolean;
  // [ID 4.1.6] Flow 카드 상시 테두리·배경 표시 토글 (기본 켜짐 -> 비포커스 카드도 은은한 배경·테두리 유지)
  showCardBorders: boolean;
  // [ID 6.1] 파일 기본 정렬 모드 (기본값: 최근 수정순) & 폴더별 개별 정렬 오버라이드
  fileSortMode: FileSortMode;
  folderSortModes: Map<string, FileSortMode>;
  // [ID 4.10 / 5.6] 폴더별 뷰 모드 기억 · 자세히 보기/검색 컬럼 순서 & 폭 영속 상태
  folderViewModes: Map<string, FolderViewMode>;
  detailSort: DetailSortConfig;
  detailColumns: Array<ColumnLayoutItem<DetailSortKey>>;
  searchColumns: Array<ColumnLayoutItem<SearchColumnKey>>;
  // [ID 4.1.1] Flow 열 너비(px) 및 N분할 스냅 모드(원본 플러그인 [ID 6.5.108] 계승)
  columnWidth: number;
  flowSplitMode: boolean;
  flowCols: number;
  // [ID 6.1] 루트별 폴더 카드 자유 순서 (rootPath -> cardPath[])
  folderOrder: Map<string, string[]>;
  // [ID 4.1.2] 카드별 크기 프리셋 + 높이 강제 고정 설정 (cardPath -> config)
  cardSizes: Map<string, CardSizeConfig>;
  // [ID 6.2] 폴더 내 상단 핀 고정 목록 (parentPath -> itemPath[] 순서 유지)
  pinnedItems: Map<string, string[]>;
  // [ID 6.2] 7색 파스텔 형광펜 적용 맵 (path -> color)
  highlights: Map<string, HighlightColor>;
  lastHighlightColor: HighlightColor;
  // [ID 6.2] 굵게 적용 경로 집합
  boldItems: Set<string>;
  // [ID 7.2] 14일 유예 GC용 누락 최초 감지 시각 맵 (path -> timestamp ms)
  missingSince: Map<string, number>;
  lastGcAt: number;
  // [ID 6.4] 통합 실행 취소 스택 (최대 50개)
  undoStack: UndoSnapshot[];
  // [ID 6.4] 상태바 일시 피드백 메시지 (예: "실행 취소: 형광펜 적용")
  toastMessage: string | null;
  // [ID 4.7] 하단 상태바 표시용 현재 호버/포커스 항목
  inspectedEntry: FsEntry | null;
  // [ID 4.1] 카드 내 펼쳐진 하위 폴더 캐시 (현재 로드된 항목: path -> children)
  expandedSubfolders: Map<string, FsEntry[]>;
  // [ID 7.1] 영속 저장용 펼쳐진 하위 폴더 경로 집합 -> 미진입 탭 경로를 보존하면서 진입 시 지연 복원
  persistedExpandedSubfolders: Set<string>;
  // [ID 4.1] 자동 1단계 펼침 ON 시 사용자가 직접 접어둔 예외 하위 폴더 경로 집합 (정규화 키)
  manuallyCollapsedSubfolders: Set<string>;
  // [ID 4.1] 접힌 카드 경로 집합
  collapsedCards: Set<string>;
  // [ID 4.1.3] Flow 가상 윈도우 스크롤 오프셋 (`tabId::cardPath` -> 시작 행 인덱스)
  cardWindowOffsets: Map<string, number>;
  // [ID 6.6] 다중 선택 집합 (예비 포커스와 분리하여 단일 이동 시 화면 깔끔 유지)
  selectedPaths: Set<string>;
  selectionAnchorPath: string | null;
  // [ID 6.6] 보드 내 복사·잘라내기 클립보드
  clipboard: ClipboardState | null;
  // [ID 6.7] Alt+방향키 들고 이동 상태
  carry: CarryState | null;
  // [ID 6.5] 현재 인라인 이름 바꾸기 중인 경로
  renamingPath: string | null;
  // [ID 4.9] 현재 인라인 편집 중인 폴더 메모 카드 상태
  memoEditor: MemoEditorState | null;
}

let tabCounter = 1;

export function createTab(rootPath: string, title: string, pinned = false): TabState {
  return {
    id: `tab-${tabCounter++}`,
    rootPath,
    title,
    pinned,
    snapshot: null,
    loading: true,
    error: null,
    focusedCardPath: null,
    focusedItemPath: null,
    history: [],
    historyIndex: -1,
  };
}

export function createInitialState(): AppState {
  return {
    basecamp: null,
    favorites: [],
    tabs: [],
    activeTabId: null,
    sidebarOpen: true,
    pinnedTabOpensNewTab: true,
    autoExpandOneLevelSubfolders: true,
    globalHotkey: DEFAULT_GLOBAL_HOTKEY,
    traySuspendEnabled: false,
    autoFocusSearchOnSummon: true,
    escToHideWindow: true,
    language: "auto",
    autoKoreanImeOnSearch: true,
    extraSearchRoots: [],
    contextMenuMode: "hybrid",
    showCompactDate: false,
    theme: "system",
    showSubfolderGuides: true,
    showCardBorders: true,
    fileSortMode: "modified",
    folderSortModes: new Map(),
    folderViewModes: new Map(),
    detailSort: { key: "modified", dir: "desc" },
    detailColumns: createDefaultColumns(DEFAULT_DETAIL_COLUMNS),
    searchColumns: createDefaultColumns(DEFAULT_SEARCH_COLUMNS),
    columnWidth: DEFAULT_COLUMN_WIDTH,
    // [ID 4.1.1] 고정 열 너비 기본값 -> 창 가로 리사이즈 시 카드 너비가 일정하게 유지되고 보이는 열 개수만 자연 증감
    flowSplitMode: false,
    flowCols: DEFAULT_FLOW_COLS,
    folderOrder: new Map(),
    cardSizes: new Map(),
    pinnedItems: new Map(),
    highlights: new Map(),
    lastHighlightColor: "yellow",
    boldItems: new Set(),
    missingSince: new Map(),
    lastGcAt: 0,
    undoStack: [],
    toastMessage: null,
    inspectedEntry: null,
    expandedSubfolders: new Map(),
    persistedExpandedSubfolders: new Set(),
    manuallyCollapsedSubfolders: new Set(),
    collapsedCards: new Set(),
    cardWindowOffsets: new Map(),
    selectedPaths: new Set(),
    selectionAnchorPath: null,
    clipboard: null,
    carry: null,
    renamingPath: null,
    memoEditor: null,
  };
}

export function getActiveTab(state: AppState): TabState | null {
  return state.tabs.find((t) => t.id === state.activeTabId) ?? null;
}

export function getCardSizeConfig(
  state: AppState,
  cardOrKey: string | Pick<FolderCard, "path" | "isRootFiles" | "isMemo">,
): CardSizeConfig {
  const key = typeof cardOrKey === "string" ? cardOrKey : getCardStateKey(cardOrKey);
  return state.cardSizes.get(key) ?? { preset: "m", locked: false };
}

// [ID 6.1 / 6.1.1 / 4.9] 루트별 저장된 자유 순서를 전체 카드(직속 카드·폴더 메모 카드 포함)에 적용
// -> 미지정 시 기본 순서는 [직속 파일(0번), 폴더 메모(1번), ...하위 폴더]로 유지해 0번 직속 카드 헤더 없음 규칙 보존
export function getOrderedCards(state: AppState, rootPath: string, cards: FolderCard[]): FolderCard[] {
  const savedOrder = state.folderOrder.get(rootPath);
  if (!savedOrder || savedOrder.length === 0) {
    const rootCard = cards.find((c) => c.isRootFiles);
    const memoCard = cards.find((c) => c.isMemo);
    const folders = cards.filter((c) => !c.isRootFiles && !c.isMemo);
    const out: FolderCard[] = [];
    if (rootCard) out.push(rootCard);
    if (memoCard) out.push(memoCard);
    out.push(...folders);
    return out;
  }

  const rank = new Map<string, number>();
  savedOrder.forEach((key, idx) => rank.set(key, idx));
  const hasRootInOrder = rank.has(ROOT_FILES_ORDER_KEY);
  const hasMemoInOrder = rank.has(MEMO_CARD_ORDER_KEY);

  const copy = [...cards];
  copy.sort((a, b) => {
    const ka = getCardOrderKey(a);
    const kb = getCardOrderKey(b);
    const ra = rank.get(ka);
    const rb = rank.get(kb);

    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (!hasRootInOrder) {
      if (a.isRootFiles) return -1;
      if (b.isRootFiles) return 1;
    }
    if (!hasMemoInOrder) {
      if (a.isMemo) return -1;
      if (b.isMemo) return 1;
    }
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return copy;
}

// [ID 6.1] 폴더별 실효 파일 정렬 기준 조회 (개별 지정 우선 -> 미지정 시 상위/전역 기본값 폴백)
export function resolveFolderSortMode(
  state: AppState,
  folderPath: string,
  fallbackMode?: FileSortMode,
): FileSortMode {
  return state.folderSortModes.get(folderPath) ?? fallbackMode ?? state.fileSortMode;
}

// [ID 6.1] 카드/폴더 내 항목 정렬 -> 핀 고정(지정 순서) > 비고정 하위 폴더(자연수 이름순) > 비고정 파일(폴더별/전역 선택 정렬)
export function getOrderedEntries(
  state: AppState,
  parentPath: string,
  entries: FsEntry[],
  sortModeOverride?: FileSortMode,
): FsEntry[] {
  const pinnedList = state.pinnedItems.get(parentPath) ?? [];
  const pinRank = new Map<string, number>();
  pinnedList.forEach((p, idx) => pinRank.set(p, idx));

  const effectiveSort = sortModeOverride ?? resolveFolderSortMode(state, parentPath);
  const compareName = (a: FsEntry, b: FsEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

  const copy = [...entries];
  copy.sort((a, b) => {
    const pa = pinRank.get(a.path);
    const pb = pinRank.get(b.path);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;

    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }

    if (a.isDir) {
      return compareName(a, b);
    }

    if (effectiveSort === "name") {
      return compareName(a, b);
    }
    return b.modifiedMs - a.modifiedMs || compareName(a, b);
  });
  return copy;
}

export function isItemPinned(state: AppState, parentPath: string, itemPath: string): boolean {
  const list = state.pinnedItems.get(parentPath);
  return Boolean(list && list.includes(itemPath));
}

// [ID 4.1.3] Flow 가상 윈도우용 카드 평탄화 행 목록 (펼쳐진 하위 폴더 포함, 핀/정렬 반영)
export interface FlatCardRow {
  entry: FsEntry;
  depth: number;
  parentPath: string;
}

export function flattenCardRows(state: AppState, card: FolderCard): FlatCardRow[] {
  const result: FlatCardRow[] = [];
  const cardSortMode = resolveFolderSortMode(state, card.path);

  const visit = (parentPath: string, entries: FsEntry[], depth: number) => {
    const effectiveSort = resolveFolderSortMode(state, parentPath, cardSortMode);
    const ordered = getOrderedEntries(state, parentPath, entries, effectiveSort);
    for (const entry of ordered) {
      result.push({ entry, depth, parentPath });
      if (entry.isDir && state.expandedSubfolders.has(entry.path)) {
        const children = state.expandedSubfolders.get(entry.path) ?? [];
        visit(entry.path, children, depth + 1);
      }
    }
  };

  visit(card.path, card.items, 0);
  return result;
}

export function cardWindowKey(tabId: string, cardPath: string): string {
  return `${tabId}::${cardPath}`;
}

// [ID 5.5] 현재 실효 언어 판별 -> 'auto'는 OS/WebView2 로케일이 한국어(ko)일 때만 한국어 모드, 그 외 외국어(en) 모드
export function resolveEffectiveLanguage(state: AppState): "ko" | "en" {
  if (state.language === "ko") return "ko";
  if (state.language === "en") return "en";
  const lang = (typeof navigator !== "undefined" ? navigator.language : "ko").toLowerCase();
  return lang.startsWith("ko") ? "ko" : "en";
}

// [ID 4.10] 폴더별 실효 뷰 모드 조회 (미지정 폴더는 기본 Flow 보드)
export function resolveFolderViewMode(
  state: AppState,
  rootPath: string | null | undefined,
): FolderViewMode {
  if (!rootPath) return "board";
  return state.folderViewModes.get(rootPath) ?? "board";
}

// [ID 4.10] 1열 자세히 보기용 직속 항목(폴더+파일) 추출 및 핀·컬럼 기준 정렬
// -> 핀 고정 항목 최상단 > 폴더 우선 > 파일 순서를 유지하며 선택 컬럼(이름·수정일·유형·크기)으로 정렬
export function getDetailOrderedEntries(state: AppState, snapshot: BoardSnapshot): FsEntry[] {
  const raw: FsEntry[] = [];
  for (const card of snapshot.cards) {
    if (card.isMemo) continue;
    if (card.isRootFiles) {
      raw.push(...card.items);
    } else {
      raw.push({
        name: card.name,
        path: card.path,
        isDir: true,
        extension: null,
        size: 0,
        modifiedMs: card.modifiedMs ?? 0,
        createdMs: card.createdMs ?? 0,
        isCloudPlaceholder: false,
      });
    }
  }

  const pinnedList = state.pinnedItems.get(snapshot.rootPath) ?? [];
  const pinRank = new Map<string, number>();
  pinnedList.forEach((p, idx) => pinRank.set(p, idx));

  const { key, dir } = state.detailSort;
  const sign = dir === "asc" ? 1 : -1;
  const compareName = (a: FsEntry, b: FsEntry) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

  raw.sort((a, b) => {
    const pa = pinRank.get(a.path);
    const pb = pinRank.get(b.path);
    if (pa !== undefined && pb !== undefined) return pa - pb;
    if (pa !== undefined) return -1;
    if (pb !== undefined) return 1;

    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }

    let cmp = 0;
    if (key === "name") {
      cmp = compareName(a, b);
    } else if (key === "modified") {
      cmp = a.modifiedMs - b.modifiedMs;
    } else if (key === "type") {
      const ta = a.isDir ? "" : (a.extension ?? "").toLowerCase();
      const tb = b.isDir ? "" : (b.extension ?? "").toLowerCase();
      cmp = ta.localeCompare(tb, undefined, { sensitivity: "base" });
    } else if (key === "size") {
      cmp = a.size - b.size;
    }

    if (cmp !== 0) return cmp * sign;
    return compareName(a, b);
  });

  return raw;
}

// [ID 4.7] 경로로 현재 탭의 FsEntry 빠른 조회 (키보드 포커스 이동 시 상태바 갱신용, 자세히 보기 1단계 폴더 포함)
export function findEntryByPath(state: AppState, tab: TabState | null, itemPath: string | null): FsEntry | null {
  if (!tab?.snapshot || !itemPath) return null;
  for (const card of tab.snapshot.cards) {
    if (!card.isRootFiles && !card.isMemo && card.path === itemPath) {
      return {
        name: card.name,
        path: card.path,
        isDir: true,
        extension: null,
        size: 0,
        modifiedMs: card.modifiedMs ?? 0,
        createdMs: card.createdMs ?? 0,
        isCloudPlaceholder: false,
      };
    }
    for (const item of card.items) {
      if (item.path === itemPath) return item;
    }
  }
  for (const children of state.expandedSubfolders.values()) {
    for (const child of children) {
      if (child.path === itemPath) return child;
    }
  }
  return null;
}
