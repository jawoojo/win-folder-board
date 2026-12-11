use std::path::Path;
use std::process::Command;

use crate::models::QuickPlace;
use crate::platform::PlatformAdapter;

// [ID 2.1] macOS 개발·테스트용 어댑터 (향후 macOS 정식 확장 포인트)
// -> Mac 환경에서도 UI·Flow 보드·탭·사이드바를 실시간 검증할 수 있게 최소 동작 제공
pub struct MacOsAdapter;

impl PlatformAdapter for MacOsAdapter {
    fn name(&self) -> &'static str {
        "macos"
    }

    fn is_cloud_placeholder(&self, _path: &Path) -> bool {
        false
    }

    fn list_drives(&self) -> Vec<QuickPlace> {
        // [ID 3.4] macOS 볼륨 목록(/Volumes) 지연 조회 -> Mac 테스트 환경에서도 '내 PC' 섹션 검증 가능
        let mut drives = vec![QuickPlace {
            id: "drive-root".into(),
            label: "Macintosh HD (/)".into(),
            path: "/".into(),
            kind: "drive".into(),
        }];

        if let Ok(entries) = std::fs::read_dir("/Volumes") {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name == "Macintosh HD" {
                        continue;
                    }
                    drives.push(QuickPlace {
                        id: format!("vol-{}", name.to_lowercase()),
                        label: name,
                        path: path.to_string_lossy().to_string(),
                        kind: "drive".into(),
                    });
                }
            }
        }
        drives
    }

    fn open_with_default_app(&self, path: &Path) -> Result<(), String> {
        Command::new("open")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("파일 실행 실패: {e}"))
    }

    fn reveal_in_file_manager(&self, path: &Path) -> Result<(), String> {
        Command::new("open")
            .args(["-R", &path.to_string_lossy()])
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Finder 열기 실패: {e}"))
    }

    fn open_recycle_bin(&self) -> Result<(), String> {
        if let Some(home) = dirs::home_dir() {
            let trash = home.join(".Trash");
            Command::new("open")
                .arg(trash)
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("휴지통 열기 실패: {e}"))
        } else {
            Err("홈 디렉토리를 찾을 수 없습니다.".into())
        }
    }
}
