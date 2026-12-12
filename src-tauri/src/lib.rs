mod commands;
mod fs_ops;
mod models;
mod platform;
mod search;
mod storage;
mod watcher;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

// [ID 1.3] 트레이 숨김 시 WebView2 TrySuspend 활성 여부 (기본 OFF -> 0ms 무지연 호출 최우선, 설정에서 켜기 가능)
pub struct TraySuspendState(AtomicBool);

impl TraySuspendState {
    pub fn new(enabled: bool) -> Self {
        Self(AtomicBool::new(enabled))
    }

    pub fn is_enabled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.0.store(enabled, Ordering::Relaxed);
    }
}

// [ID 1.2] 현재 등록된 글로벌 호출 단축키 상태 -> 변경 실패 시 이전 단축키 자동 롤백용
pub struct GlobalHotkeyState(pub Mutex<String>);

// [ID 1.2] 메인 창 Show/Hide 토글 (트레이 클릭 & 글로벌 단축키 공용)
// -> 창을 닫지 않고 숨김 유지하여 0.05초 체감 호출 달성 + 절전 옵션 활성 시에만 TrySuspend/Resume 호출
pub fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let suspend_enabled = app
        .try_state::<TraySuspendState>()
        .map(|s| s.is_enabled())
        .unwrap_or(false);

    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);

    if visible && focused {
        let _ = window.hide();
        if suspend_enabled {
            platform::suspend_webview(&window);
        }
    } else {
        if suspend_enabled {
            platform::resume_webview(&window);
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

// [ID 1.1] 시스템 트레이 상주 아이콘 & 메뉴 초기화
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let toggle_i = MenuItem::with_id(app, "toggle", "폴더 보드 열기 / 숨기기", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "완전 종료", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&toggle_i, &quit_i])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Win Folder Board")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle" => toggle_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

// [ID 1.2] 기본 글로벌 단축키 등록 (Alt+Space, 충돌 시 앱 크래시 없이 경고만 출력)
fn setup_default_hotkey(app: &tauri::App) {
    let app_handle = app.handle().clone();
    let default_shortcut = "Alt+Space";
    if let Err(err) = app
        .global_shortcut()
        .on_shortcut(default_shortcut, move |_app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_main_window(&app_handle);
            }
        })
    {
        eprintln!("[WinFolderBoard] 기본 글로벌 단축키({default_shortcut}) 등록 건너뜀: {err}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            // [ID 1.2 / 1.3 / 3.9 / 5.4] 런타임 절전·단축키 상태 및 실시간 감시·검색 인덱스 등록
            app.manage(TraySuspendState::new(false));
            app.manage(GlobalHotkeyState(Mutex::new("Alt+Space".into())));
            app.manage(search::SearchIndexState::new());
            app.manage(watcher::DirWatcherState::new(app.handle().clone()));
            setup_tray(app)?;
            setup_default_hotkey(app);
            Ok(())
        })
        // [ID 1.1] X 버튼 닫기 시 프로세스 종료 대신 트레이 숨김 (초절전 옵션 활성 시에만 TrySuspend)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                let suspend_enabled = window
                    .app_handle()
                    .try_state::<TraySuspendState>()
                    .map(|s| s.is_enabled())
                    .unwrap_or(false);
                if suspend_enabled {
                    if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                        platform::suspend_webview(&wv);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_basecamp_info,
            commands::load_board_snapshot,
            commands::read_folder_children,
            commands::resolve_navigation_path,
            commands::get_native_icons_batch,
            commands::set_clipboard_files,
            commands::get_clipboard_files,
            commands::clear_clipboard_files,
            commands::start_external_drag,
            commands::show_native_context_menu,
            commands::open_item,
            commands::reveal_item,
            commands::open_recycle_bin,
            commands::set_global_hotkey,
            commands::set_tray_suspend_enabled,
            commands::watch_directories,
            commands::load_persisted_state,
            commands::save_persisted_state,
            commands::find_missing_paths,
            commands::search_in_board,
            commands::create_new_file,
            commands::create_new_folder,
            commands::rename_entry,
            commands::move_entries,
            commands::copy_entries,
            commands::trash_entries,
        ])
        .run(tauri::generate_context!())
        .expect("Win Folder Board 실행 중 오류가 발생했습니다");
}
