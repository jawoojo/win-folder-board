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
}

export interface BasecampInfo {
  favorites: QuickPlace[];
  drives: QuickPlace[];
  defaultRoot: string;
  platform: string;
}

// [ID 5.1] 브라우저형 탭 상태 모델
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
}
