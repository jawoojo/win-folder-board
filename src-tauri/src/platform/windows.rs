use std::os::windows::fs::MetadataExt;
use std::path::Path;
use std::process::Command;

use crate::models::QuickPlace;
use crate::platform::PlatformAdapter;

// [ID 2.4] Windows 클라우드 플레이스홀더 파일 속성 비트마스크
// -> Google Drive / OneDrive 스트리밍 파일의 내용 강제 읽기·자동 다운로드 유발을 원천 방어
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

// [ID 2.1] Windows 11 네이티브 플랫폼 어댑터
// -> 향후 SHGetFileInfoW(아이콘), DoDragDrop(외부 드래그), IContextMenu(원본 우클릭),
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

    fn on_hide_to_tray(&self) {
        // [ID 1.3] TODO(Phase 1): WebView2 ICoreWebView2_3::TrySuspend 호출로 8GB RAM 백그라운드 절전 최적화
    }
}
