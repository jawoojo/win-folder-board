use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use crate::models::{FsEntry, SearchHit};
use crate::platform;

// [ID 5.4] 보드 내 검색 안전 상한 -> 거대 폴더에서도 메모리 폭주 없이 1~5ms 검색 유지
const MAX_INDEX_DEPTH: usize = 8;
const MAX_INDEX_ENTRIES: usize = 25_000;
const MAX_SEARCH_RESULTS: usize = 60;

// [ID 5.4] 한글 음절(가~힣) 19개 초성 테이블
const HANGUL_CHOSUNG: [char; 19] = [
    'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ',
    'ㅌ', 'ㅍ', 'ㅎ',
];

#[derive(Clone)]
struct IndexedItem {
    entry: FsEntry,
    name_lower: String,
    chosung: String,
    relative_path: String,
    top_card_path: String,
}

// [ID 5.4] 루트별 인메모리 검색 인덱스 캐시 (실시간 감시 이벤트 시 자동 무효화)
pub struct SearchIndexState {
    cache: Mutex<HashMap<String, Vec<IndexedItem>>>,
}

impl SearchIndexState {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn invalidate_roots(&self, roots: &[String]) {
        if let Ok(mut map) = self.cache.lock() {
            if roots.is_empty() {
                map.clear();
            } else {
                for r in roots {
                    map.remove(r);
                }
            }
        }
    }

    pub fn invalidate_all(&self) {
        if let Ok(mut map) = self.cache.lock() {
            map.clear();
        }
    }

    // [ID 5.4] 현재 탭 루트 하위 1~5ms 초고속 검색 (일반 부분일치 + 한글 초성 매칭)
    pub fn search(&self, root_path: &str, query: &str) -> Result<Vec<SearchHit>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        let items = {
            let mut map = self
                .cache
                .lock()
                .map_err(|_| "검색 인덱스 잠금 실패".to_string())?;
            if let Some(cached) = map.get(root_path) {
                cached.clone()
            } else {
                let built = build_index_for_root(Path::new(root_path))?;
                map.insert(root_path.to_string(), built.clone());
                built
            }
        };

        let q_lower = trimmed.to_lowercase();
        let q_chosung = extract_chosung(&q_lower);
        let is_chosung_query = is_pure_or_mixed_chosung(&q_lower);

        let mut scored: Vec<(i32, &IndexedItem)> = Vec::new();

        for item in &items {
            let mut score = 0i32;

            if item.name_lower == q_lower {
                score = 1000;
            } else if item.name_lower.starts_with(&q_lower) {
                score = 800;
            } else if item.name_lower.contains(&q_lower) {
                score = 600;
            } else if is_chosung_query && !q_chosung.is_empty() {
                if item.chosung.starts_with(&q_chosung) {
                    score = 520;
                } else if item.chosung.contains(&q_chosung) {
                    score = 420;
                }
            } else if item.relative_path.to_lowercase().contains(&q_lower) {
                score = 260;
            }

            if score > 0 {
                // 폴더보다 파일을 미세하게 우선하지 않고 동등 비교, 대신 최근 수정 파일 우대
                scored.push((score, item));
            }
        }

        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.entry.modified_ms.cmp(&a.1.entry.modified_ms))
                .then_with(|| a.1.name_lower.cmp(&b.1.name_lower))
        });

        Ok(scored
            .into_iter()
            .take(MAX_SEARCH_RESULTS)
            .map(|(_, item)| SearchHit {
                entry: item.entry.clone(),
                relative_path: item.relative_path.clone(),
                top_card_path: item.top_card_path.clone(),
            })
            .collect())
    }
}

// [ID 5.4] 한글 문자열 -> 초성 문자열 변환 (영문/숫자는 소문자 그대로 유지 -> '2026ㅈㄱㅂㄱ' 혼합 검색 지원)
fn extract_chosung(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let code = ch as u32;
        if (0xAC00..=0xD7A3).contains(&code) {
            let idx = ((code - 0xAC00) / 588) as usize;
            out.push(HANGUL_CHOSUNG[idx]);
        } else if !ch.is_whitespace() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

fn is_pure_or_mixed_chosung(input: &str) -> bool {
    input.chars().any(|c| HANGUL_CHOSUNG.contains(&c))
}

fn is_skipped_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git" | "node_modules" | "target" | ".next" | "dist" | "$recycle.bin" | "system volume information"
    )
}

fn is_ignored_noise(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".ds_store" | "desktop.ini" | "thumbs.db"
    )
}

fn system_time_to_ms(time: std::io::Result<std::time::SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn build_index_for_root(root: &Path) -> Result<Vec<IndexedItem>, String> {
    if !root.exists() {
        return Err(format!("검색 경로가 존재하지 않습니다: {}", root.display()));
    }

    let adapter = platform::current();
    let root_str = root.to_string_lossy().to_string();
    let mut results = Vec::new();
    let mut stack: Vec<(PathBuf, usize, Option<String>)> = vec![(root.to_path_buf(), 0, None)];

    while let Some((dir, depth, top_card)) = stack.pop() {
        if results.len() >= MAX_INDEX_ENTRIES {
            break;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };

        for entry in read_dir.flatten() {
            if results.len() >= MAX_INDEX_ENTRIES {
                break;
            }
            let path = entry.path();
            let Some(name_os) = path.file_name() else {
                continue;
            };
            let name = name_os.to_string_lossy().to_string();
            if is_ignored_noise(&name) {
                continue;
            }

            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            let is_dir = meta.is_dir();
            if is_dir && is_skipped_dir(&name) {
                continue;
            }

            let path_str = path.to_string_lossy().to_string();
            let card_path = match (&top_card, depth, is_dir) {
                (Some(existing), _, _) => existing.clone(),
                (None, 0, true) => path_str.clone(),
                (None, 0, false) => root_str.clone(),
                _ => root_str.clone(),
            };

            let rel = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| name.clone());

            let extension = if is_dir {
                None
            } else {
                path.extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
            };

            let name_lower = name.to_lowercase();
            let chosung = extract_chosung(&name);

            results.push(IndexedItem {
                entry: FsEntry {
                    name,
                    path: path_str.clone(),
                    is_dir,
                    extension,
                    size: if is_dir { 0 } else { meta.len() },
                    modified_ms: system_time_to_ms(meta.modified()),
                    created_ms: system_time_to_ms(meta.created()),
                    is_cloud_placeholder: adapter.is_cloud_placeholder(&path),
                },
                name_lower,
                chosung,
                relative_path: rel,
                top_card_path: card_path.clone(),
            });

            if is_dir && depth < MAX_INDEX_DEPTH && !meta.file_type().is_symlink() {
                stack.push((path, depth + 1, Some(card_path)));
            }
        }
    }

    Ok(results)
}
