use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

// [ID 1.5] 메인 창 위치·크기·최대화 상태 영속 스키마 (state.json과 분리해 리사이즈 저장 경합 방지)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

// [ID 7.1] 앱 전용 영속 설정 파일 경로 계산
// -> Windows: %APPDATA%\WinFolderBoard\state.json / macOS: ~/Library/Application Support/WinFolderBoard/state.json
fn state_file_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "OS 설정 디렉토리를 찾을 수 없습니다.".to_string())?;
    Ok(base.join("WinFolderBoard").join("state.json"))
}

fn window_state_file_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "OS 설정 디렉토리를 찾을 수 없습니다.".to_string())?;
    Ok(base.join("WinFolderBoard").join("window-state.json"))
}

// [ID 5.4] 검색 인덱스 디스크 캐시 경로 -> 앱 재시작 시 어제 수첩을 0.02초 만에 재활용
fn search_cache_file_path() -> Result<PathBuf, String> {
    let base = dirs::config_dir().ok_or_else(|| "OS 설정 디렉토리를 찾을 수 없습니다.".to_string())?;
    Ok(base.join("WinFolderBoard").join("search-cache.json"))
}

// [ID 7.1] 영속 상태 JSON 읽기 (최초 실행 시 None 반환)
pub fn read_state_json() -> Result<Option<String>, String> {
    let path = state_file_path()?;
    if !path.exists() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("state.json 읽기 실패: {e}"))
}

// [ID 7.1] 원자적 영속 저장 (tmp 파일 기록 후 rename -> 강제 종료·정전 시 설정 손상 방어)
pub fn write_state_json(json: &str) -> Result<(), String> {
    let path = state_file_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("설정 폴더 생성 실패: {e}"))?;
    }

    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json).map_err(|e| format!("임시 상태 파일 쓰기 실패: {e}"))?;

    // Windows에서는 대상 파일이 존재할 때 rename이 실패할 수 있어 안전하게 교체
    #[cfg(target_os = "windows")]
    if path.exists() {
        let _ = fs::remove_file(&path);
    }

    fs::rename(&tmp_path, &path).map_err(|e| format!("state.json 교체 실패: {e}"))
}

// [ID 1.5] 저장된 창 위치·크기 복원 (최초 실행 또는 손상 시 None 반환)
pub fn load_window_bounds() -> Option<WindowBounds> {
    let path = window_state_file_path().ok()?;
    if !path.exists() {
        return None;
    }
    let raw = fs::read_to_string(&path).ok()?;
    serde_json::from_str::<WindowBounds>(&raw).ok()
}

// [ID 1.5] 창 위치·크기 원자적 저장 (Windows 파일 교체 안전 분기 유지)
pub fn save_window_bounds(bounds: &WindowBounds) -> Result<(), String> {
    let path = window_state_file_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("설정 폴더 생성 실패: {e}"))?;
    }
    let json = serde_json::to_string_pretty(bounds)
        .map_err(|e| format!("window-state.json 직렬화 실패: {e}"))?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json).map_err(|e| format!("임시 창 상태 파일 쓰기 실패: {e}"))?;

    #[cfg(target_os = "windows")]
    if path.exists() {
        let _ = fs::remove_file(&path);
    }

    fs::rename(&tmp_path, &path).map_err(|e| format!("window-state.json 교체 실패: {e}"))
}

// [ID 5.4] 검색 인덱스 디스크 캐시 읽기 (최초 실행 또는 손상 시 None 반환)
pub fn read_search_cache_json() -> Option<String> {
    let path = search_cache_file_path().ok()?;
    if !path.exists() {
        return None;
    }
    fs::read_to_string(&path).ok()
}

// [ID 5.4] 검색 인덱스 디스크 캐시 원자적 저장 (Windows 파일 교체 안전 분기 유지)
pub fn write_search_cache_json(json: &str) -> Result<(), String> {
    let path = search_cache_file_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("설정 폴더 생성 실패: {e}"))?;
    }
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json).map_err(|e| format!("임시 검색 캐시 쓰기 실패: {e}"))?;

    #[cfg(target_os = "windows")]
    if path.exists() {
        let _ = fs::remove_file(&path);
    }

    fs::rename(&tmp_path, &path).map_err(|e| format!("search-cache.json 교체 실패: {e}"))
}

// [ID 7.2] 14일 유예 Mark-and-Sweep GC용 경로 존재 여부 일괄 검사
// -> 외장/네트워크 드라이브 루트 자체가 마운트 해제된 경우 오삭제 방지를 위해 누락 목록에서 제외
pub fn find_missing_paths(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|raw| {
            let p = Path::new(raw);
            if p.exists() {
                return false;
            }
            // 루트 볼륨(예: G:\ 또는 /Volumes/...) 자체가 접근 불가하면 일시적 미연결로 간주하고 보호
            if let Some(root) = p.ancestors().last() {
                if !root.exists() {
                    return false;
                }
            }
            true
        })
        .collect()
}
