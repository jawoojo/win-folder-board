use std::fs;
use std::path::{Path, PathBuf};

use crate::models::PathRemap;

fn validate_entry_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("이름을 입력해주세요.".into());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("사용할 수 없는 이름입니다.".into());
    }
    if trimmed.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("파일 이름에 사용할 수 없는 문자가 포함되어 있습니다.".into());
    }
    Ok(trimmed.to_string())
}

// [ID 6.5] 상위 폴더와 하위 파일이 동시에 선택된 경우 중복 제거 -> 일괄 이동/삭제 오류 방지
fn deduplicate_nested_paths(paths: &[String]) -> Vec<PathBuf> {
    let mut parsed: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    parsed.sort_by_key(|p| p.components().count());

    let mut out: Vec<PathBuf> = Vec::new();
    for candidate in parsed {
        if out.iter().any(|ancestor| candidate.starts_with(ancestor)) {
            continue;
        }
        out.push(candidate);
    }
    out
}

// [ID 6.5] 대상 경로 충돌 시 Windows 탐색기 스타일 '이름 (2).ext' 자동 생성
fn resolve_unique_dest(dest_dir: &Path, file_name: &str) -> PathBuf {
    let base = dest_dir.join(file_name);
    if !base.exists() {
        return base;
    }

    let p = Path::new(file_name);
    let stem = p
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| file_name.to_string());
    let ext = p.extension().map(|e| e.to_string_lossy().to_string());

    for n in 2..=9999 {
        let candidate_name = match &ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = dest_dir.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dst_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path)?;
        } else {
            fs::copy(entry.path(), dst_path)?;
        }
    }
    Ok(())
}

// [ID 6.5] 새 파일 생성 (덮어쓰기 방지)
pub fn create_new_file(parent_dir: &str, name: &str) -> Result<String, String> {
    let clean = validate_entry_name(name)?;
    let target = Path::new(parent_dir).join(&clean);
    if target.exists() {
        return Err(format!("이미 같은 이름이 존재합니다: {clean}"));
    }
    fs::write(&target, b"").map_err(|e| format!("새 파일 생성 실패: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

// [ID 6.5] 새 폴더 생성
pub fn create_new_folder(parent_dir: &str, name: &str) -> Result<String, String> {
    let clean = validate_entry_name(name)?;
    let target = Path::new(parent_dir).join(&clean);
    if target.exists() {
        return Err(format!("이미 같은 폴더가 존재합니다: {clean}"));
    }
    fs::create_dir(&target).map_err(|e| format!("새 폴더 생성 실패: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

// [ID 6.5] 인라인 이름 바꾸기 -> oldPath/newPath 반환으로 메타데이터 자동 추적 지원
pub fn rename_entry(old_path: &str, new_name: &str) -> Result<PathRemap, String> {
    let clean = validate_entry_name(new_name)?;
    let old = Path::new(old_path);
    if !old.exists() {
        return Err("대상을 찾을 수 없습니다.".into());
    }
    let parent = old
        .parent()
        .ok_or_else(|| "상위 폴더를 확인할 수 없습니다.".to_string())?;
    let new = parent.join(&clean);
    if old == new {
        return Ok(PathRemap {
            old_path: old_path.to_string(),
            new_path: old_path.to_string(),
        });
    }
    if new.exists() {
        return Err(format!("이미 같은 이름이 존재합니다: {clean}"));
    }
    fs::rename(old, &new).map_err(|e| format!("이름 변경 실패: {e}"))?;
    Ok(PathRemap {
        old_path: old_path.to_string(),
        new_path: new.to_string_lossy().to_string(),
    })
}

// [ID 6.5] 파일·폴더 안전 일괄 이동 (자기 자신/하위 순환 이동 차단 + 충돌 시 자동 번호 부여)
pub fn move_entries(paths: &[String], dest_dir: &str) -> Result<Vec<PathRemap>, String> {
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err("대상 폴더가 존재하지 않습니다.".into());
    }

    let unique_sources = deduplicate_nested_paths(paths);
    let mut remaps = Vec::new();

    for src in unique_sources {
        if !src.exists() {
            continue;
        }
        // 동일 폴더 제자리 이동 건너뜀
        if src.parent() == Some(dest) {
            continue;
        }
        // 자기 자신 또는 자신의 하위 폴더로 순환 이동 차단
        if src.is_dir() && (dest == src || dest.starts_with(&src)) {
            return Err("폴더를 자기 자신이나 하위 폴더로 이동할 수 없습니다.".into());
        }

        let Some(file_name) = src.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        let target = resolve_unique_dest(dest, &file_name);

        // 같은 볼륨이면 즉각 rename, 다른 드라이브면 복사 후 원본 제거로 폴백
        if fs::rename(&src, &target).is_err() {
            if src.is_dir() {
                copy_dir_recursive(&src, &target).map_err(|e| format!("폴더 이동 실패: {e}"))?;
                fs::remove_dir_all(&src).map_err(|e| format!("원본 폴더 정리 실패: {e}"))?;
            } else {
                fs::copy(&src, &target).map_err(|e| format!("파일 이동 실패: {e}"))?;
                fs::remove_file(&src).map_err(|e| format!("원본 파일 정리 실패: {e}"))?;
            }
        }

        remaps.push(PathRemap {
            old_path: src.to_string_lossy().to_string(),
            new_path: target.to_string_lossy().to_string(),
        });
    }

    Ok(remaps)
}

// [ID 6.5] 파일·폴더 안전 일괄 복사 (동일 폴더 붙여넣기 시 '이름 (2).ext' 자동 생성)
pub fn copy_entries(paths: &[String], dest_dir: &str) -> Result<Vec<String>, String> {
    let dest = Path::new(dest_dir);
    if !dest.is_dir() {
        return Err("대상 폴더가 존재하지 않습니다.".into());
    }

    let unique_sources = deduplicate_nested_paths(paths);
    let mut created = Vec::new();

    for src in unique_sources {
        if !src.exists() {
            continue;
        }
        if src.is_dir() && (dest == src || dest.starts_with(&src)) {
            return Err("폴더를 자신의 하위 폴더로 복사할 수 없습니다.".into());
        }
        let Some(file_name) = src.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        let target = resolve_unique_dest(dest, &file_name);

        if src.is_dir() {
            copy_dir_recursive(&src, &target).map_err(|e| format!("폴더 복사 실패: {e}"))?;
        } else {
            fs::copy(&src, &target).map_err(|e| format!("파일 복사 실패: {e}"))?;
        }
        created.push(target.to_string_lossy().to_string());
    }

    Ok(created)
}

// [ID 6.5] OS 기본 휴지통 일괄 안전 이동 (영구 삭제 금지 + 상위/하위 중복 선택 정리)
pub fn trash_entries(paths: &[String]) -> Result<usize, String> {
    let unique_sources: Vec<PathBuf> = deduplicate_nested_paths(paths)
        .into_iter()
        .filter(|p| p.exists())
        .collect();
    if unique_sources.is_empty() {
        return Ok(0);
    }
    let count = unique_sources.len();
    trash::delete_all(&unique_sources).map_err(|e| format!("휴지통 이동 실패: {e}"))?;
    Ok(count)
}
