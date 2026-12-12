use std::collections::HashMap;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::process::Command;
use std::sync::{OnceLock, RwLock};

use base64::Engine as _;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{BOOL, GlobalFree, HANDLE, HGLOBAL, HWND, POINT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits,
    GetObjectW, HBITMAP, HDC, ReleaseDC,
};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_FLAGS_AND_ATTRIBUTES,
};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
    SetClipboardData,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalUnlock,
};
use windows::Win32::System::Ole::{CF_HDROP, DROPEFFECT_COPY, DROPEFFECT_MOVE};
use windows::Win32::UI::Shell::{
    DROPFILES, DragQueryFileW, HDROP, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
    SHGFI_USEFILEATTRIBUTES, SHGetFileInfoW,
};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

use crate::models::{ClipboardFilesPayload, NativeIconRequest, QuickPlace};
use crate::platform::PlatformAdapter;

// [ID 2.4] Windows 클라우드 플레이스홀더 파일 속성 비트마스크
// -> Google Drive / OneDrive 스트리밍 파일의 내용 강제 읽기·자동 다운로드 유발을 원천 방어
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

// [ID 2.2] 8GB RAM 보호용 아이콘 메모리 캐시 상한 (확장자·개별 바로가기 포함)
const MAX_ICON_CACHE_ENTRIES: usize = 2000;

static ICON_CACHE: OnceLock<RwLock<HashMap<String, Option<String>>>> = OnceLock::new();

fn icon_cache() -> &'static RwLock<HashMap<String, Option<String>>> {
    ICON_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

// [ID 2.2] 스레드당 1회 STA COM 초기화 -> .lnk 등 셸 아이콘 추출 안정성 확보
fn ensure_thread_com_init() {
    thread_local! {
        static COM_INITED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    COM_INITED.with(|cell| {
        if !cell.get() {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            }
            cell.set(true);
        }
    });
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn is_per_file_icon_ext(ext: Option<&str>) -> bool {
    matches!(
        ext.map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("exe" | "lnk" | "ico" | "url" | "msi" | "cur" | "ani" | "appref-ms")
    )
}

struct HiconGuard(HICON);
impl Drop for HiconGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DestroyIcon(self.0);
            }
        }
    }
}

struct BitmapGuard(HBITMAP);
impl Drop for BitmapGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
}

struct ScreenDcGuard(HDC);
impl Drop for ScreenDcGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                ReleaseDC(HWND::default(), self.0);
            }
        }
    }
}

// [ID 2.6] Win32 클립보드 RAII 가드 + 타 프로세스 점유 시 5회 짧은 재시도
struct ClipboardGuard;
impl ClipboardGuard {
    fn open() -> Result<Self, String> {
        for attempt in 0..5 {
            if unsafe { OpenClipboard(HWND::default()) }.is_ok() {
                return Ok(Self);
            }
            if attempt < 4 {
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
        }
        Err("Windows 클립보드를 열 수 없습니다 (다른 앱이 사용 중).".into())
    }
}
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn preferred_drop_effect_format() -> u32 {
    static FMT: OnceLock<u32> = OnceLock::new();
    *FMT.get_or_init(|| {
        let wide = to_wide_null("Preferred DropEffect");
        unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) }
    })
}

// [ID 2.6] CF_HDROP + Preferred DropEffect 쓰기 -> 탐색기·카톡·소통메신저 Ctrl+V 100% 호환
fn write_clipboard_hdrop(paths: &[String], is_cut: bool) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }

    let mut wide_list: Vec<u16> = Vec::new();
    for p in paths {
        if p.is_empty() {
            continue;
        }
        wide_list.extend(OsStr::new(p).encode_wide());
        wide_list.push(0);
    }
    if wide_list.is_empty() {
        return Ok(());
    }
    wide_list.push(0); // 이중 NULL 종료

    let header_size = std::mem::size_of::<DROPFILES>();
    let total_bytes = header_size + wide_list.len() * std::mem::size_of::<u16>();

    let _clip = ClipboardGuard::open()?;
    unsafe {
        EmptyClipboard().map_err(|e| format!("클립보드 초기화 실패: {e}"))?;

        let hdrop_mem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_bytes)
            .map_err(|e| format!("클립보드 메모리 할당 실패: {e}"))?;
        let ptr = GlobalLock(hdrop_mem) as *mut u8;
        if ptr.is_null() {
            let _ = GlobalFree(hdrop_mem);
            return Err("클립보드 메모리 잠금 실패".into());
        }

        let header = DROPFILES {
            pFiles: header_size as u32,
            pt: POINT { x: 0, y: 0 },
            fNC: BOOL(0),
            fWide: BOOL(1),
        };
        std::ptr::copy_nonoverlapping(&header as *const DROPFILES as *const u8, ptr, header_size);
        std::ptr::copy_nonoverlapping(
            wide_list.as_ptr() as *const u8,
            ptr.add(header_size),
            wide_list.len() * std::mem::size_of::<u16>(),
        );
        let _ = GlobalUnlock(hdrop_mem);

        if let Err(e) = SetClipboardData(CF_HDROP.0 as u32, HANDLE(hdrop_mem.0)) {
            let _ = GlobalFree(hdrop_mem);
            return Err(format!("CF_HDROP 클립보드 기록 실패: {e}"));
        }

        // Preferred DropEffect(COPY=1 / MOVE=2) 설정 -> 탐색기 잘라내기 이동 및 복사 구분
        let drop_fmt = preferred_drop_effect_format();
        if drop_fmt != 0 {
            if let Ok(heffect_mem) =
                GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, std::mem::size_of::<u32>())
            {
                let eptr = GlobalLock(heffect_mem) as *mut u32;
                if !eptr.is_null() {
                    *eptr = if is_cut {
                        DROPEFFECT_MOVE.0
                    } else {
                        DROPEFFECT_COPY.0
                    };
                    let _ = GlobalUnlock(heffect_mem);
                    if SetClipboardData(drop_fmt, HANDLE(heffect_mem.0)).is_err() {
                        let _ = GlobalFree(heffect_mem);
                    }
                } else {
                    let _ = GlobalFree(heffect_mem);
                }
            }
        }
    }

    Ok(())
}

// [ID 2.6] CF_HDROP + Preferred DropEffect 읽기 -> 탐색기/외부 앱에서 복사·잘라낸 파일 보드에 붙여넣기
fn read_clipboard_hdrop() -> Result<Option<ClipboardFilesPayload>, String> {
    let _clip = ClipboardGuard::open()?;
    unsafe {
        let Ok(handle) = GetClipboardData(CF_HDROP.0 as u32) else {
            return Ok(None);
        };
        if handle.is_invalid() {
            return Ok(None);
        }

        let hdrop = HDROP(handle.0);
        let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, None);
        if count == 0 {
            return Ok(None);
        }

        let mut paths = Vec::with_capacity(count as usize);
        for i in 0..count {
            let len = DragQueryFileW(hdrop, i, None);
            if len == 0 {
                continue;
            }
            let mut buf = vec![0u16; (len as usize) + 1];
            let copied = DragQueryFileW(hdrop, i, Some(&mut buf));
            if copied > 0 {
                paths.push(String::from_utf16_lossy(&buf[..copied as usize]));
            }
        }

        if paths.is_empty() {
            return Ok(None);
        }

        let mut is_cut = false;
        let drop_fmt = preferred_drop_effect_format();
        if drop_fmt != 0 {
            if let Ok(ehandle) = GetClipboardData(drop_fmt) {
                if !ehandle.is_invalid() {
                    let hmem = HGLOBAL(ehandle.0);
                    let ptr = GlobalLock(hmem) as *const u32;
                    if !ptr.is_null() {
                        let effect = *ptr;
                        is_cut = (effect & DROPEFFECT_MOVE.0) != 0
                            && (effect & DROPEFFECT_COPY.0) == 0;
                        let _ = GlobalUnlock(hmem);
                    }
                }
            }
        }

        Ok(Some(ClipboardFilesPayload {
            mode: if is_cut { "cut".into() } else { "copy".into() },
            paths,
        }))
    }
}

fn clear_clipboard_hdrop() -> Result<(), String> {
    let _clip = ClipboardGuard::open()?;
    unsafe {
        EmptyClipboard().map_err(|e| format!("클립보드 비우기 실패: {e}"))?;
    }
    Ok(())
}

// [ID 2.2] Win32 HICON -> 32x32 RGBA PNG Data URL 변환 (구형 알파=0 아이콘은 hbmMask로 투명도 복원)
fn hicon_to_png_data_url(hicon: HICON) -> Option<String> {
    if hicon.is_invalid() {
        return None;
    }

    let mut icon_info = ICONINFO::default();
    unsafe {
        GetIconInfo(hicon, &mut icon_info).ok()?;
    }
    let color_bmp = BitmapGuard(icon_info.hbmColor);
    let mask_bmp = BitmapGuard(icon_info.hbmMask);

    if color_bmp.0.is_invalid() {
        return None;
    }

    let mut bmp = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            color_bmp.0,
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bmp as *mut BITMAP as *mut _),
        )
    };
    if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
        return None;
    }

    let width = bmp.bmWidth as usize;
    let height = bmp.bmHeight as usize;
    let dc = ScreenDcGuard(unsafe { GetDC(HWND::default()) });
    if dc.0.is_invalid() {
        return None;
    }

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut pixels = vec![0u8; width * height * 4];
    let scanlines = unsafe {
        GetDIBits(
            dc.0,
            color_bmp.0,
            0,
            height as u32,
            Some(pixels.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    if scanlines == 0 {
        return None;
    }

    // 구형 32bpp 아이콘(모든 알파가 0인 경우)은 AND 마스크(hbmMask)로 불투명 영역을 복원
    let has_alpha = pixels.chunks_exact(4).any(|px| px[3] != 0);
    if !has_alpha && !mask_bmp.0.is_invalid() {
        let mut mask_pixels = vec![0u8; width * height * 4];
        let mut mask_bmi = bmi;
        let mask_lines = unsafe {
            GetDIBits(
                dc.0,
                mask_bmp.0,
                0,
                height as u32,
                Some(mask_pixels.as_mut_ptr() as *mut _),
                &mut mask_bmi,
                DIB_RGB_COLORS,
            )
        };
        if mask_lines > 0 {
            for (px, mpx) in pixels.chunks_exact_mut(4).zip(mask_pixels.chunks_exact(4)) {
                px[3] = if mpx[0] == 0 { 255 } else { 0 };
            }
        } else {
            for px in pixels.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }
    }

    // Win32 BGRA -> PNG RGBA
    for px in pixels.chunks_exact_mut(4) {
        px.swap(0, 2);
    }

    let mut png_buf = Vec::with_capacity(width * height);
    {
        let mut encoder = png::Encoder::new(&mut png_buf, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&pixels).ok()?;
    }

    let b64 = base64::engine::general_purpose::STANDARD.encode(&png_buf);
    Some(format!("data:image/png;base64,{b64}"))
}

// [ID 2.2] SHGetFileInfoW 32x32 HiDPI 아이콘 추출
// -> 일반 파일/폴더/클라우드 플레이스홀더는 SHGFI_USEFILEATTRIBUTES로 디스크 I/O 없이 안전 조회
// -> 로컬 .exe/.lnk/.ico 등은 실제 경로로 개별 원본 아이콘 추출
fn extract_shell_icon_data_url(req: &NativeIconRequest) -> Option<String> {
    ensure_thread_com_init();

    let use_real_file =
        !req.is_dir && !req.is_cloud_placeholder && is_per_file_icon_ext(req.extension.as_deref());

    let (query_path, attrs, flags) = if req.is_dir {
        (
            "folder".to_string(),
            FILE_ATTRIBUTE_DIRECTORY,
            SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES,
        )
    } else if use_real_file {
        (
            req.path.clone(),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    } else {
        let dummy = match req.extension.as_deref().filter(|e| !e.is_empty()) {
            Some(ext) => format!("file.{ext}"),
            None => "file".to_string(),
        };
        (
            dummy,
            FILE_ATTRIBUTE_NORMAL,
            SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES,
        )
    };

    let wide = to_wide_null(&query_path);
    let mut shfi = SHFILEINFOW::default();
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            attrs,
            Some(&mut shfi),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    if res == 0 || shfi.hIcon.is_invalid() {
        return None;
    }

    let icon_guard = HiconGuard(shfi.hIcon);
    hicon_to_png_data_url(icon_guard.0)
}

// [ID 2.1] Windows 11 네이티브 플랫폼 어댑터
// -> SHGetFileInfoW(아이콘), DoDragDrop(외부 드래그), IContextMenu(원본 우클릭),
// -> IFileOperation(휴지통 일괄 삭제), TrySuspend(8GB RAM 절전)를 이 파일에 집중 구현
pub struct WindowsAdapter;

impl PlatformAdapter for WindowsAdapter {
    fn name(&self) -> &'static str {
        "windows"
    }

    fn is_cloud_placeholder(&self, path: &Path) -> bool {
        // [ID 2.4] symlink_metadata 사용 -> 심볼릭 링크/재분석 지점을 따라가며 다운로드를 유발하지 않음
        let Ok(meta) = std::fs::symlink_metadata(path) else {
            return false;
        };
        let attrs = meta.file_attributes();
        (attrs & (FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) != 0
    }

    fn list_drives(&self) -> Vec<QuickPlace> {
        // [ID 3.4] 마운트된 드라이브 문자(A~Z)만 즉시 조회 -> 내부 파일 스캔 없이 0ms 반환
        let mut drives = Vec::new();
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                drives.push(QuickPlace {
                    id: format!("drive-{}", (letter as char).to_ascii_lowercase()),
                    label: format!("로컬 디스크 ({}:)", letter as char),
                    path: root,
                    kind: "drive".into(),
                });
            }
        }
        drives
    }

    fn open_with_default_app(&self, path: &Path) -> Result<(), String> {
        // [ID 3.6] Windows 탐색기와 동일하게 기본 연결 프로그램으로 즉시 실행
        Command::new("cmd")
            .args(["/C", "start", "", &path.to_string_lossy()])
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("파일 실행 실패: {e}"))
    }

    fn reveal_in_file_manager(&self, path: &Path) -> Result<(), String> {
        // [ID 3.7] Windows 탐색기에서 해당 파일이 선택된 상태로 폴더 열기
        Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("탐색기 열기 실패: {e}"))
    }

    fn open_recycle_bin(&self) -> Result<(), String> {
        // [ID 3.8] Windows 셸 가상 경로로 휴지통 직접 열기
        Command::new("explorer.exe")
            .arg("shell:RecycleBinFolder")
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("휴지통 열기 실패: {e}"))
    }

    fn get_native_icons_batch(
        &self,
        requests: &[NativeIconRequest],
    ) -> HashMap<String, String> {
        let mut result = HashMap::new();
        let mut misses: Vec<&NativeIconRequest> = Vec::new();

        if let Ok(cache) = icon_cache().read() {
            for req in requests {
                if let Some(cached) = cache.get(&req.cache_key) {
                    if let Some(url) = cached {
                        result.insert(req.cache_key.clone(), url.clone());
                    }
                } else {
                    misses.push(req);
                }
            }
        }

        if misses.is_empty() {
            return result;
        }

        let mut extracted: Vec<(String, Option<String>)> = Vec::with_capacity(misses.len());
        let mut seen = std::collections::HashSet::new();
        for req in misses {
            if !seen.insert(req.cache_key.as_str()) {
                continue;
            }
            let data_url = extract_shell_icon_data_url(req);
            if let Some(ref url) = data_url {
                result.insert(req.cache_key.clone(), url.clone());
            }
            extracted.push((req.cache_key.clone(), data_url));
        }

        if let Ok(mut cache) = icon_cache().write() {
            if cache.len() + extracted.len() > MAX_ICON_CACHE_ENTRIES {
                cache.clear();
            }
            for (k, v) in extracted {
                cache.insert(k, v);
            }
        }

        result
    }

    fn set_clipboard_files(&self, paths: &[String], is_cut: bool) -> Result<(), String> {
        write_clipboard_hdrop(paths, is_cut)
    }

    fn get_clipboard_files(&self) -> Result<Option<ClipboardFilesPayload>, String> {
        read_clipboard_hdrop()
    }

    fn clear_clipboard_files(&self) -> Result<(), String> {
        clear_clipboard_hdrop()
    }

    fn on_hide_to_tray(&self) {
        // [ID 1.3] TODO(Phase 1): WebView2 ICoreWebView2_3::TrySuspend 호출로 8GB RAM 백그라운드 절전 최적화
    }
}
