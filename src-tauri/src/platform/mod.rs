use std::collections::HashMap;
use std::path::Path;

use crate::models::{ClipboardFilesPayload, NativeIconRequest, QuickPlace};

#[cfg(target_os = "windows")]
mod windows;

#[cfg(not(target_os = "windows"))]
mod macos;

// [ID 2.1] OS 종속 기능 어댑터 트레이트
// -> 전체 코드 80%+는 공용 코어로 두고, Win32 네이티브 기능만 platform/windows.rs에 격리하여
// -> v1은 Windows에 집중하되 추후 platform/macos.rs 확장만으로 크로스플랫폼 지원 가능하게 설계
pub trait PlatformAdapter {
    fn name(&self) -> &'static str;

    // [ID 2.4] 클라우드 플레이스홀더 감지 -> 파일 내용을 임의로 읽지 않아 강제 다운로드·프리징 차단
    fn is_cloud_placeholder(&self, path: &Path) -> bool;

    // [ID 2.4 / 3.3] 이미 읽은 Metadata에서 클라우드 플레이스홀더 즉시 판별 -> 파일당 symlink_metadata 2중 호출 제거
    fn is_cloud_placeholder_from_meta(&self, path: &Path, _meta: &std::fs::Metadata) -> bool {
        self.is_cloud_placeholder(path)
    }

    // [ID 3.4] '내 PC' 드라이브 목록 조회 (Lazy Loading: 드라이브 루트만 나열, 내부 스캔 금지)
    fn list_drives(&self) -> Vec<QuickPlace>;

    // [ID 3.6] OS 기본 연결 프로그램으로 파일·폴더 즉시 실행
    fn open_with_default_app(&self, path: &Path) -> Result<(), String>;

    // [ID 3.7] OS 탐색기(Explorer / Finder)에서 해당 항목 선택 상태로 열기
    fn reveal_in_file_manager(&self, path: &Path) -> Result<(), String>;

    // [ID 3.8] OS 휴지통 열기
    fn open_recycle_bin(&self) -> Result<(), String>;

    // [ID 2.2] 네이티브 셸 파일·폴더 아이콘 배치 조회 (Windows: SHGetFileInfoW + 메모리 캐시)
    fn get_native_icons_batch(
        &self,
        _requests: &[NativeIconRequest],
    ) -> HashMap<String, String> {
        HashMap::new()
    }

    // [ID 2.6] OS 시스템 클립보드 파일 복사·잘라내기 (Windows: CF_HDROP + Preferred DropEffect)
    fn set_clipboard_files(&self, _paths: &[String], _is_cut: bool) -> Result<(), String> {
        Ok(())
    }

    // [ID 2.6] OS 시스템 클립보드 파일 읽기 (탐색기·메신저에서 복사한 파일을 보드로 붙여넣기)
    fn get_clipboard_files(&self) -> Result<Option<ClipboardFilesPayload>, String> {
        Ok(None)
    }

    // [ID 2.6] 잘라내기 붙여넣기 완료 후 시스템 클립보드 비우기
    fn clear_clipboard_files(&self) -> Result<(), String> {
        Ok(())
    }

    // [ID 2.3] 외부 앱 네이티브 드래그 아웃 (Windows: OLE DoDragDrop + CF_HDROP + 창 밖 반투명)
    // -> 반환값: "copy" | "move" | "cancel"
    fn start_external_drag(&self, _hwnd_raw: isize, _paths: &[String]) -> Result<String, String> {
        Ok("cancel".into())
    }

    // [ID 2.5] OS 원본 우클릭 셸 메뉴 호출 (Windows: IContextMenu / IContextMenu3 + TrackPopupMenuEx)
    // -> background=true 시 폴더 배경(새로 만들기·붙여넣기·속성) 메뉴, false 시 항목 메뉴
    // -> 반환값: true = 메뉴 항목 실행됨, false = 취소됨
    fn show_native_context_menu(
        &self,
        _hwnd_raw: isize,
        _paths: &[String],
        _extended: bool,
        _background: bool,
    ) -> Result<bool, String> {
        Ok(false)
    }

    // [ID 1.3] 트레이 숨김 시 웹뷰 절전 처리 (Windows: WebView2 TrySuspend -> 모듈 레벨 suspend_webview 사용)
    #[allow(dead_code)]
    fn on_hide_to_tray(&self) {}
}

// [ID 1.3] 트레이 숨김 시 WebView2 TrySuspend 호출 (8GB RAM 백그라운드 절전)
pub fn suspend_webview(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    windows::suspend_webview(window);
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

// [ID 1.3] 창 재호출 시 WebView2 Resume 호출 (0.05초 체감 복귀)
pub fn resume_webview(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    windows::resume_webview(window);
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

// [ID 5.5] 한국어 모드 검색창 진입 시 한글 IME 자동 전환 (Windows 전용, 타 OS는 no-op)
pub fn ensure_korean_ime(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    windows::ensure_korean_ime(window);
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

// [ID 2.1] 현재 타깃 OS에 맞는 플랫폼 어댑터 반환
pub fn current() -> Box<dyn PlatformAdapter> {
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsAdapter)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Box::new(macos::MacOsAdapter)
    }
}
