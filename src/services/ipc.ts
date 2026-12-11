import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BasecampInfo, BoardSnapshot, FsEntry } from "../types";

// [ID 3.0] Tauri 런타임 감지 -> 일반 브라우저(vite dev 단독 미리보기)에서도 크래시 없이 UI 점검 가능
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getBasecampInfo(): Promise<BasecampInfo> {
  if (!isTauriRuntime()) {
    return {
      favorites: [
        { id: "fav-desktop", label: "바탕화면 (미리보기)", path: "/Desktop", kind: "favorite" },
        { id: "fav-downloads", label: "다운로드 (미리보기)", path: "/Downloads", kind: "favorite" },
      ],
      drives: [{ id: "drive-c", label: "로컬 디스크 (C:)", path: "C:\\", kind: "drive" }],
      defaultRoot: "/Desktop",
      platform: "browser-preview",
    };
  }
  return invoke<BasecampInfo>("get_basecamp_info");
}

export async function loadBoardSnapshot(rootPath: string): Promise<BoardSnapshot> {
  if (!isTauriRuntime()) {
    return {
      rootPath,
      rootName: "바탕화면",
      parentPath: null,
      platform: "browser-preview",
      cards: [
        {
          name: "직속 파일",
          path: rootPath,
          isRootFiles: true,
          totalCount: 2,
          items: [
            {
              name: "2026_주간보고서_최종.hwp",
              path: `${rootPath}/2026_주간보고서_최종.hwp`,
              isDir: false,
              extension: "hwp",
              size: 248320,
              modifiedMs: Date.now() - 1000 * 60 * 12,
              createdMs: Date.now() - 1000 * 60 * 60 * 48,
              isCloudPlaceholder: false,
            },
            {
              name: "업무_예산정리.xlsx",
              path: `${rootPath}/업무_예산정리.xlsx`,
              isDir: false,
              extension: "xlsx",
              size: 89120,
              modifiedMs: Date.now() - 1000 * 60 * 60 * 5,
              createdMs: Date.now() - 1000 * 60 * 60 * 72,
              isCloudPlaceholder: false,
            },
          ],
        },
      ],
    };
  }
  return invoke<BoardSnapshot>("load_board_snapshot", { rootPath });
}

export async function readFolderChildren(folderPath: string): Promise<FsEntry[]> {
  if (!isTauriRuntime()) return [];
  return invoke<FsEntry[]>("read_folder_children", { folderPath });
}

export async function openItem(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("open_item", { path });
}

export async function revealItem(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("reveal_item", { path });
}

export async function openRecycleBin(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("open_recycle_bin");
}

export async function setGlobalHotkey(shortcut: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("set_global_hotkey", { shortcut });
}

// [ID 3.9] 활성 탭 경로 및 펼친 하위 폴더 실시간 감시 등록
export async function watchDirectories(roots: string[], extraSubfolders: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("watch_directories", { roots, extraSubfolders });
}

// [ID 3.9] Rust 감시자의 디바운스된 파일 변경 이벤트 구독
export async function onFsChanged(handler: (watchedRoots: string[]) => void): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten = await listen<{ watchedRoots: string[] }>("fs-changed", (event) => {
    handler(event.payload.watchedRoots);
  });
  return unlisten;
}

const PREVIEW_STORAGE_KEY = "win-folder-board-state-v1";

// [ID 7.1] 영속 상태 불러오기 (브라우저 미리보기 모드에서는 localStorage 폴백)
export async function loadPersistedStateRaw(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return localStorage.getItem(PREVIEW_STORAGE_KEY);
  }
  return invoke<string | null>("load_persisted_state");
}

// [ID 7.1] 영속 상태 원자적 저장
export async function savePersistedStateRaw(json: string): Promise<void> {
  if (!isTauriRuntime()) {
    localStorage.setItem(PREVIEW_STORAGE_KEY, json);
    return;
  }
  await invoke("save_persisted_state", { json });
}

// [ID 7.2] 14일 유예 GC용 고아 경로 존재 여부 일괄 검사
export async function findMissingPaths(paths: string[]): Promise<string[]> {
  if (!isTauriRuntime() || paths.length === 0) return [];
  return invoke<string[]>("find_missing_paths", { paths });
}
