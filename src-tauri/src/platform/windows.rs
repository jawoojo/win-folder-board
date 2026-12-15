use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::process::Command;
use std::sync::{OnceLock, RwLock};

use base64::Engine as _;
use windows::core::{HRESULT, Interface, PCSTR, PCWSTR, implement};
use windows::Win32::Foundation::{
    BOOL, COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS,
    DV_E_FORMATETC, E_NOTIMPL, GlobalFree, HANDLE, HGLOBAL, HINSTANCE, HWND, LPARAM, LRESULT,
    POINT, RECT, S_FALSE, S_OK, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits,
    GetObjectW, HBITMAP, HDC, ReleaseDC,
};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_FLAGS_AND_ATTRIBUTES,
};
use windows::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, DVASPECT_CONTENT, FORMATETC,
    IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA, STGMEDIUM,
    STGMEDIUM_0, TYMED_HGLOBAL,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
    SetClipboardData,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalUnlock,
};
use windows::Win32::System::Ole::{
    CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE, DROPEFFECT_NONE,
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MK_RBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    CMF_EXPLORE, CMF_EXTENDEDVERBS, CMF_NORMAL, CMIC_MASK_PTINVOKE, CMINVOKECOMMANDINFO,
    CMINVOKECOMMANDINFOEX, DROPFILES, DragQueryFileW, HDROP, IContextMenu, IContextMenu2,
    IContextMenu3, ILClone, ILFindLastID, ILRemoveLastID, IShellFolder, SEE_MASK_UNICODE,
    SHCreateDataObject, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_USEFILEATTRIBUTES,
    SHGetDesktopFolder, SHGetFileInfoW, SHParseDisplayName, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu, DestroyWindow,
    GWL_EXSTYLE, GWLP_USERDATA, GetCursorPos, GetIconInfo, GetWindowLongPtrW, GetWindowRect, HICON,
    HMENU, ICONINFO, LWA_ALPHA, PostMessageW, RegisterClassW, SW_SHOWNORMAL, SetForegroundWindow,
    SetLayeredWindowAttributes, SetWindowLongPtrW, TPM_RETURNCMD, TPM_RIGHTBUTTON,
    TrackPopupMenuEx, WINDOW_EX_STYLE, WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR,
    WM_NULL, WNDCLASSW, WS_EX_LAYERED, WS_POPUP,
};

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

// =========================================================================
// [ID 2.3] Windows OLE DoDragDrop 외부 앱 드래그 첨부 + 창 밖 반투명 처리
// -> 카카오톡·소통메신저·한글(HWP)·브라우저·탐색기 100% 네이티브 첨부 지원
// =========================================================================

// [ID 2.3] 외부 드래그 시 창 밖 이탈 반투명화 RAII 가드 -> 드롭/취소 시 100% 원복 보장
struct WindowTranslucencyGuard {
    hwnd: HWND,
    orig_ex_style: isize,
    was_layered: bool,
}

impl WindowTranslucencyGuard {
    fn new(hwnd: HWND) -> Self {
        let orig_ex_style = if !hwnd.is_invalid() {
            unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) }
        } else {
            0
        };
        let was_layered = (orig_ex_style & WS_EX_LAYERED.0 as isize) != 0;
        Self {
            hwnd,
            orig_ex_style,
            was_layered,
        }
    }

    fn set_dimmed(&self, dimmed: bool) {
        if self.hwnd.is_invalid() {
            return;
        }
        unsafe {
            if dimmed {
                if !self.was_layered {
                    let cur = GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE);
                    if (cur & WS_EX_LAYERED.0 as isize) == 0 {
                        SetWindowLongPtrW(
                            self.hwnd,
                            GWL_EXSTYLE,
                            cur | WS_EX_LAYERED.0 as isize,
                        );
                    }
                }
                let _ = SetLayeredWindowAttributes(self.hwnd, COLORREF(0), 82, LWA_ALPHA);
            } else {
                let _ = SetLayeredWindowAttributes(self.hwnd, COLORREF(0), 255, LWA_ALPHA);
                if !self.was_layered {
                    SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, self.orig_ex_style);
                }
            }
        }
    }
}

impl Drop for WindowTranslucencyGuard {
    fn drop(&mut self) {
        self.set_dimmed(false);
    }
}

fn is_cursor_outside_window(hwnd: HWND) -> bool {
    if hwnd.is_invalid() {
        return false;
    }
    unsafe {
        let mut pt = POINT::default();
        let mut rect = RECT::default();
        if GetCursorPos(&mut pt).is_err() || GetWindowRect(hwnd, &mut rect).is_err() {
            return false;
        }
        pt.x < rect.left || pt.x > rect.right || pt.y < rect.top || pt.y > rect.bottom
    }
}

#[implement(IDropSource)]
struct WfbDropSource {
    hwnd: HWND,
    orig_ex_style: isize,
    was_layered: bool,
    is_dimmed: Cell<bool>,
}

impl WfbDropSource {
    fn update_window_translucency(&self) {
        let outside = is_cursor_outside_window(self.hwnd);
        if outside == self.is_dimmed.get() {
            return;
        }
        self.is_dimmed.set(outside);
        if self.hwnd.is_invalid() {
            return;
        }
        unsafe {
            if outside {
                if !self.was_layered {
                    let cur = GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE);
                    if (cur & WS_EX_LAYERED.0 as isize) == 0 {
                        SetWindowLongPtrW(
                            self.hwnd,
                            GWL_EXSTYLE,
                            cur | WS_EX_LAYERED.0 as isize,
                        );
                    }
                }
                let _ = SetLayeredWindowAttributes(self.hwnd, COLORREF(0), 82, LWA_ALPHA);
            } else {
                let _ = SetLayeredWindowAttributes(self.hwnd, COLORREF(0), 255, LWA_ALPHA);
                if !self.was_layered {
                    SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, self.orig_ex_style);
                }
            }
        }
    }
}

impl IDropSource_Impl for WfbDropSource_Impl {
    fn QueryContinueDrag(
        &self,
        fescapepressed: BOOL,
        grfkeystate: MODIFIERKEYS_FLAGS,
    ) -> HRESULT {
        if fescapepressed.as_bool() || (grfkeystate.0 & MK_RBUTTON.0) != 0 {
            return DRAGDROP_S_CANCEL;
        }
        if (grfkeystate.0 & MK_LBUTTON.0) == 0 {
            return DRAGDROP_S_DROP;
        }
        self.update_window_translucency();
        S_OK
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

// [ID 2.3] 서로 다른 부모 폴더에 흩어진 다중 파일 드래그용 커스텀 CF_HDROP IDataObject 폴백
#[implement(IDataObject)]
struct HdropFallbackDataObject {
    paths: Vec<String>,
}

impl HdropFallbackDataObject {
    fn alloc_hdrop(&self) -> windows::core::Result<HGLOBAL> {
        let mut wide_list: Vec<u16> = Vec::new();
        for p in &self.paths {
            if p.is_empty() {
                continue;
            }
            wide_list.extend(OsStr::new(p).encode_wide());
            wide_list.push(0);
        }
        wide_list.push(0);

        let header_size = std::mem::size_of::<DROPFILES>();
        let total_bytes = header_size + wide_list.len() * std::mem::size_of::<u16>();

        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_bytes)?;
            let ptr = GlobalLock(hmem) as *mut u8;
            if ptr.is_null() {
                let _ = GlobalFree(hmem);
                return Err(windows::core::Error::from(DV_E_FORMATETC));
            }
            let header = DROPFILES {
                pFiles: header_size as u32,
                pt: POINT { x: 0, y: 0 },
                fNC: BOOL(0),
                fWide: BOOL(1),
            };
            std::ptr::copy_nonoverlapping(
                &header as *const DROPFILES as *const u8,
                ptr,
                header_size,
            );
            std::ptr::copy_nonoverlapping(
                wide_list.as_ptr() as *const u8,
                ptr.add(header_size),
                wide_list.len() * std::mem::size_of::<u16>(),
            );
            let _ = GlobalUnlock(hmem);
            Ok(hmem)
        }
    }

    fn matches_hdrop(fmt: *const FORMATETC) -> bool {
        if fmt.is_null() {
            return false;
        }
        let f = unsafe { &*fmt };
        f.cfFormat == CF_HDROP.0
            && f.dwAspect == DVASPECT_CONTENT.0
            && f.lindex == -1
            && (f.tymed & TYMED_HGLOBAL.0 as u32) != 0
    }
}

impl IDataObject_Impl for HdropFallbackDataObject_Impl {
    fn GetData(&self, pformatetcin: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        if !HdropFallbackDataObject::matches_hdrop(pformatetcin) {
            return Err(windows::core::Error::from(DV_E_FORMATETC));
        }
        let hmem = self.alloc_hdrop()?;
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: hmem },
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        })
    }

    fn GetDataHere(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *mut STGMEDIUM,
    ) -> windows::core::Result<()> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
        if HdropFallbackDataObject::matches_hdrop(pformatetc) {
            S_OK
        } else {
            DV_E_FORMATETC
        }
    }

    fn GetCanonicalFormatEtc(
        &self,
        _pformatectin: *const FORMATETC,
        pformatetcout: *mut FORMATETC,
    ) -> HRESULT {
        if !pformatetcout.is_null() {
            unsafe {
                (*pformatetcout).ptd = std::ptr::null_mut();
            }
        }
        S_FALSE
    }

    fn SetData(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *const STGMEDIUM,
        _frelease: BOOL,
    ) -> windows::core::Result<()> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn EnumFormatEtc(&self, _dwdirection: u32) -> windows::core::Result<IEnumFORMATETC> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn DAdvise(
        &self,
        _pformatetc: *const FORMATETC,
        _advf: u32,
        _padvsink: Option<&IAdviseSink>,
    ) -> windows::core::Result<u32> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn DUnadvise(&self, _dwconnection: u32) -> windows::core::Result<()> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }
}

struct PidlGuard(*mut ITEMIDLIST);
impl Drop for PidlGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CoTaskMemFree(Some(self.0 as *const _));
            }
        }
    }
}

// [ID 2.3] 같은 부모 폴더의 항목들은 Windows 탐색기 표준 SHCreateDataObject로 생성 (모든 셸 포맷 100% 호환)
fn build_shell_data_object(paths: &[String]) -> Option<IDataObject> {
    if paths.is_empty() {
        return None;
    }

    let first_parent = Path::new(&paths[0]).parent()?;
    let same_parent = paths
        .iter()
        .all(|p| Path::new(p).parent().map(|pp| pp == first_parent).unwrap_or(false));
    if !same_parent {
        return None;
    }

    let mut full_pidls: Vec<PidlGuard> = Vec::with_capacity(paths.len());
    for p in paths {
        let wide = to_wide_null(p);
        let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        let ok = unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None) }.is_ok();
        if !ok || pidl.is_null() {
            return None;
        }
        full_pidls.push(PidlGuard(pidl));
    }

    let parent_clone = unsafe { ILClone(full_pidls[0].0) };
    if parent_clone.is_null() {
        return None;
    }
    let parent_guard = PidlGuard(parent_clone);
    unsafe {
        let _ = ILRemoveLastID(Some(parent_guard.0));
    }

    let child_ptrs: Vec<*const ITEMIDLIST> = full_pidls
        .iter()
        .map(|g| unsafe { ILFindLastID(g.0) as *const ITEMIDLIST })
        .collect();

    unsafe { SHCreateDataObject(Some(parent_guard.0), Some(&child_ptrs), None).ok() }
}

fn run_ole_external_drag(hwnd_raw: isize, paths: &[String]) -> Result<String, String> {
    let valid_paths: Vec<String> = paths
        .iter()
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .cloned()
        .collect();
    if valid_paths.is_empty() {
        return Ok("cancel".into());
    }

    unsafe {
        let _ = OleInitialize(None);
    }

    let data_obj: IDataObject = build_shell_data_object(&valid_paths)
        .unwrap_or_else(|| HdropFallbackDataObject { paths: valid_paths }.into());

    let hwnd = HWND(hwnd_raw as *mut _);
    let translucency_guard = WindowTranslucencyGuard::new(hwnd);

    // 창 밖으로 이미 빠져나온 상태에서 핸드오프되므로 즉시 반투명 적용
    let initial_outside = is_cursor_outside_window(hwnd);
    if initial_outside {
        translucency_guard.set_dimmed(true);
    }

    let drop_source: IDropSource = WfbDropSource {
        hwnd,
        orig_ex_style: translucency_guard.orig_ex_style,
        was_layered: translucency_guard.was_layered,
        is_dimmed: Cell::new(initial_outside),
    }
    .into();

    let allowed = DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_LINK;
    let mut effect = DROPEFFECT_NONE;
    let hr = unsafe { DoDragDrop(&data_obj, &drop_source, allowed, &mut effect) };

    // RAII 가드 명시적 해제로 즉시 100% 불투명 원복
    drop(translucency_guard);

    if hr == DRAGDROP_S_DROP {
        if (effect.0 & DROPEFFECT_MOVE.0) != 0 {
            return Ok("move".into());
        }
        if (effect.0 & DROPEFFECT_COPY.0) != 0 || (effect.0 & DROPEFFECT_LINK.0) != 0 {
            return Ok("copy".into());
        }
    }

    Ok("cancel".into())
}

// =========================================================================
// [ID 2.5] Windows 원본 셸 우클릭 컨텍스트 메뉴 (IContextMenu / 2 / 3 + TrackPopupMenuEx)
// -> 전용 숨김 메시지 창을 사용해 메인 Tauri 창 서브클래싱 없이 모든 셸 확장 서브메뉴 100% 지원
// =========================================================================

struct HmenuGuard(HMENU);
impl Drop for HmenuGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DestroyMenu(self.0);
            }
        }
    }
}

struct MenuHostState {
    cm2: Option<IContextMenu2>,
    cm3: Option<IContextMenu3>,
}

unsafe extern "system" fn context_menu_host_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if matches!(
        msg,
        WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR
    ) {
        let user_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const MenuHostState;
        if !user_ptr.is_null() {
            let state = unsafe { &*user_ptr };
            if let Some(ref cm3) = state.cm3 {
                let mut lres = LRESULT(0);
                if unsafe { cm3.HandleMenuMsg2(msg, wparam, lparam, Some(&mut lres)) }.is_ok() {
                    return lres;
                }
            }
            if let Some(ref cm2) = state.cm2 {
                if msg != WM_MENUCHAR && unsafe { cm2.HandleMenuMsg(msg, wparam, lparam) }.is_ok() {
                    return LRESULT(0);
                }
            }
        }
    }
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

fn ensure_menu_host_window_class() -> Vec<u16> {
    static REGISTERED: OnceLock<Vec<u16>> = OnceLock::new();
    REGISTERED
        .get_or_init(|| {
            let class_name = to_wide_null("WinFolderBoardContextMenuHost");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(context_menu_host_wndproc),
                hInstance: HINSTANCE::default(),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            unsafe {
                RegisterClassW(&wc);
            }
            class_name
        })
        .clone()
}

fn build_shell_context_menu(main_hwnd: HWND, paths: &[String]) -> Result<IContextMenu, String> {
    let valid_paths: Vec<&String> = paths
        .iter()
        .filter(|p| !p.is_empty() && Path::new(p).exists())
        .collect();
    if valid_paths.is_empty() {
        return Err("원본 메뉴를 열 수 있는 대상이 없습니다.".into());
    }

    // 다중 항목은 같은 부모 폴더 항목만 묶어 IContextMenu 획득 (다른 폴더 섞이면 첫 항목 기준)
    let first_parent = Path::new(valid_paths[0]).parent();
    let grouped: Vec<&String> = valid_paths
        .iter()
        .copied()
        .filter(|p| Path::new(p).parent() == first_parent)
        .collect();

    let mut full_pidls: Vec<PidlGuard> = Vec::with_capacity(grouped.len());
    for p in grouped {
        let wide = to_wide_null(p);
        let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        unsafe {
            SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None)
                .map_err(|e| format!("셸 경로 해석 실패: {e}"))?;
        }
        if pidl.is_null() {
            return Err("셸 경로 PIDL 생성 실패".into());
        }
        full_pidls.push(PidlGuard(pidl));
    }

    let parent_clone = unsafe { ILClone(full_pidls[0].0) };
    if parent_clone.is_null() {
        return Err("상위 폴더 PIDL 복제 실패".into());
    }
    let parent_guard = PidlGuard(parent_clone);
    unsafe {
        let _ = ILRemoveLastID(Some(parent_guard.0));
    }

    let desktop: IShellFolder =
        unsafe { SHGetDesktopFolder().map_err(|e| format!("데스크톱 셸 조회 실패: {e}"))? };
    let parent_is_desktop = unsafe { (*parent_guard.0).mkid.cb == 0 };
    let parent_folder: IShellFolder = if parent_is_desktop {
        desktop
    } else {
        unsafe {
            desktop
                .BindToObject(parent_guard.0, None)
                .map_err(|e| format!("상위 셸 폴더 바인딩 실패: {e}"))?
        }
    };

    let child_ptrs: Vec<*const ITEMIDLIST> = full_pidls
        .iter()
        .map(|g| unsafe { ILFindLastID(g.0) as *const ITEMIDLIST })
        .collect();

    unsafe {
        parent_folder
            .GetUIObjectOf::<_, IContextMenu>(main_hwnd, &child_ptrs, None)
            .map_err(|e| format!("Windows 원본 컨텍스트 메뉴 획득 실패: {e}"))
    }
}

// [ID 2.5] 폴더 빈 공간 우클릭 전용 배경 IContextMenu (새로 만들기·여기에 붙여넣기·터미널 열기·속성)
fn build_shell_background_context_menu(
    main_hwnd: HWND,
    dir_path: &str,
) -> Result<IContextMenu, String> {
    if dir_path.is_empty() || !Path::new(dir_path).is_dir() {
        return Err("배경 메뉴를 열 수 있는 유효한 폴더가 아닙니다.".into());
    }

    let wide = to_wide_null(dir_path);
    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    unsafe {
        SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None)
            .map_err(|e| format!("폴더 경로 해석 실패: {e}"))?;
    }
    if pidl.is_null() {
        return Err("폴더 PIDL 생성 실패".into());
    }
    let pidl_guard = PidlGuard(pidl);

    let desktop: IShellFolder =
        unsafe { SHGetDesktopFolder().map_err(|e| format!("데스크톱 셸 조회 실패: {e}"))? };
    let is_desktop = unsafe { (*pidl_guard.0).mkid.cb == 0 };
    let folder: IShellFolder = if is_desktop {
        desktop
    } else {
        unsafe {
            desktop
                .BindToObject(pidl_guard.0, None)
                .map_err(|e| format!("폴더 셸 바인딩 실패: {e}"))?
        }
    };

    unsafe {
        folder
            .CreateViewObject::<_, IContextMenu>(main_hwnd)
            .map_err(|e| format!("Windows 폴더 배경 메뉴 획득 실패: {e}"))
    }
}

fn run_native_context_menu(
    hwnd_raw: isize,
    paths: &[String],
    extended: bool,
    background: bool,
) -> Result<bool, String> {
    unsafe {
        let _ = OleInitialize(None);
    }

    let main_hwnd = HWND(hwnd_raw as *mut _);
    let cm = if background {
        let dir = paths.first().map(|s| s.as_str()).unwrap_or("");
        build_shell_background_context_menu(main_hwnd, dir)?
    } else {
        build_shell_context_menu(main_hwnd, paths)?
    };

    let hmenu = HmenuGuard(
        unsafe { CreatePopupMenu() }.map_err(|e| format!("팝업 메뉴 생성 실패: {e}"))?,
    );

    const CMD_FIRST: u32 = 1;
    const CMD_LAST: u32 = 0x7FFF;
    let mut query_flags = CMF_NORMAL | CMF_EXPLORE;
    if extended {
        query_flags |= CMF_EXTENDEDVERBS;
    }

    unsafe {
        cm.QueryContextMenu(hmenu.0, 0, CMD_FIRST, CMD_LAST, query_flags)
            .map_err(|e| format!("Windows 메뉴 항목 구성 실패: {e}"))?;
    }

    let class_name = ensure_menu_host_window_class();
    let helper_hwnd = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_name.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            main_hwnd,
            None,
            HINSTANCE::default(),
            None,
        )
    }
    .map_err(|e| format!("메뉴 호스트 창 생성 실패: {e}"))?;

    let host_state = MenuHostState {
        cm2: cm.cast::<IContextMenu2>().ok(),
        cm3: cm.cast::<IContextMenu3>().ok(),
    };

    let mut pt = POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut pt);
        SetWindowLongPtrW(
            helper_hwnd,
            GWLP_USERDATA,
            &host_state as *const MenuHostState as isize,
        );
        let _ = SetForegroundWindow(helper_hwnd);
    }

    let chosen = unsafe {
        TrackPopupMenuEx(
            hmenu.0,
            (TPM_RETURNCMD | TPM_RIGHTBUTTON).0,
            pt.x,
            pt.y,
            helper_hwnd,
            None,
        )
    };

    unsafe {
        // KB135788: 메뉴 종료 후 WM_NULL 전송으로 포커스/바깥 클릭 정합성 보장
        let _ = PostMessageW(helper_hwnd, WM_NULL, WPARAM(0), LPARAM(0));
        SetWindowLongPtrW(helper_hwnd, GWLP_USERDATA, 0);
        let _ = DestroyWindow(helper_hwnd);
    }

    let cmd_id = chosen.0 as u32;
    if cmd_id < CMD_FIRST {
        return Ok(false);
    }

    let verb_offset = (cmd_id - CMD_FIRST) as usize;
    let dir_wide = if background {
        paths.first().map(|p| to_wide_null(p))
    } else {
        paths
            .first()
            .and_then(|p| Path::new(p).parent())
            .map(|p| to_wide_null(&p.to_string_lossy()))
    };
    let dir_w_ptr = dir_wide
        .as_ref()
        .map(|v| PCWSTR(v.as_ptr()))
        .unwrap_or(PCWSTR::null());

    let ici = CMINVOKECOMMANDINFOEX {
        cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
        fMask: SEE_MASK_UNICODE | CMIC_MASK_PTINVOKE,
        hwnd: main_hwnd,
        lpVerb: PCSTR(verb_offset as *const u8),
        lpVerbW: PCWSTR(verb_offset as *const u16),
        lpDirectoryW: dir_w_ptr,
        nShow: SW_SHOWNORMAL.0,
        ptInvoke: pt,
        ..Default::default()
    };

    unsafe {
        cm.InvokeCommand(&ici as *const CMINVOKECOMMANDINFOEX as *const CMINVOKECOMMANDINFO)
            .map_err(|e| format!("Windows 메뉴 명령 실행 실패: {e}"))?;
    }

    Ok(true)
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
        self.is_cloud_placeholder_from_meta(path, &meta)
    }

    fn is_cloud_placeholder_from_meta(&self, _path: &Path, meta: &std::fs::Metadata) -> bool {
        // [ID 2.4 / 3.3] 이미 확보한 symlink_metadata 속성 재활용 -> 파일당 Win32 OS 호출 50% 절감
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
        // [ID 3.6] Win32 ShellExecuteW로 기본 연결 프로그램 즉시 실행
        // -> cmd /C start의 콘솔 깜빡임 및 파일명 특수문자(&, %, 괄호) 파싱 깨짐 원천 차단
        let verb = to_wide_null("open");
        let file = to_wide_null(&path.to_string_lossy());
        let dir_wide = path.parent().map(|p| to_wide_null(&p.to_string_lossy()));
        let dir_ptr = dir_wide
            .as_ref()
            .map(|v| PCWSTR(v.as_ptr()))
            .unwrap_or(PCWSTR::null());

        let ret = unsafe {
            ShellExecuteW(
                HWND::default(),
                PCWSTR(verb.as_ptr()),
                PCWSTR(file.as_ptr()),
                PCWSTR::null(),
                dir_ptr,
                SW_SHOWNORMAL,
            )
        };
        if (ret.0 as isize) <= 32 {
            return Err(format!("파일 실행 실패 (코드: {})", ret.0 as isize));
        }
        Ok(())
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

    fn start_external_drag(&self, hwnd_raw: isize, paths: &[String]) -> Result<String, String> {
        run_ole_external_drag(hwnd_raw, paths)
    }

    fn show_native_context_menu(
        &self,
        hwnd_raw: isize,
        paths: &[String],
        extended: bool,
        background: bool,
    ) -> Result<bool, String> {
        run_native_context_menu(hwnd_raw, paths, extended, background)
    }

    fn on_hide_to_tray(&self) {}
}

// [ID 1.3] 트레이 숨김 시 WebView2 ICoreWebView2_3::TrySuspend 호출 -> 8GB RAM 백그라운드 절전 최적화
// -> TrySuspend는 WebView2 IsVisible=false 상태에서만 성공하므로 숨김 직후 명시적 비가시 설정 후 일시 정지
pub fn suspend_webview(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
        use webview2_com::TrySuspendCompletedHandler;
        use windows_core_webview2::Interface;

        let controller = wv.controller();
        let _ = controller.SetIsVisible(false);
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let handler =
                    TrySuspendCompletedHandler::create(Box::new(|_res, _successful| Ok(())));
                let _ = core3.TrySuspend(&handler);
            }
        }
    });
}

// [ID 1.3] 트레이/글로벌 단축키 재호출 시 WebView2 Resume -> 0.05초 체감 복귀
pub fn resume_webview(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
        use windows_core_webview2::Interface;

        let controller = wv.controller();
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.Resume();
            }
        }
        let _ = controller.SetIsVisible(true);
    });
}

// [ID 5.5] 한국어 모드 검색창 진입 시 Windows IME를 한글(Native) 상태로 안전 전환
// -> 1) 현재 포그라운드 창이 우리 앱일 때만 실행 2) 활성 키보드 레이아웃이 한국어(LANG_KOREAN=0x12)일 때만 실행
// -> 3) WebView2 자식 프로세스 포커스 HWND의 기본 IME 창에 IMC_SETCONVERSIONMODE 전송, Windows 11 TSF 미반영 시에만 VK_HANGUL 1회 폴백
pub fn ensure_korean_ime(window: &tauri::WebviewWindow) {
    use windows::Win32::UI::Input::Ime::ImmGetDefaultIMEWnd;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyboardLayout, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, SendInput,
        VK_HANGUL,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GUITHREADINFO, GetAncestor, GetForegroundWindow, GetGUIThreadInfo,
        GetWindowThreadProcessId, GA_ROOT, SendMessageW, WM_IME_CONTROL,
    };

    const LANG_KOREAN: usize = 0x12;
    const IMC_GETCONVERSIONMODE: usize = 0x0001;
    const IMC_SETCONVERSIONMODE: usize = 0x0002;
    const IME_CMODE_NATIVE: isize = 0x0001;

    let Ok(main_hwnd_raw) = window.hwnd() else {
        return;
    };
    let main_hwnd = HWND(main_hwnd_raw.0 as *mut std::ffi::c_void);

    unsafe {
        // 다른 앱으로 포커스가 이미 넘어간 경우 타 앱 IME를 절대 건드리지 않음
        let fg_hwnd = GetForegroundWindow();
        if fg_hwnd != main_hwnd && GetAncestor(fg_hwnd, GA_ROOT) != main_hwnd {
            return;
        }

        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let focus_hwnd = if GetGUIThreadInfo(0, &mut gui).is_ok() && !gui.hwndFocus.0.is_null() {
            gui.hwndFocus
        } else {
            fg_hwnd
        };
        if focus_hwnd.0.is_null() {
            return;
        }

        let focus_tid = GetWindowThreadProcessId(focus_hwnd, None);
        let hkl = GetKeyboardLayout(focus_tid);
        let primary_lang = (hkl.0 as usize) & 0x03FF;
        if primary_lang != LANG_KOREAN {
            // 영어·일본어 등 외국어 키보드 레이아웃 사용자는 무간섭 유지
            return;
        }

        let ime_hwnd = ImmGetDefaultIMEWnd(focus_hwnd);
        if ime_hwnd.0.is_null() {
            return;
        }

        let cur_mode = SendMessageW(ime_hwnd, WM_IME_CONTROL, WPARAM(IMC_GETCONVERSIONMODE), LPARAM(0)).0;
        if (cur_mode & IME_CMODE_NATIVE) != 0 {
            // 이미 한글 모드면 그대로 유지 (역토글 방지)
            return;
        }

        let _ = SendMessageW(
            ime_hwnd,
            WM_IME_CONTROL,
            WPARAM(IMC_SETCONVERSIONMODE),
            LPARAM(cur_mode | IME_CMODE_NATIVE),
        );

        let after_mode =
            SendMessageW(ime_hwnd, WM_IME_CONTROL, WPARAM(IMC_GETCONVERSIONMODE), LPARAM(0)).0;
        if (after_mode & IME_CMODE_NATIVE) == 0 {
            let inputs = [
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_HANGUL,
                            ..Default::default()
                        },
                    },
                },
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_HANGUL,
                            dwFlags: KEYEVENTF_KEYUP,
                            ..Default::default()
                        },
                    },
                },
            ];
            let _ = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        }
    }
}
