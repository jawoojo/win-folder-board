mod commands;
mod fs_ops;
mod models;
mod platform;
mod search;
mod storage;
mod watcher;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

// [ID 1.2] 메인 창 Show/Hide 토글 (트레이 클릭 & 글로벌 단축키 공용)
// -> 창을 닫지 않고 숨김 유지하여 0.05초 체감 호출 달성 + 숨길 때 OS 절전 훅 호출
pub fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);

    if visible && focused {
        let _ = window.hide();
        platform::current().on_hide_to_tray();
    } else {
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
            // [ID 3.9 / 5.4] 실시간 감시 & 보드 내 검색 인덱스 상태 등록
            app.manage(search::SearchIndexState::new());
            app.manage(watcher::DirWatcherState::new(app.handle().clone()));
            setup_tray(app)?;
            setup_default_hotkey(app);
            Ok(())
        })
        // [ID 1.1] X 버튼 닫기 시 프로세스 종료 대신 트레이 숨김 전환 -> 재호출 속도 0.05초 유지
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                platform::current().on_hide_to_tray();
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
