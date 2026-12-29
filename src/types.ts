// [ID 3.1] Rust 백엔드와 공유하는 프론트엔드 타입 계약
export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  extension: string | null;
  size: number;
  modifiedMs: number;
  createdMs: number;
  isCloudPlaceholder: boolean;
}

export interface FolderCard {
  name: string;
  path: string;
  isRootFiles: boolean;
  isMemo?: boolean;
  memoContent?: string;
  memoReadOnlyReason?: "too-large" | "cloud-placeholder" | null;
  modifiedMs?: number;
  createdMs?: number;
  items: FsEntry[];
  totalCount: number;
}

export interface BoardSnapshot {
  rootPath: string;
  rootName: string;
  parentPath: string | null;
  cards: FolderCard[];
  platform: string;
}

export interface QuickPlace {
  id: string;
  label: string;
  path: string;
  kind: "favorite" | "drive" | "trash";
  // [ID 4.2] true면 즐겨찾기 파일(클릭/1~9 즉시 실행, Shift+1~9/Ctrl+클릭 상위 폴더 이동)
  isFile?: boolean;
}

export interface BasecampInfo {
  favorites: QuickPlace[];
  drives: QuickPlace[];
  defaultRoot: string;
  platform: string;
}

// [ID 4.1.2] Flow 카드 크기 프리셋 (1/3열 · 1/2열 · 1열 · ∞ · 수동 상대비율) 및 높이 강제 고정 설정
// -> locked=true 시 파일이 0~3개여도 지정 높이를 유지하여 별도 Horizontal 모드 없이 격자 배치 가능
export type CardSizePreset = "s" | "m" | "l" | "inf" | "custom";

export interface CardSizeConfig {
  preset: CardSizePreset;
  // [ID 4.1.2] 창 높이 기준 상대 열 비율 (예: 0.7열, 1.5열, 2.3열) -> 모니터·창 크기 변경 시에도 비율 유지
  colRatio?: number;
  rows?: number;
  locked?: boolean;
}

// [ID 6.2] 7색 파스텔 형광펜 색상 키
export type HighlightColor = "gray" | "yellow" | "green" | "blue" | "purple" | "pink" | "orange";

// [ID 6.1] 파일 정렬 모드 (기본: 최근 수정순, 1클릭 이름순 토글)
export type FileSortMode = "modified" | "name";

// [ID 6.1] 1회성 폴더 정렬 기준 (정렬 잠금 없음 -> 정렬 직후 자유 드래그 가능)
export type FolderOneShotSort = "name-asc" | "name-desc" | "count-desc" | "modified-desc";

// [ID 4.8] 테마 모드 (시스템 OS 추종 / 라이트 / 다크)
export type ThemeMode = "system" | "light" | "dark";

// [ID 5.5] 앱 언어·검색 입력 모드 (자동=OS 언어 감지 / 한국어=한글 IME·초성·영타 보정 / English=영문 기본)
export type AppLanguage = "auto" | "ko" | "en";

// [ID 6.3] 우클릭 컨텍스트 메뉴 기본 동작 (하이브리드 0ms 전용 메뉴 vs Windows 원본 셸 메뉴)
export type ContextMenuMode = "hybrid" | "native";

// [ID 4.10] 폴더별 뷰 모드 (2D Flow 보드 vs 1열 자세히 보기) 및 자세히 보기·검색 컬럼 설정
export type FolderViewMode = "board" | "detail";
export type DetailSortKey = "name" | "modified" | "type" | "size";
export type SearchColumnKey = "name" | "path" | "modified" | "size";
export type SortDirection = "asc" | "desc";
export interface DetailSortConfig {
  key: DetailSortKey;
  dir: SortDirection;
}
export interface SearchSortConfig {
  key: SearchColumnKey;
  dir: SortDirection;
}
export type SearchScope = "workspace" | "current";

export interface ColumnLayoutItem<K extends string = string> {
  key: K;
  width?: number;
}

// [ID 7.1] state.json 영속 스키마 (완전 비파괴 로컬 메타데이터)
export interface PersistedTabRecord {
  rootPath: string;
  title: string;
  pinned: boolean;
}

export interface PersistedState {
  version: 1;
  theme: ThemeMode;
  showSubfolderGuides: boolean;
  showCardBorders: boolean;
  columnWidth: number;
  flowSplitMode?: boolean;
  flowCols?: number;
  globalHotkey?: string;
  traySuspendEnabled?: boolean;
  autoFocusSearchOnSummon?: boolean;
  escToHideWindow?: boolean;
  language?: AppLanguage;
  autoKoreanImeOnSearch?: boolean;
  extraSearchRoots?: string[];
  pinnedTabOpensNewTab?: boolean;
  autoExpandOneLevelSubfolders?: boolean;
  contextMenuMode?: ContextMenuMode;
  sidebarOpen: boolean;
  showCompactDate: boolean;
  fileSortMode: FileSortMode;
  lastHighlightColor: HighlightColor;
  favorites: QuickPlace[];
  tabs: PersistedTabRecord[];
  activeTabIndex: number;
  folderOrder: Record<string, string[]>;
  folderSortModes?: Record<string, FileSortMode>;
  folderViewModes?: Record<string, FolderViewMode>;
  detailSort?: DetailSortConfig;
  detailColumns?: Array<ColumnLayoutItem<DetailSortKey>>;
  searchColumns?: Array<ColumnLayoutItem<SearchColumnKey>>;
  cardSizes: Record<string, CardSizeConfig>;
  collapsedCards: string[];
  expandedSubfolders?: string[];
  manuallyCollapsedSubfolders?: string[];
  pinnedItems: Record<string, string[]>;
  highlights: Record<string, HighlightColor>;
  boldItems: string[];
  missingSince: Record<string, number>;
  lastGcAt: number;
}

// [ID 5.4] 보드 내 초고속 검색 결과 DTO
export interface SearchHit {
  entry: FsEntry;
  relativePath: string;
  topCardPath: string;
}

// [ID 6.5] 이름 변경·이동 결과 매핑 (핀/형광펜/굵게 경로 자동 추적 + Ctrl+Z 복원용)
export interface PathRemap {
  oldPath: string;
  newPath: string;
}

// [ID 3.10] 인라인 주소창 경로 해석 결과
export interface ResolvedNavigationPath {
  dirPath: string;
  focusItemPath: string | null;
}

// [ID 2.2] Windows 네이티브 셸 아이콘 배치 요청 DTO
export interface NativeIconRequest {
  cacheKey: string;
  path: string;
  isDir: boolean;
  extension: string | null;
  isCloudPlaceholder: boolean;
}

// [ID 2.6] OS 시스템 클립보드 파일 목록 DTO (Windows CF_HDROP + Preferred DropEffect)
export interface ClipboardFilesPayload {
  mode: "copy" | "cut";
  paths: string[];
}

// [ID 5.1] 브라우저형 탭 상태 모델 (탭별 독립 뒤로/앞으로 히스토리 포함)
export interface TabState {
  id: string;
  rootPath: string;
  title: string;
  pinned: boolean;
  snapshot: BoardSnapshot | null;
  loading: boolean;
  error: string | null;
  focusedCardPath: string | null;
  focusedItemPath: string | null;
  history: string[];
  historyIndex: number;
}
