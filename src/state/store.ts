import type { BasecampInfo, FsEntry, TabState } from "../types";

// [ID 5.1] 앱 전역 UI 상태 저장소 (Vanilla TS 경량 단일 스토어)
export interface AppState {
  basecamp: BasecampInfo | null;
  tabs: TabState[];
  activeTabId: string | null;
  // [ID 4.4] 2개 탭 나란히 보기(Dual Split Toggle) 보조 탭 ID
  splitEnabled: boolean;
  secondaryTabId: string | null;
  // [ID 4.2] 좌측 베이스캠프 사이드바 접기/펼치기 상태
  sidebarOpen: boolean;
  // [ID 4.5] 고정 탭에서 1단계 폴더 진입 시 자동으로 새 탭 생성 옵션
  pinnedTabOpensNewTab: boolean;
  // [ID 4.6] Flow 카드 내 5글자 압축 날짜 표시 토글
  showCompactDate: boolean;
  // [ID 4.7] 하단 상태바 표시용 현재 호버/포커스 항목
  inspectedEntry: FsEntry | null;
  // [ID 4.1] 카드 내 펼쳐진 하위 폴더 캐시 (path -> children)
  expandedSubfolders: Map<string, FsEntry[]>;
  // [ID 4.1] 접힌 카드 경로 집합
  collapsedCards: Set<string>;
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
  };
}

export function createInitialState(): AppState {
  return {
    basecamp: null,
    tabs: [],
    activeTabId: null,
    splitEnabled: false,
    secondaryTabId: null,
    sidebarOpen: true,
    pinnedTabOpensNewTab: true,
    showCompactDate: false,
    inspectedEntry: null,
    expandedSubfolders: new Map(),
    collapsedCards: new Set(),
  };
}

export function getActiveTab(state: AppState): TabState | null {
  return state.tabs.find((t) => t.id === state.activeTabId) ?? null;
}

export function getSecondaryTab(state: AppState): TabState | null {
  if (!state.splitEnabled) return null;
  const candidate = state.tabs.find((t) => t.id === state.secondaryTabId && t.id !== state.activeTabId);
  if (candidate) return candidate;
  return state.tabs.find((t) => t.id !== state.activeTabId) ?? null;
}
