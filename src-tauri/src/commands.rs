use std::collections::HashMap;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::fs_ops;
use crate::models::{
    BasecampInfo, BoardSnapshot, ClipboardFilesPayload, FolderCard, FsEntry, NativeIconRequest,
    PathRemap, QuickPlace, ResolvedNavigationPath, SearchHit,
};
use crate::platform;
use crate::search::SearchIndexState;
use crate::storage;
use crate::watcher::DirWatcherState;

// [ID 3.3] 단일 카드 초기 로딩 상한 -> 초대형 폴더(System32 등) 진입 시 프리징 방지(가상 스크롤 연동 전 안전선)
const CARD_INITIAL_ITEM_LIMIT: usize = 300;
// [ID 4.9] 폴더 메모 표준 파일명(기존 folder_memo.exe 100% 호환) 및 편집기 안전 용량 상한(256KB)
const FOLDER_MEMO_FILENAME: &str = "folder_memo.txt";
const FOLDER_MEMO_MAX_BYTES: u64 = 256 * 1024;

// [ID 4.9] folder_memo.txt 읽기 -> UTF-8 BOM 제거 및 \r\n -> \n 정규화
fn read_memo_file_normalized(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("폴더 메모 읽기 실패: {e}"))?;
    let raw = String::from_utf8_lossy(&bytes);
    let no_bom = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    Ok(no_bom.replace("\r\n", "\n").replace('\r', "\n"))
}

fn is_ignored_os_noise(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".ds_store" | "desktop.ini" | "thumbs.db" | "$recycle.bin" | "system volume information"
    )
}

fn system_time_to_ms(time: std::io::Result<std::time::SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// [ID 3.1] 단일 경로 메타데이터 -> FsEntry 변환 (symlink_metadata 사용으로 클라우드 파일 다운로드 유발 방지)
fn build_entry(path: &Path, adapter: &dyn platform::PlatformAdapter) -> Option<FsEntry> {
    let name = path.file_name()?.to_string_lossy().to_string();
    if is_ignored_os_noise(&name) {
        return None;
    }

    let meta = std::fs::symlink_metadata(path).ok()?;
    let is_dir = meta.is_dir();
    let extension = if is_dir {
        None
    } else {
        path.extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
    };

    Some(FsEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir,
        extension,
        size: if is_dir { 0 } else { meta.len() },
        modified_ms: system_time_to_ms(meta.modified()),
        created_ms: system_time_to_ms(meta.created()),
        // [ID 3.3] 이미 읽은 symlink_metadata를 재활용해 파일당 중복 Win32 호출 제거
        is_cloud_placeholder: adapter.is_cloud_placeholder_from_meta(path, &meta),
    })
}

// [ID 3.2] 폴더 1단계 항목 스캔 (기본 정렬: 최근 수정순 내림차순)
fn scan_children(
    dir: &Path,
    adapter: &dyn platform::PlatformAdapter,
    limit: usize,
) -> (Vec<FsEntry>, usize) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return (Vec::new(), 0);
    };

    let mut entries: Vec<FsEntry> = read_dir
        .flatten()
        .filter_map(|e| build_entry(&e.path(), adapter))
        .collect();

    // [ID 6.1] 카드 내 폴더 우선 배치 -> 300개 상한 절단 시에도 하위 폴더가 누락되지 않게 보장
    // -> 폴더끼리는 이름순, 파일끼리는 최근 수정순(동일 시간일 때 이름 오름차순)
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| {
                if a.is_dir {
                    a.name.to_lowercase().cmp(&b.name.to_lowercase())
                } else {
                    b.modified_ms
                        .cmp(&a.modified_ms)
                        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                }
            })
    });

    let total = entries.len();
    if entries.len() > limit {
        entries.truncate(limit);
    }
    (entries, total)
}

// [ID 3.5] 좌측 베이스캠프 사이드바 초기 데이터 반환
#[tauri::command]
pub fn get_basecamp_info() -> BasecampInfo {
    let adapter = platform::current();
    let mut favorites = Vec::new();

    if let Some(desktop) = dirs::desktop_dir() {
        favorites.push(QuickPlace {
            id: "fav-desktop".into(),
            label: "바탕화면".into(),
            path: desktop.to_string_lossy().to_string(),
            kind: "favorite".into(),
        });
    }
    if let Some(downloads) = dirs::download_dir() {
        favorites.push(QuickPlace {
            id: "fav-downloads".into(),
            label: "다운로드".into(),
            path: downloads.to_string_lossy().to_string(),
            kind: "favorite".into(),
        });
    }
    if let Some(documents) = dirs::document_dir() {
        favorites.push(QuickPlace {
            id: "fav-documents".into(),
            label: "내 문서".into(),
            path: documents.to_string_lossy().to_string(),
            kind: "favorite".into(),
        });
    }

    let default_root = favorites
        .first()
        .map(|p| p.path.clone())
        .or_else(|| dirs::home_dir().map(|h| h.to_string_lossy().to_string()))
        .unwrap_or_else(|| ".".into());

    BasecampInfo {
        favorites,
        drives: adapter.list_drives(),
        default_root,
        platform: adapter.name().into(),
    }
}

// [ID 3.3 / 5.4] 현재 탭의 Flow 보드 스냅샷 비동기 로딩 (spawn_blocking으로 UI/IPC 스레드 차단 방지)
// -> skip_search_warmup=true 시 즐겨찾기 초회 예열에서 불필요한 재귀 검색 인덱싱을 생략해 CPU/디스크 낭비 차단
#[tauri::command]
pub async fn load_board_snapshot(
    search_index: State<'_, SearchIndexState>,
    root_path: String,
    skip_search_warmup: Option<bool>,
) -> Result<BoardSnapshot, String> {
    if !skip_search_warmup.unwrap_or(false) && Path::new(&root_path).exists() {
        search_index.warm_up_root(&root_path);
    }

    tauri::async_runtime::spawn_blocking(move || build_board_snapshot_sync(root_path))
        .await
        .map_err(|e| format!("스냅샷 로딩 스레드 오류: {e}"))?
}

fn build_board_snapshot_sync(root_path: String) -> Result<BoardSnapshot, String> {
    let root = Path::new(&root_path);
    if !root.exists() {
        return Err(format!("경로를 찾을 수 없습니다: {root_path}"));
    }

    let adapter = platform::current();
    let read_dir = std::fs::read_dir(root).map_err(|e| format!("폴더 읽기 실패: {e}"))?;

    let mut root_files = Vec::new();
    let mut top_folders = Vec::new();

    for entry in read_dir.flatten() {
        let path = entry.path();
        let Some(fs_entry) = build_entry(&path, adapter.as_ref()) else {
            continue;
        };
        if fs_entry.is_dir {
            top_folders.push(fs_entry);
        } else {
            root_files.push(fs_entry);
        }
    }

    root_files.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    top_folders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    // [ID 4.9] 루트 직속 folder_memo.txt 감지 -> 직속 파일 목록은 그대로 두고 전용 폴더 메모 카드도 함께 생성
    let memo_entry = root_files
        .iter()
        .find(|e| e.name.eq_ignore_ascii_case(FOLDER_MEMO_FILENAME))
        .cloned();

    let mut cards = Vec::new();

    // [ID 4.1] 루트 직속 파일 카드 -> 바탕화면 등 루트에 바로 놓인 파일을 맨 앞에 표시
    if !root_files.is_empty() {
        let total = root_files.len();
        cards.push(FolderCard {
            name: "직속 파일".into(),
            path: root_path.clone(),
            is_root_files: true,
            is_memo: false,
            memo_content: None,
            memo_read_only_reason: None,
            modified_ms: 0,
            created_ms: 0,
            items: root_files,
            total_count: total,
        });
    }

    // [ID 4.9] 폴더 메모 카드 -> 클라우드 온라인 전용 파일·256KB 초과 파일은 자동 읽기를 차단해 안전 방어선 유지
    if let Some(memo) = memo_entry {
        let (memo_content, memo_read_only_reason, line_count) = if memo.is_cloud_placeholder {
            (Some(String::new()), Some("cloud-placeholder".into()), 0)
        } else if memo.size > FOLDER_MEMO_MAX_BYTES {
            (Some(String::new()), Some("too-large".into()), 0)
        } else {
            let text = read_memo_file_normalized(Path::new(&memo.path)).unwrap_or_default();
            let lines = if text.is_empty() {
                0
            } else {
                text.split('\n').count()
            };
            (Some(text), None, lines)
        };

        cards.push(FolderCard {
            name: "폴더 메모".into(),
            path: memo.path,
            is_root_files: false,
            is_memo: true,
            memo_content,
            memo_read_only_reason,
            modified_ms: memo.modified_ms,
            created_ms: memo.created_ms,
            items: Vec::new(),
            total_count: line_count,
        });
    }

    // [ID 3.3] 1단계 하위 폴더 카드 스캔 -> 4개 이상일 때 최대 4스레드 동적 작업 분배로 NVMe/SSD 병렬 가속
    // -> 3개 이하는 스레드 생성 비용 없이 단일 스레드 실행, 구형 HDD 경합 방지를 위해 워커 상한 4개 고정
    if top_folders.len() < 4 {
        for folder in top_folders {
            let folder_path = Path::new(&folder.path);
            let (items, total_count) =
                scan_children(folder_path, adapter.as_ref(), CARD_INITIAL_ITEM_LIMIT);
            cards.push(FolderCard {
                name: folder.name,
                path: folder.path,
                is_root_files: false,
                is_memo: false,
                memo_content: None,
                memo_read_only_reason: None,
                modified_ms: folder.modified_ms,
                created_ms: folder.created_ms,
                items,
                total_count,
            });
        }
    } else {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 4)
            .min(top_folders.len());
        let next_idx = AtomicUsize::new(0);
        let folders_ref = &top_folders;

        let mut indexed_cards: Vec<(usize, FolderCard)> = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                handles.push(s.spawn(|| {
                    let worker_adapter = platform::current();
                    let mut local = Vec::new();
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= folders_ref.len() {
                            break;
                        }
                        let folder = &folders_ref[idx];
                        let (items, total_count) = scan_children(
                            Path::new(&folder.path),
                            worker_adapter.as_ref(),
                            CARD_INITIAL_ITEM_LIMIT,
                        );
                        local.push((
                            idx,
                            FolderCard {
                                name: folder.name.clone(),
                                path: folder.path.clone(),
                                is_root_files: false,
                                is_memo: false,
                                memo_content: None,
                                memo_read_only_reason: None,
                                modified_ms: folder.modified_ms,
                                created_ms: folder.created_ms,
                                items,
                                total_count,
                            },
                        ));
                    }
                    local
                }));
            }

            let mut merged = Vec::with_capacity(folders_ref.len());
            for handle in handles {
                if let Ok(part) = handle.join() {
                    merged.extend(part);
                }
            }
            merged
        });

        indexed_cards.sort_by_key(|(idx, _)| *idx);
        cards.extend(indexed_cards.into_iter().map(|(_, card)| card));
    }

    let root_name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| root_path.clone());

    let parent_path = root
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .filter(|p| !p.is_empty());

    Ok(BoardSnapshot {
        root_path,
        root_name,
        parent_path,
        cards,
        platform: adapter.name().into(),
    })
}

// [ID 4.1] 카드 내 하위 폴더 인라인 트리 펼침용 지연 로딩
#[tauri::command]
pub fn read_folder_children(folder_path: String) -> Result<Vec<FsEntry>, String> {
    let dir = Path::new(&folder_path);
    if !dir.exists() {
        return Err(format!("폴더를 찾을 수 없습니다: {folder_path}"));
    }
    let adapter = platform::current();
    let (items, _) = scan_children(dir, adapter.as_ref(), CARD_INITIAL_ITEM_LIMIT);
    Ok(items)
}

// [ID 3.10] 탐색기 스타일 주소창 경로 검증·정규화 (따옴표 자동 제거 + 파일 경로 시 상위 폴더 이동 및 파일 포커스)
#[tauri::command]
pub fn resolve_navigation_path(raw_path: String) -> Result<ResolvedNavigationPath, String> {
    let mut trimmed = raw_path.trim().to_string();
    if (trimmed.starts_with('"') && trimmed.ends_with('"'))
        || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
    {
        if trimmed.len() >= 2 {
            trimmed = trimmed[1..trimmed.len() - 1].trim().to_string();
        }
    }
    if trimmed.is_empty() {
        return Err("이동할 경로를 입력해 주세요.".into());
    }

    // Windows 드라이브 문자만 입력한 경우(예: "C:") 루트 슬래시 보정
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        trimmed.push('\\');
    }

    let path = Path::new(&trimmed);
    let meta = std::fs::symlink_metadata(path)
        .map_err(|_| format!("경로를 찾을 수 없습니다: {trimmed}"))?;

    if meta.is_dir() {
        Ok(ResolvedNavigationPath {
            dir_path: trimmed,
            focus_item_path: None,
        })
    } else if let Some(parent) = path.parent() {
        let dir_str = parent.to_string_lossy().to_string();
        if dir_str.is_empty() {
            return Err(format!("상위 폴더를 확인할 수 없습니다: {trimmed}"));
        }
        Ok(ResolvedNavigationPath {
            dir_path: dir_str,
            focus_item_path: Some(trimmed),
        })
    } else {
        Err(format!("유효한 폴더 경로가 아닙니다: {trimmed}"))
    }
}

// [ID 2.2] Windows SHGetFileInfoW 네이티브 셸 아이콘 배치 조회 (블로킹 방지를 위해 백그라운드 스레드 실행)
#[tauri::command]
pub async fn get_native_icons_batch(
    requests: Vec<NativeIconRequest>,
) -> Result<HashMap<String, String>, String> {
    if requests.is_empty() {
        return Ok(HashMap::new());
    }
    tauri::async_runtime::spawn_blocking(move || platform::current().get_native_icons_batch(&requests))
        .await
        .map_err(|e| format!("네이티브 아이콘 조회 실패: {e}"))
}

// [ID 2.6] OS 시스템 클립보드 파일 복사·잘라내기 (Windows CF_HDROP + Preferred DropEffect)
#[tauri::command]
pub fn set_clipboard_files(paths: Vec<String>, is_cut: bool) -> Result<(), String> {
    platform::current().set_clipboard_files(&paths, is_cut)
}

// [ID 2.6] OS 시스템 클립보드 파일 목록 읽기 (외부 탐색기/메신저 복사 파일 붙여넣기 지원)
#[tauri::command]
pub fn get_clipboard_files() -> Result<Option<ClipboardFilesPayload>, String> {
    platform::current().get_clipboard_files()
}

// [ID 2.6] 잘라내기 붙여넣기 완료 후 시스템 클립보드 정리
#[tauri::command]
pub fn clear_clipboard_files() -> Result<(), String> {
    platform::current().clear_clipboard_files()
}

// [ID 2.3] 외부 앱 네이티브 드래그 아웃 (Windows: 메인 UI 스레드에서 OLE DoDragDrop + 창 밖 반투명 실행)
#[tauri::command]
pub async fn start_external_drag(
    window: WebviewWindow,
    paths: Vec<String>,
) -> Result<String, String> {
    if paths.is_empty() {
        return Ok("cancel".into());
    }

    #[cfg(target_os = "windows")]
    let hwnd_raw: isize = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(target_os = "windows"))]
    let hwnd_raw: isize = 0;

    let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
    window
        .run_on_main_thread(move || {
            let res = platform::current().start_external_drag(hwnd_raw, &paths);
            let _ = tx.send(res);
        })
        .map_err(|e| format!("외부 드래그 스레드 전환 실패: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .unwrap_or_else(|_| Err("외부 드래그 결과를 수신하지 못했습니다.".into()))
    })
    .await
    .map_err(|e| format!("외부 드래그 대기 실패: {e}"))?
}

// [ID 2.5] Windows 원본 셸 우클릭 컨텍스트 메뉴 호출 (background=true 시 폴더 배경 '새로 만들기' 메뉴)
#[tauri::command]
pub async fn show_native_context_menu(
    window: WebviewWindow,
    paths: Vec<String>,
    extended: bool,
    background: Option<bool>,
) -> Result<bool, String> {
    if paths.is_empty() {
        return Ok(false);
    }

    #[cfg(target_os = "windows")]
    let hwnd_raw: isize = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(target_os = "windows"))]
    let hwnd_raw: isize = 0;

    let is_background = background.unwrap_or(false);
    let (tx, rx) = std::sync::mpsc::channel::<Result<bool, String>>();
    window
        .run_on_main_thread(move || {
            let res = platform::current().show_native_context_menu(
                hwnd_raw,
                &paths,
                extended,
                is_background,
            );
            let _ = tx.send(res);
        })
        .map_err(|e| format!("원본 메뉴 스레드 전환 실패: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .unwrap_or_else(|_| Err("원본 메뉴 결과를 수신하지 못했습니다.".into()))
    })
    .await
    .map_err(|e| format!("원본 메뉴 대기 실패: {e}"))?
}

// [ID 3.6] Windows 탐색기 동일 동작: 기본 연결 프로그램으로 즉시 실행
#[tauri::command]
pub fn open_item(path: String) -> Result<(), String> {
    platform::current().open_with_default_app(Path::new(&path))
}

// [ID 3.7] OS 탐색기(Explorer / Finder)에서 선택 상태로 열기
#[tauri::command]
pub fn reveal_item(path: String) -> Result<(), String> {
    platform::current().reveal_in_file_manager(Path::new(&path))
}

// [ID 3.8] OS 휴지통 열기
#[tauri::command]
pub fn open_recycle_bin() -> Result<(), String> {
    platform::current().open_recycle_bin()
}

// [ID 1.2] 사용자 지정 글로벌 호출 단축키 런타임 변경 (빈 문자열 = 끄기, 실패 시 이전 단축키 자동 롤백)
#[tauri::command]
pub fn set_global_hotkey(
    app: AppHandle,
    hotkey_state: State<'_, crate::GlobalHotkeyState>,
    shortcut: String,
) -> Result<(), String> {
    let trimmed = shortcut.trim().to_string();
    let prev = hotkey_state
        .0
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if trimmed.is_empty() {
        if let Ok(mut guard) = hotkey_state.0.lock() {
            guard.clear();
        }
        return Ok(());
    }

    let app_handle = app.clone();
    let register_res = gs.on_shortcut(trimmed.as_str(), move |_app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            crate::toggle_main_window(&app_handle);
        }
    });

    if let Err(err) = register_res {
        // [ID 1.2] 다른 앱과 충돌 시 기존 단축키 복구 -> 단축키가 통째로 풀리는 사고 방지
        if !prev.is_empty() {
            let rollback_handle = app.clone();
            let _ = gs.on_shortcut(prev.as_str(), move |_app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    crate::toggle_main_window(&rollback_handle);
                }
            });
        }
        return Err(format!("단축키 '{trimmed}'을(를) 등록할 수 없습니다 (다른 앱에서 사용 중일 수 있음): {err}"));
    }

    if let Ok(mut guard) = hotkey_state.0.lock() {
        *guard = trimmed;
    }
    Ok(())
}

// [ID 1.3] 트레이 숨김 시 WebView2 TrySuspend 초절전 모드 런타임 토글
#[tauri::command]
pub fn set_tray_suspend_enabled(
    suspend_state: State<'_, crate::TraySuspendState>,
    enabled: bool,
) -> Result<(), String> {
    suspend_state.set_enabled(enabled);
    Ok(())
}

// [ID 1.7] Esc 키 등으로 메인 창을 트레이로 즉시 숨김 (X 버튼 · 글로벌 단축키 숨김과 동일 경로)
#[tauri::command]
pub fn hide_main_window(app: AppHandle) -> Result<(), String> {
    crate::hide_main_window(&app);
    Ok(())
}

// [ID 3.9] 활성 탭 경로 및 펼친 하위 폴더 실시간 감시 등록
#[tauri::command]
pub fn watch_directories(
    watcher: State<'_, DirWatcherState>,
    roots: Vec<String>,
    extra_subfolders: Vec<String>,
) -> Result<(), String> {
    watcher.set_roots(roots, extra_subfolders)
}

// [ID 7.1] 영속 상태(state.json) 불러오기
#[tauri::command]
pub fn load_persisted_state() -> Result<Option<String>, String> {
    storage::read_state_json()
}

// [ID 7.1] 영속 상태(state.json) 원자적 저장
#[tauri::command]
pub fn save_persisted_state(json: String) -> Result<(), String> {
    storage::write_state_json(&json)
}

// [ID 7.2] 14일 유예 GC용 고아 경로 존재 여부 검사
#[tauri::command]
pub fn find_missing_paths(paths: Vec<String>) -> Vec<String> {
    storage::find_missing_paths(paths)
}

// [ID 5.4 / 5.5] 내 작업공간 전체 또는 현재 폴더 하위 1~8ms 비동기 초고속 검색
#[tauri::command]
pub async fn search_in_board(
    search_index: State<'_, SearchIndexState>,
    root_path: String,
    query: String,
    korean_qwerty: Option<bool>,
    scope: Option<String>,
    extra_roots: Option<Vec<String>>,
) -> Result<Vec<SearchHit>, String> {
    let idx = search_index.inner().clone();
    let enable_ko_qwerty = korean_qwerty.unwrap_or(true);
    let current_only = scope.as_deref() == Some("current");
    let roots = extra_roots.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        if current_only {
            idx.search(&root_path, &query, enable_ko_qwerty)
        } else {
            idx.search_workspace(&root_path, &roots, &query, enable_ko_qwerty)
        }
    })
    .await
    .map_err(|e| format!("검색 작업 오류: {e}"))?
}

// [ID 5.4] 내 작업공간 전체(사용자 주요 폴더 + 즐겨찾기 + 추가 검색 폴더) 백그라운드 순차 예열 + 실시간 감시 동기화
#[tauri::command]
pub fn warmup_workspace_search(
    search_index: State<'_, SearchIndexState>,
    watcher: State<'_, DirWatcherState>,
    extra_roots: Vec<String>,
) {
    let resolved = crate::search::resolve_workspace_roots(&extra_roots);
    let _ = watcher.set_workspace_roots(resolved);
    search_index.warm_up_workspace_roots(&extra_roots);
}

// [ID 5.5] 한국어 모드 검색창 포커스 시 한글 IME 자동 전환 (외국어 키보드 레이아웃은 자동 무간섭)
#[tauri::command]
pub fn ensure_korean_ime(window: WebviewWindow) -> Result<(), String> {
    let win_clone = window.clone();
    let _ = window.run_on_main_thread(move || {
        platform::ensure_korean_ime(&win_clone);
    });
    Ok(())
}

// [ID 6.5 / 5.4] 새 파일 생성 + 검색 수첩 0ms 즉시 부분 패치
#[tauri::command]
pub fn create_new_file(
    search_index: State<'_, SearchIndexState>,
    parent_dir: String,
    name: String,
) -> Result<String, String> {
    let created = fs_ops::create_new_file(&parent_dir, &name)?;
    search_index.patch_changed_paths(&[std::path::PathBuf::from(&created)]);
    Ok(created)
}

// [ID 6.5 / 5.4] 새 폴더 생성 + 검색 수첩 0ms 즉시 부분 패치
#[tauri::command]
pub fn create_new_folder(
    search_index: State<'_, SearchIndexState>,
    parent_dir: String,
    name: String,
) -> Result<String, String> {
    let created = fs_ops::create_new_folder(&parent_dir, &name)?;
    search_index.patch_changed_paths(&[std::path::PathBuf::from(&created)]);
    Ok(created)
}

// [ID 6.5 / 5.4] 파일·폴더 이름 바꾸기 + 검색 수첩 0ms 즉시 리매핑
#[tauri::command]
pub fn rename_entry(
    search_index: State<'_, SearchIndexState>,
    old_path: String,
    new_name: String,
) -> Result<PathRemap, String> {
    let remap = fs_ops::rename_entry(&old_path, &new_name)?;
    search_index.apply_remaps(std::slice::from_ref(&remap));
    Ok(remap)
}

// [ID 6.5 / 5.4] 파일·폴더 안전 일괄 이동 + 검색 수첩 0ms 즉시 리매핑
#[tauri::command]
pub fn move_entries(
    search_index: State<'_, SearchIndexState>,
    paths: Vec<String>,
    dest_dir: String,
) -> Result<Vec<PathRemap>, String> {
    let remaps = fs_ops::move_entries(&paths, &dest_dir)?;
    search_index.apply_remaps(&remaps);
    Ok(remaps)
}

// [ID 6.5 / 5.4] 파일·폴더 안전 일괄 복사 + 검색 수첩 0ms 즉시 부분 패치
#[tauri::command]
pub fn copy_entries(
    search_index: State<'_, SearchIndexState>,
    paths: Vec<String>,
    dest_dir: String,
) -> Result<Vec<String>, String> {
    let created = fs_ops::copy_entries(&paths, &dest_dir)?;
    let created_paths: Vec<std::path::PathBuf> = created.iter().map(std::path::PathBuf::from).collect();
    search_index.patch_changed_paths(&created_paths);
    Ok(created)
}

// [ID 6.5 / 5.4] OS 휴지통 안전 일괄 삭제 + 검색 수첩 0ms 즉시 제거
#[tauri::command]
pub fn trash_entries(
    search_index: State<'_, SearchIndexState>,
    paths: Vec<String>,
) -> Result<usize, String> {
    let count = fs_ops::trash_entries(&paths)?;
    search_index.remove_paths(&paths);
    Ok(count)
}

// [ID 4.9] 현재 폴더에 folder_memo.txt 생성 (이미 있으면 기존 파일·ADS 보존하고 경로만 반환)
#[tauri::command]
pub fn create_folder_memo(
    search_index: State<'_, SearchIndexState>,
    root_path: String,
) -> Result<String, String> {
    let dir = Path::new(&root_path);
    if !dir.is_dir() {
        return Err(format!("폴더를 찾을 수 없습니다: {root_path}"));
    }
    let memo_path = dir.join(FOLDER_MEMO_FILENAME);
    if !memo_path.exists() {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&memo_path)
            .map_err(|e| format!("폴더 메모 파일 생성 실패: {e}"))?;
        search_index.patch_changed_paths(&[memo_path.clone()]);
    }
    Ok(memo_path.to_string_lossy().to_string())
}

// [ID 4.9] folder_memo.txt 안전 저장 -> UTF-8 + CRLF 변환 + 제자리 덮어쓰기(set_len)로 기존 folder_memo.exe NTFS ADS(:config) 무손실 보존
#[tauri::command]
pub fn write_folder_memo(
    search_index: State<'_, SearchIndexState>,
    root_path: String,
    content: String,
) -> Result<String, String> {
    let dir = Path::new(&root_path);
    if !dir.is_dir() {
        return Err(format!("폴더를 찾을 수 없습니다: {root_path}"));
    }
    let memo_path = dir.join(FOLDER_MEMO_FILENAME);
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let crlf = normalized.replace('\n', "\r\n");

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&memo_path)
        .map_err(|e| format!("폴더 메모 파일 열기 실패: {e}"))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("폴더 메모 위치 이동 실패: {e}"))?;
    file.write_all(crlf.as_bytes())
        .map_err(|e| format!("폴더 메모 쓰기 실패: {e}"))?;
    file.set_len(crlf.len() as u64)
        .map_err(|e| format!("폴더 메모 크기 정리 실패: {e}"))?;
    file.sync_data()
        .map_err(|e| format!("폴더 메모 디스크 동기화 실패: {e}"))?;

    search_index.patch_changed_paths(&[memo_path.clone()]);
    Ok(memo_path.to_string_lossy().to_string())
}
