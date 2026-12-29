import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  BasecampInfo,
  BoardSnapshot,
  ClipboardFilesPayload,
  FsEntry,
  NativeIconRequest,
  PathRemap,
  ResolvedNavigationPath,
  SearchHit,
} from "../types";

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

export async function loadBoardSnapshot(
  rootPath: string,
  options?: { skipSearchWarmup?: boolean },
): Promise<BoardSnapshot> {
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
  return invoke<BoardSnapshot>("load_board_snapshot", {
    rootPath,
    skipSearchWarmup: options?.skipSearchWarmup ?? false,
  });
}

export async function readFolderChildren(folderPath: string): Promise<FsEntry[]> {
  if (!isTauriRuntime()) return [];
  return invoke<FsEntry[]>("read_folder_children", { folderPath });
}

// [ID 3.10] 탐색기 스타일 주소창 경로 검증·정규화
export async function resolveNavigationPath(rawPath: string): Promise<ResolvedNavigationPath> {
  if (!isTauriRuntime()) {
    return { dirPath: rawPath.trim(), focusItemPath: null };
  }
  return invoke<ResolvedNavigationPath>("resolve_navigation_path", { rawPath });
}

// [ID 2.2] Windows 네이티브 셸 파일·폴더 아이콘 배치 조회
export async function getNativeIconsBatch(
  requests: NativeIconRequest[],
): Promise<Record<string, string>> {
  if (!isTauriRuntime() || requests.length === 0) return {};
  return invoke<Record<string, string>>("get_native_icons_batch", { requests });
}

// [ID 2.6] OS 시스템 클립보드 파일 복사·잘라내기 (Windows CF_HDROP + Preferred DropEffect)
export async function setClipboardFiles(paths: string[], isCut: boolean): Promise<void> {
  if (!isTauriRuntime() || paths.length === 0) return;
  await invoke("set_clipboard_files", { paths, isCut });
}

// [ID 2.6] OS 시스템 클립보드 파일 목록 읽기 (외부 탐색기·메신저 복사 파일 붙여넣기)
export async function getClipboardFiles(): Promise<ClipboardFilesPayload | null> {
  if (!isTauriRuntime()) return null;
  return invoke<ClipboardFilesPayload | null>("get_clipboard_files");
}

// [ID 2.6] 잘라내기 완료/취소 후 시스템 클립보드 비우기
export async function clearClipboardFiles(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("clear_clipboard_files");
}

// [ID 2.3] 외부 앱 네이티브 드래그 아웃 (Windows OLE DoDragDrop + 창 밖 반투명)
export async function startExternalDrag(paths: string[]): Promise<"copy" | "move" | "cancel"> {
  if (!isTauriRuntime() || paths.length === 0) return "cancel";
  return invoke<"copy" | "move" | "cancel">("start_external_drag", { paths });
}

// [ID 2.5] Windows 원본 셸 우클릭 컨텍스트 메뉴 호출 (background=true 시 폴더 배경 '새로 만들기' 메뉴)
export async function showNativeContextMenu(
  paths: string[],
  extended = false,
  background = false,
): Promise<boolean> {
  if (!isTauriRuntime() || paths.length === 0) return false;
  return invoke<boolean>("show_native_context_menu", { paths, extended, background });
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

// [ID 1.3] 트레이 숨김 시 WebView2 TrySuspend 초절전 모드 토글
export async function setTraySuspendEnabled(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("set_tray_suspend_enabled", { enabled });
}

// [ID 1.7] Esc 키로 메인 창을 트레이로 숨김 (창 위치·검색 캐시 플러시 및 선택적 절전 포함)
export async function hideMainWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("hide_main_window");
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

// [ID 5.4] 글로벌 단축키·트레이로 보드 창이 호출되었을 때의 이벤트 구독 (검색창 자동 포커스용)
export async function onBoardSummoned(handler: () => void): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisten = await listen("board-summoned", () => {
    handler();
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

// [ID 5.4 / 5.5] 내 작업공간 전체 또는 현재 폴더 하위 1~8ms 초고속 검색 (순서 무관 + 초성 + 영타 보정)
export async function searchInBoard(
  rootPath: string,
  query: string,
  koreanQwerty = true,
  scope: "workspace" | "current" = "workspace",
  extraRoots: string[] = [],
): Promise<SearchHit[]> {
  if (!isTauriRuntime() || !query.trim()) return [];
  return invoke<SearchHit[]>("search_in_board", {
    rootPath,
    query,
    koreanQwerty,
    scope,
    extraRoots,
  });
}

// [ID 5.4] 내 작업공간 전체(사용자 주요 폴더 + 즐겨찾기 + 추가 검색 폴더) 백그라운드 순차 예열
export async function warmupWorkspaceSearch(extraRoots: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("warmup_workspace_search", { extraRoots });
}

// [ID 5.5] 한국어 모드 검색창 진입 시 Windows IME를 한글 모드로 안전 전환
export async function ensureKoreanIme(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("ensure_korean_ime");
}

// [ID 6.5] 새 파일 생성
export async function createNewFile(parentDir: string, name: string): Promise<string> {
  if (!isTauriRuntime()) return `${parentDir}/${name}`;
  return invoke<string>("create_new_file", { parentDir, name });
}

// [ID 6.5] 새 폴더 생성
export async function createNewFolder(parentDir: string, name: string): Promise<string> {
  if (!isTauriRuntime()) return `${parentDir}/${name}`;
  return invoke<string>("create_new_folder", { parentDir, name });
}

// [ID 6.5] 파일·폴더 이름 바꾸기
export async function renameEntry(oldPath: string, newName: string): Promise<PathRemap> {
  if (!isTauriRuntime()) return { oldPath, newPath: oldPath };
  return invoke<PathRemap>("rename_entry", { oldPath, newName });
}

// [ID 6.5] 파일·폴더 안전 일괄 이동
export async function moveEntries(paths: string[], destDir: string): Promise<PathRemap[]> {
  if (!isTauriRuntime() || paths.length === 0) return [];
  return invoke<PathRemap[]>("move_entries", { paths, destDir });
}

// [ID 6.5] 파일·폴더 안전 일괄 복사
export async function copyEntries(paths: string[], destDir: string): Promise<string[]> {
  if (!isTauriRuntime() || paths.length === 0) return [];
  return invoke<string[]>("copy_entries", { paths, destDir });
}

// [ID 6.5] OS 기본 휴지통 안전 일괄 삭제
export async function trashEntries(paths: string[]): Promise<number> {
  if (!isTauriRuntime() || paths.length === 0) return 0;
  return invoke<number>("trash_entries", { paths });
}

// [ID 4.9] 현재 폴더에 folder_memo.txt 생성 (이미 있으면 기존 파일 유지)
export async function createFolderMemo(rootPath: string): Promise<string> {
  if (!isTauriRuntime()) return `${rootPath}/folder_memo.txt`;
  return invoke<string>("create_folder_memo", { rootPath });
}

// [ID 4.9] folder_memo.txt 저장 (UTF-8 + CRLF + NTFS ADS 보존)
export async function writeFolderMemo(rootPath: string, content: string): Promise<string> {
  if (!isTauriRuntime()) return `${rootPath}/folder_memo.txt`;
  return invoke<string>("write_folder_memo", { rootPath, content });
}
