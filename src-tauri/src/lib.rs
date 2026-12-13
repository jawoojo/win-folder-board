mod commands;
mod fs_ops;
mod models;
mod platform;
mod search;
mod storage;
mod watcher;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow, Window,
    WindowEvent,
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

// [ID 1.5] 메인 창 위치·크기 영속 추적기 (디바운스 저장 + 초기 setup 이벤트 무시 가드)
#[derive(Default)]
struct WindowBoundsInner {
    ready: bool,
    latest: Option<storage::WindowBounds>,
    save_scheduled: bool,
}

pub struct WindowBoundsState(Arc<Mutex<WindowBoundsInner>>);

impl WindowBoundsState {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(WindowBoundsInner::default())))
    }

    fn set_ready_with(&self, initial: Option<storage::WindowBounds>) {
        if let Ok(mut guard) = self.0.lock() {
            guard.latest = initial;
            guard.ready = true;
        }
    }

    fn record_window(&self, window: &Window) {
        if window.label() != "main" {
            return;
        }
        if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
            return;
        }

        let maximized = window.is_maximized().unwrap_or(false);
        let should_spawn = {
            let Ok(mut guard) = self.0.lock() else {
                return;
            };
            if !guard.ready {
                return;
            }

            if maximized {
                if let Some(ref mut prev) = guard.latest {
                    prev.maximized = true;
                } else if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
                    guard.latest = Some(storage::WindowBounds {
                        x: pos.x,
                        y: pos.y,
                        width: size.width,
                        height: size.height,
                        maximized: true,
                    });
                }
            } else {
                let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
                    return;
                };
                // Windows 최소화 전환 시 발생하는 -32000 좌표·극소 크기 오염 방지
                if size.width < 400 || size.height < 300 || pos.x <= -16000 || pos.y <= -16000 {
                    return;
                }
                guard.latest = Some(storage::WindowBounds {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    maximized: false,
                });
            }

            if guard.save_scheduled {
                false
            } else {
                guard.save_scheduled = true;
                true
            }
        };

        if should_spawn {
            let shared = Arc::clone(&self.0);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                let snapshot = {
                    let Ok(mut guard) = shared.lock() else {
                        return;
                    };
                    guard.save_scheduled = false;
                    guard.latest.clone()
                };
                if let Some(bounds) = snapshot {
                    let _ = storage::save_window_bounds(&bounds);
                }
            });
        }
    }

    fn flush_now(&self) {
        let snapshot = self
            .0
            .lock()
            .ok()
            .and_then(|g| if g.ready { g.latest.clone() } else { None });
        if let Some(bounds) = snapshot {
            let _ = storage::save_window_bounds(&bounds);
        }
    }
}

// [ID 1.5] 시작 시 작업표시줄 제외 work_area 기준 자동 보정 및 이전 창 위치·크기 복원
// -> FHD + 125%/150% DPI 배율에서도 하단이 작업표시줄에 잘리지 않도록 외곽 프레임까지 포함해 클램프
fn apply_initial_window_bounds(window: &WebviewWindow, tracker: &WindowBoundsState) {
    let fallback_monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    let Some(default_monitor) = fallback_monitor else {
        tracker.set_ready_with(None);
        return;
    };

    let cur_inner = window.inner_size().unwrap_or(PhysicalSize::new(1160, 700));
    let cur_outer = window.outer_size().unwrap_or(cur_inner);
    let frame_w = cur_outer.width.saturating_sub(cur_inner.width);
    let frame_h = cur_outer.height.saturating_sub(cur_inner.height);

    let find_best_monitor = |bounds: &storage::WindowBounds| -> Option<Monitor> {
        let monitors = window.available_monitors().ok()?;
        let cx = bounds.x + (bounds.width as i32 / 2);
        let cy = bounds.y + (bounds.height as i32 / 2);
        for m in monitors {
            let wa = m.work_area();
            let left = wa.position.x;
            let top = wa.position.y;
            let right = left + wa.size.width as i32;
            let bottom = top + wa.size.height as i32;
            if cx >= left && cx <= right && cy >= top && cy <= bottom {
                return Some(m);
            }
        }
        None
    };

    if let Some(saved) = storage::load_window_bounds() {
        let matched = find_best_monitor(&saved);
        let on_known_monitor = matched.is_some();
        let target_monitor = matched.unwrap_or(default_monitor);
        let wa = target_monitor.work_area();
        let scale = target_monitor.scale_factor();

        let min_w = (720.0 * scale).round() as u32;
        let min_h = (480.0 * scale).round() as u32;
        let max_inner_w = wa.size.width.saturating_sub(frame_w).max(400);
        let max_inner_h = wa.size.height.saturating_sub(frame_h).max(300);

        let inner_w = saved.width.clamp(min_w.min(max_inner_w), max_inner_w);
        let inner_h = saved.height.clamp(min_h.min(max_inner_h), max_inner_h);
        let outer_w = inner_w + frame_w;
        let outer_h = inner_h + frame_h;

        let (x, y) = if on_known_monitor {
            let max_x = (wa.position.x + wa.size.width as i32 - outer_w as i32).max(wa.position.x);
            let max_y = (wa.position.y + wa.size.height as i32 - outer_h as i32).max(wa.position.y);
            (
                saved.x.clamp(wa.position.x, max_x),
                saved.y.clamp(wa.position.y, max_y),
            )
        } else {
            let cx = wa.position.x + ((wa.size.width as i32 - outer_w as i32) / 2).max(0);
            let cy = wa.position.y + ((wa.size.height as i32 - outer_h as i32) / 2).max(0);
            (cx, cy)
        };

        let _ = window.set_size(PhysicalSize::new(inner_w, inner_h));
        let _ = window.set_position(PhysicalPosition::new(x, y));
        if saved.maximized {
            let _ = window.maximize();
        }

        tracker.set_ready_with(Some(storage::WindowBounds {
            x,
            y,
            width: inner_w,
            height: inner_h,
            maximized: saved.maximized,
        }));
        return;
    }

    // 최초 실행: work_area의 가로 90% · 세로 86% 이내로 제한하고 작업표시줄 위쪽 중앙 배치
    let wa = default_monitor.work_area();
    let scale = default_monitor.scale_factor();
    let min_w = (720.0 * scale).round() as u32;
    let min_h = (480.0 * scale).round() as u32;

    let max_init_inner_w = ((wa.size.width as f64 * 0.90).round() as u32)
        .saturating_sub(frame_w)
        .max(400);
    let max_init_inner_h = ((wa.size.height as f64 * 0.86).round() as u32)
        .saturating_sub(frame_h)
        .max(300);

    let inner_w = cur_inner
        .width
        .min(max_init_inner_w)
        .max(min_w.min(max_init_inner_w));
    let inner_h = cur_inner
        .height
        .min(max_init_inner_h)
        .max(min_h.min(max_init_inner_h));
    let outer_w = inner_w + frame_w;
    let outer_h = inner_h + frame_h;

    let cx = wa.position.x + ((wa.size.width as i32 - outer_w as i32) / 2).max(0);
    let cy = wa.position.y + ((wa.size.height as i32 - outer_h as i32) / 2).max(0);

    let _ = window.set_size(PhysicalSize::new(inner_w, inner_h));
    let _ = window.set_position(PhysicalPosition::new(cx, cy));

    tracker.set_ready_with(Some(storage::WindowBounds {
        x: cx,
        y: cy,
        width: inner_w,
        height: inner_h,
        maximized: false,
    }));
}

// [ID 1.2] 메인 창 깨우기 공용 헬퍼 (글로벌 단축키 · 트레이 · 중복 실행 차단 복귀 공용)
pub fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let suspend_enabled = app
        .try_state::<TraySuspendState>()
        .map(|s| s.is_enabled())
        .unwrap_or(false);

    if suspend_enabled {
        platform::resume_webview(&window);
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    // [ID 5.4] 단축키·트레이·아이콘 재실행으로 보드를 불러올 때 검색창 자동 포커스 이벤트 전송
    let _ = window.emit("board-summoned", ());
}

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
        if let Some(tracker) = app.try_state::<WindowBoundsState>() {
            tracker.flush_now();
        }
        if let Some(search_idx) = app.try_state::<search::SearchIndexState>() {
            search_idx.flush_cache_to_disk_async();
        }
        let _ = window.hide();
        if suspend_enabled {
            platform::suspend_webview(&window);
        }
    } else {
        show_main_window(app);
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
            "quit" => {
                if let Some(tracker) = app.try_state::<WindowBoundsState>() {
                    tracker.flush_now();
                }
                if let Some(search_idx) = app.try_state::<search::SearchIndexState>() {
                    search_idx.flush_cache_to_disk();
                }
                app.exit(0);
            }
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
        // [ID 1.6] 중복 실행 방지(최우선 등록) -> 이미 트레이에 상주 중이면 새 프로세스 대신 기존 창을 즉시 호출
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            // [ID 1.2 / 1.3 / 1.5 / 3.9 / 5.4] 런타임 절전·단축키·창 크기 추적 및 감시·검색 인덱스 등록
            app.manage(TraySuspendState::new(false));
            app.manage(GlobalHotkeyState(Mutex::new("Alt+Space".into())));
            app.manage(WindowBoundsState::new());
            app.manage(search::SearchIndexState::new());
            app.manage(watcher::DirWatcherState::new(app.handle().clone()));
            if let Some(main_win) = app.get_webview_window("main") {
                let tracker = app.state::<WindowBoundsState>();
                apply_initial_window_bounds(&main_win, &tracker);
            }
            setup_tray(app)?;
            setup_default_hotkey(app);
            Ok(())
        })
        // [ID 1.1 / 1.5] X 버튼 닫기 시 트레이 숨김 + 창 이동·리사이즈 위치 기억
        .on_window_event(|window, event| match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                if let Some(tracker) = window.app_handle().try_state::<WindowBoundsState>() {
                    tracker.record_window(window);
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if let Some(tracker) = window.app_handle().try_state::<WindowBoundsState>() {
                    tracker.flush_now();
                }
                if let Some(search_idx) = window.app_handle().try_state::<search::SearchIndexState>() {
                    search_idx.flush_cache_to_disk_async();
                }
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
            _ => {}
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
