use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::models::{FsEntry, PathRemap, SearchHit};
use crate::storage;

// [ID 5.4] 보드 내 검색 안전 상한 -> 거대 폴더에서도 메모리 폭주 없이 1~5ms 검색 유지
const MAX_INDEX_DEPTH: usize = 8;
const MAX_INDEX_ENTRIES: usize = 25_000;
const MAX_SEARCH_RESULTS: usize = 60;
// [ID 5.4] 디스크 캐시 보관 루트 상한 & 5초 디바운스 저장 -> SSD 쓰기 최소화 + 재시작 0ms 검색
const MAX_CACHED_ROOTS: usize = 6;
const CACHE_SAVE_DEBOUNCE_MS: u64 = 5_000;
const SEARCH_CACHE_VERSION: u32 = 1;

// [ID 2.4] Windows 클라우드 플레이스홀더 속성 비트마스크 (추가 syscall 없이 DirEntry metadata에서 즉시 판별)
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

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

#[derive(Clone)]
struct RootIndex {
    root_path: String,
    last_used_ms: u64,
    verified_this_session: bool,
    // 정규화 경로 키 -> 항목 (O(1) 증분 화이트칠 패치용)
    items: HashMap<String, IndexedItem>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedIndexedItem {
    entry: FsEntry,
    relative_path: String,
    top_card_path: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRootIndex {
    root_path: String,
    last_used_ms: u64,
    items: Vec<PersistedIndexedItem>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSearchCache {
    version: u32,
    roots: Vec<PersistedRootIndex>,
}

#[derive(Default)]
struct SaveSchedulerState {
    dirty: bool,
    scheduled: bool,
}

struct SearchIndexInner {
    cache: RwLock<HashMap<String, Arc<RootIndex>>>,
    building_roots: Mutex<HashSet<String>>,
    disk_loaded: (Mutex<bool>, Condvar),
    save_state: Mutex<SaveSchedulerState>,
}

// [ID 5.4] 비동기·증분 패치·디스크 캐시 재활용 통합 검색 인덱스 상태
#[derive(Clone)]
pub struct SearchIndexState {
    inner: Arc<SearchIndexInner>,
}

impl SearchIndexState {
    pub fn new() -> Self {
        let state = Self {
            inner: Arc::new(SearchIndexInner {
                cache: RwLock::new(HashMap::new()),
                building_roots: Mutex::new(HashSet::new()),
                disk_loaded: (Mutex::new(false), Condvar::new()),
                save_state: Mutex::new(SaveSchedulerState::default()),
            }),
        };

        // [ID 5.4] 앱 기동 지연 0ms를 위해 어제 저장한 검색 수첩을 백그라운드 스레드에서 선행 복원
        let loader = state.clone();
        std::thread::spawn(move || {
            loader.load_cache_from_disk();
        });

        state
    }

    fn load_cache_from_disk(&self) {
        if let Some(raw) = storage::read_search_cache_json() {
            if let Ok(parsed) = serde_json::from_str::<PersistedSearchCache>(&raw) {
                if parsed.version == SEARCH_CACHE_VERSION {
                    let mut restored = HashMap::new();
                    for root in parsed.roots {
                        let root_key = norm_path_key(&root.root_path);
                        let mut items = HashMap::with_capacity(root.items.len());
                        for p in root.items {
                            let item_key = norm_path_key(&p.entry.path);
                            let name_lower = p.entry.name.to_lowercase();
                            let chosung = extract_chosung(&p.entry.name);
                            items.insert(
                                item_key,
                                IndexedItem {
                                    entry: p.entry,
                                    name_lower,
                                    chosung,
                                    relative_path: p.relative_path,
                                    top_card_path: p.top_card_path,
                                },
                            );
                        }
                        restored.insert(
                            root_key,
                            Arc::new(RootIndex {
                                root_path: root.root_path,
                                last_used_ms: root.last_used_ms,
                                verified_this_session: false,
                                items,
                            }),
                        );
                    }

                    if let Ok(mut guard) = self.inner.cache.write() {
                        for (k, v) in restored {
                            // 이미 라이브 빌드된 루트가 있다면 덮어쓰지 않고 보존
                            guard.entry(k).or_insert(v);
                        }
                    }
                }
            }
        }

        let (lock, cvar) = &self.inner.disk_loaded;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
    }

    fn wait_for_disk_load(&self) {
        let (lock, cvar) = &self.inner.disk_loaded;
        if let Ok(mut done) = lock.lock() {
            while !*done {
                match cvar.wait(done) {
                    Ok(guard) => done = guard,
                    Err(_) => break,
                }
            }
        }
    }

    // [ID 5.4] 탭 진입 시 백그라운드 선행 워밍업 (세션 내 미검증 루트만 1회 조용히 스캔 후 원자적 스왑)
    pub fn warm_up_root(&self, root_path: &str) {
        let root_str = root_path.to_string();
        let root_key = norm_path_key(&root_str);
        if root_key.is_empty() {
            return;
        }

        let already_verified = self
            .inner
            .cache
            .read()
            .ok()
            .and_then(|map| map.get(&root_key).map(|idx| idx.verified_this_session))
            .unwrap_or(false);

        if already_verified {
            return;
        }

        self.spawn_background_rebuild(root_str);
    }

    // [ID 5.4] 대량 변경(500건 초과 압축 해제 등) 시 기존 수첩을 유지한 채 백그라운드에서 새 인덱스 생성 후 스왑
    pub fn refresh_roots_background(&self, roots: &[String]) {
        for r in roots {
            if !r.trim().is_empty() {
                self.spawn_background_rebuild(r.clone());
            }
        }
    }

    fn spawn_background_rebuild(&self, root_str: String) {
        let root_key = norm_path_key(&root_str);
        {
            let Ok(mut building) = self.inner.building_roots.lock() else {
                return;
            };
            if !building.insert(root_key.clone()) {
                return;
            }
        }

        let this = self.clone();
        std::thread::spawn(move || {
            let built = build_root_index(Path::new(&root_str));
            if let Ok(index) = built {
                this.store_built_index(index);
            }
            if let Ok(mut building) = this.inner.building_roots.lock() {
                building.remove(&root_key);
            }
        });
    }

    fn store_built_index(&self, index: RootIndex) {
        let root_key = norm_path_key(&index.root_path);
        if let Ok(mut map) = self.inner.cache.write() {
            map.insert(root_key, Arc::new(index));
            trim_oldest_roots(&mut map);
        }
        self.schedule_disk_save();
    }

    // [ID 5.4] 현재 탭 루트 하위 1~5ms 초고속 비동기 검색 (어제 수첩 즉시 재활용 + 락프리 스캔)
    pub fn search(&self, root_path: &str, query: &str) -> Result<Vec<SearchHit>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        self.wait_for_disk_load();

        let root_key = norm_path_key(root_path);
        let cached_opt = self
            .inner
            .cache
            .read()
            .map_err(|_| "검색 인덱스 읽기 잠금 실패".to_string())?
            .get(&root_key)
            .cloned();

        let root_index = if let Some(existing) = cached_opt {
            if !existing.verified_this_session {
                // 어제 캐시로 0ms 응답을 먼저 돌려주면서, 뒤에서 조용히 1회 최신화
                self.spawn_background_rebuild(root_path.to_string());
            }
            existing
        } else {
            // 최초 방문 폴더를 워밍업 완료 전에 즉시 검색한 경우 -> 락 없이 스캔 후 캐시 저장
            let built = build_root_index(Path::new(root_path))?;
            let arc = Arc::new(built);
            if let Ok(mut map) = self.inner.cache.write() {
                map.insert(root_key, Arc::clone(&arc));
                trim_oldest_roots(&mut map);
            }
            self.schedule_disk_save();
            arc
        };

        Ok(run_query_against_index(&root_index, trimmed))
    }

    // [ID 5.4] 업계 표준 180ms 배치 화이트칠 패치 -> 변경된 경로 집합만 O(k) 부분 갱신 (전체 재스캔 0회)
    pub fn patch_changed_paths(&self, paths: &[PathBuf]) {
        if paths.is_empty() {
            return;
        }

        let roots_snapshot: Vec<(String, String)> = match self.inner.cache.read() {
            Ok(map) => map
                .iter()
                .map(|(k, v)| (k.clone(), v.root_path.clone()))
                .collect(),
            Err(_) => return,
        };
        if roots_snapshot.is_empty() {
            return;
        }

        // 락 밖에서 디스크 메타데이터 조회 (메인 UI 및 검색 읽기 락 무영향)
        enum PathPatch {
            Remove(String),
            Upsert {
                key: String,
                item: IndexedItem,
                subtree: Vec<(String, IndexedItem)>,
            },
        }

        let mut per_root_patches: HashMap<String, Vec<PathPatch>> = HashMap::new();

        for path in paths {
            let raw_str = path.to_string_lossy().to_string();
            let norm = norm_path_key(&raw_str);
            if norm.is_empty() {
                continue;
            }

            let matched_roots: Vec<&(String, String)> = roots_snapshot
                .iter()
                .filter(|(rk, _)| is_strict_descendant(&norm, rk))
                .collect();
            if matched_roots.is_empty() {
                continue;
            }

            let Some(name_os) = path.file_name() else {
                continue;
            };
            let name = name_os.to_string_lossy().to_string();
            if is_ignored_noise(&name) {
                continue;
            }

            let meta_opt = std::fs::symlink_metadata(path).ok();
            for (root_key, root_path_str) in matched_roots {
                let root_path = Path::new(root_path_str);
                let Some(meta) = &meta_opt else {
                    per_root_patches
                        .entry(root_key.clone())
                        .or_default()
                        .push(PathPatch::Remove(norm.clone()));
                    continue;
                };

                if is_under_skipped_dir(path, root_path) {
                    continue;
                }

                let is_dir = meta.is_dir();
                if is_dir && is_skipped_dir(&name) {
                    continue;
                }

                let Some(item) = build_indexed_item_from_meta(path, root_path, root_path_str, meta)
                else {
                    continue;
                };

                // 새로 생긴 폴더이거나 아직 인덱스에 없던 폴더면 해당 하위 서브트리만 가볍게 채워 넣음
                let mut subtree = Vec::new();
                if is_dir && !meta.file_type().is_symlink() {
                    let already_has_dir = self
                        .inner
                        .cache
                        .read()
                        .ok()
                        .and_then(|m| m.get(root_key).map(|r| r.items.contains_key(&norm)))
                        .unwrap_or(false);
                    if !already_has_dir {
                        let depth = relative_depth(path, root_path);
                        if depth < MAX_INDEX_DEPTH {
                            collect_subtree_items(
                                path,
                                root_path,
                                depth,
                                &item.top_card_path,
                                &mut subtree,
                            );
                        }
                    }
                }

                per_root_patches
                    .entry(root_key.clone())
                    .or_default()
                    .push(PathPatch::Upsert {
                        key: norm.clone(),
                        item,
                        subtree,
                    });
            }
        }

        if per_root_patches.is_empty() {
            return;
        }

        let mut modified_any = false;
        if let Ok(mut map) = self.inner.cache.write() {
            let now = now_ms();
            for (root_key, patches) in per_root_patches {
                let Some(arc_root) = map.get_mut(&root_key) else {
                    continue;
                };
                let root_mut = Arc::make_mut(arc_root);
                root_mut.last_used_ms = now;

                for patch in patches {
                    match patch {
                        PathPatch::Remove(target_norm) => {
                            if remove_key_and_descendants(&mut root_mut.items, &target_norm) {
                                modified_any = true;
                            }
                        }
                        PathPatch::Upsert { key, item, subtree } => {
                            root_mut.items.insert(key, item);
                            for (sub_k, sub_item) in subtree {
                                if root_mut.items.len() >= MAX_INDEX_ENTRIES {
                                    break;
                                }
                                root_mut.items.insert(sub_k, sub_item);
                            }
                            modified_any = true;
                        }
                    }
                }
            }
        }

        if modified_any {
            self.schedule_disk_save();
        }
    }

    // [ID 5.4] 보드 내부 이름변경·이동 0ms 즉시 화이트칠 패치 (하위 폴더 전체 경로 접두사 자동 갱신)
    pub fn apply_remaps(&self, remaps: &[PathRemap]) {
        if remaps.is_empty() {
            return;
        }

        let mut modified_any = false;
        if let Ok(mut map) = self.inner.cache.write() {
            let now = now_ms();
            for (root_key, arc_root) in map.iter_mut() {
                let root_path_str = arc_root.root_path.clone();
                let root_path = Path::new(&root_path_str);

                let affects_root = remaps.iter().any(|r| {
                    let old_n = norm_path_key(&r.old_path);
                    let new_n = norm_path_key(&r.new_path);
                    is_strict_descendant(&old_n, root_key) || is_strict_descendant(&new_n, root_key)
                });
                if !affects_root {
                    continue;
                }

                let root_mut = Arc::make_mut(arc_root);
                root_mut.last_used_ms = now;

                for remap in remaps {
                    let old_norm = norm_path_key(&remap.old_path);
                    let new_norm = norm_path_key(&remap.new_path);
                    let old_prefix = descendant_prefix(&old_norm);

                    // 1) 기존 항목 및 하위 경로 추출·제거
                    let old_self = root_mut.items.remove(&old_norm);
                    let mut moved_children: Vec<IndexedItem> = Vec::new();
                    let child_keys: Vec<String> = root_mut
                        .items
                        .keys()
                        .filter(|k| k.starts_with(&old_prefix))
                        .cloned()
                        .collect();
                    for ck in child_keys {
                        if let Some(child) = root_mut.items.remove(&ck) {
                            moved_children.push(child);
                        }
                    }
                    if old_self.is_some() || !moved_children.is_empty() {
                        modified_any = true;
                    }

                    // 2) 새 경로가 이 루트 안이면 즉시 재등록 (메타데이터·하위 경로 접두사 갱신)
                    if is_strict_descendant(&new_norm, root_key) {
                        let new_path = Path::new(&remap.new_path);
                        if let Ok(meta) = std::fs::symlink_metadata(new_path) {
                            if let Some(new_item) =
                                build_indexed_item_from_meta(new_path, root_path, &root_path_str, &meta)
                            {
                                let new_top_card = new_item.top_card_path.clone();
                                root_mut.items.insert(new_norm.clone(), new_item);
                                modified_any = true;

                                if !moved_children.is_empty() {
                                    for mut child in moved_children {
                                        if let Some(rewritten) =
                                            rewrite_descendant_path(&child.entry.path, &remap.old_path, &remap.new_path)
                                        {
                                            let child_p = Path::new(&rewritten);
                                            child.entry.path = rewritten.clone();
                                            child.relative_path = compute_relative_path(child_p, root_path, &child.entry.name);
                                            child.top_card_path = new_top_card.clone();
                                            root_mut.items.insert(norm_path_key(&rewritten), child);
                                        }
                                    }
                                } else if meta.is_dir() && !meta.file_type().is_symlink() {
                                    // 외부에서 이 루트 안으로 폴더가 이동해 온 경우 -> 해당 폴더만 서브트리 스캔
                                    let depth = relative_depth(new_path, root_path);
                                    if depth < MAX_INDEX_DEPTH {
                                        let mut sub = Vec::new();
                                        collect_subtree_items(
                                            new_path,
                                            root_path,
                                            depth,
                                            &new_top_card,
                                            &mut sub,
                                        );
                                        for (sk, si) in sub {
                                            if root_mut.items.len() >= MAX_INDEX_ENTRIES {
                                                break;
                                            }
                                            root_mut.items.insert(sk, si);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if modified_any {
            self.schedule_disk_save();
        }
    }

    // [ID 5.4] 보드 내부 휴지통 삭제 0ms 즉시 화이트칠 제거
    pub fn remove_paths(&self, paths: &[String]) {
        if paths.is_empty() {
            return;
        }
        let norms: Vec<String> = paths
            .iter()
            .map(|p| norm_path_key(p))
            .filter(|n| !n.is_empty())
            .collect();
        if norms.is_empty() {
            return;
        }

        let mut modified_any = false;
        if let Ok(mut map) = self.inner.cache.write() {
            let now = now_ms();
            for (root_key, arc_root) in map.iter_mut() {
                let matched: Vec<&String> = norms
                    .iter()
                    .filter(|n| is_strict_descendant(n, root_key))
                    .collect();
                if matched.is_empty() {
                    continue;
                }
                let root_mut = Arc::make_mut(arc_root);
                root_mut.last_used_ms = now;
                for target_norm in matched {
                    if remove_key_and_descendants(&mut root_mut.items, target_norm) {
                        modified_any = true;
                    }
                }
            }
        }

        if modified_any {
            self.schedule_disk_save();
        }
    }

    // [ID 5.4] 5초 디바운스 디스크 캐시 저장 -> 빈번한 편집에도 SSD 쓰기 최소화
    fn schedule_disk_save(&self) {
        let should_spawn = {
            let Ok(mut st) = self.inner.save_state.lock() else {
                return;
            };
            st.dirty = true;
            if st.scheduled {
                false
            } else {
                st.scheduled = true;
                true
            }
        };

        if should_spawn {
            let this = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(CACHE_SAVE_DEBOUNCE_MS));
                let should_write = {
                    let Ok(mut st) = this.inner.save_state.lock() else {
                        return;
                    };
                    st.scheduled = false;
                    if st.dirty {
                        st.dirty = false;
                        true
                    } else {
                        false
                    }
                };
                if should_write {
                    this.write_snapshot_to_disk();
                }
            });
        }
    }

    // [ID 5.4] 창 숨김 시 0ms 숨김 반응 유지를 위한 비동기 디스크 플러시
    pub fn flush_cache_to_disk_async(&self) {
        let should_write = {
            let Ok(mut st) = self.inner.save_state.lock() else {
                return;
            };
            if st.dirty {
                st.dirty = false;
                true
            } else {
                false
            }
        };
        if should_write {
            let this = self.clone();
            std::thread::spawn(move || {
                this.write_snapshot_to_disk();
            });
        }
    }

    // [ID 5.4] 트레이 완전 종료 시 미저장 검색 수첩 즉시 동기 디스크 플러시
    pub fn flush_cache_to_disk(&self) {
        let should_write = {
            let Ok(mut st) = self.inner.save_state.lock() else {
                return;
            };
            if st.dirty {
                st.dirty = false;
                true
            } else {
                false
            }
        };
        if should_write {
            self.write_snapshot_to_disk();
        }
    }

    fn write_snapshot_to_disk(&self) {
        let roots_arcs: Vec<Arc<RootIndex>> = match self.inner.cache.read() {
            Ok(map) => map.values().cloned().collect(),
            Err(_) => return,
        };
        if roots_arcs.is_empty() {
            return;
        }

        let mut sorted = roots_arcs;
        sorted.sort_by(|a, b| b.last_used_ms.cmp(&a.last_used_ms));
        sorted.truncate(MAX_CACHED_ROOTS);

        let persisted = PersistedSearchCache {
            version: SEARCH_CACHE_VERSION,
            roots: sorted
                .into_iter()
                .map(|r| PersistedRootIndex {
                    root_path: r.root_path.clone(),
                    last_used_ms: r.last_used_ms,
                    items: r
                        .items
                        .values()
                        .map(|it| PersistedIndexedItem {
                            entry: it.entry.clone(),
                            relative_path: it.relative_path.clone(),
                            top_card_path: it.top_card_path.clone(),
                        })
                        .collect(),
                })
                .collect(),
        };

        if let Ok(json) = serde_json::to_string(&persisted) {
            let _ = storage::write_search_cache_json(&json);
        }
    }
}

fn run_query_against_index(root_index: &RootIndex, trimmed: &str) -> Vec<SearchHit> {
    let q_lower = trimmed.to_lowercase();
    let q_chosung = extract_chosung(&q_lower);
    let is_chosung_query = is_pure_or_mixed_chosung(&q_lower);

    let mut scored: Vec<(i32, &IndexedItem)> = Vec::new();

    for item in root_index.items.values() {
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
            scored.push((score, item));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.entry.modified_ms.cmp(&a.1.entry.modified_ms))
            .then_with(|| a.1.name_lower.cmp(&b.1.name_lower))
    });

    scored
        .into_iter()
        .take(MAX_SEARCH_RESULTS)
        .map(|(_, item)| SearchHit {
            entry: item.entry.clone(),
            relative_path: item.relative_path.clone(),
            top_card_path: item.top_card_path.clone(),
        })
        .collect()
}

fn trim_oldest_roots(map: &mut HashMap<String, Arc<RootIndex>>) {
    while map.len() > MAX_CACHED_ROOTS {
        let oldest_key = map
            .iter()
            .min_by_key(|(_, v)| v.last_used_ms)
            .map(|(k, _)| k.clone());
        if let Some(k) = oldest_key {
            map.remove(&k);
        } else {
            break;
        }
    }
}

fn remove_key_and_descendants(items: &mut HashMap<String, IndexedItem>, target_norm: &str) -> bool {
    let mut removed = items.remove(target_norm).is_some();
    let prefix = descendant_prefix(target_norm);
    let to_remove: Vec<String> = items
        .keys()
        .filter(|k| k.starts_with(&prefix))
        .cloned()
        .collect();
    if !to_remove.is_empty() {
        removed = true;
        for k in to_remove {
            items.remove(&k);
        }
    }
    removed
}

fn rewrite_descendant_path(child_path: &str, old_parent: &str, new_parent: &str) -> Option<String> {
    let child_norm = norm_path_key(child_path);
    let old_norm = norm_path_key(old_parent);
    let prefix = descendant_prefix(&old_norm);
    if !child_norm.starts_with(&prefix) {
        return None;
    }
    // 원 경로에서 접두사 길이만큼 잘라 새 부모에 결합 (대소문자·원본 파일명 보존)
    let trimmed_old = old_parent.trim_end_matches(['\\', '/']);
    let suffix = child_path.get(trimmed_old.len()..)?;
    let trimmed_new = new_parent.trim_end_matches(['\\', '/']);
    Some(format!("{trimmed_new}{suffix}"))
}

fn norm_path_key(raw: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        let mut s = raw.replace('/', "\\").to_lowercase();
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut s = raw.to_string();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

fn descendant_prefix(norm_parent: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if norm_parent.ends_with('\\') {
            norm_parent.to_string()
        } else {
            format!("{norm_parent}\\")
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if norm_parent.ends_with('/') {
            norm_parent.to_string()
        } else {
            format!("{norm_parent}/")
        }
    }
}

fn is_strict_descendant(child_norm: &str, root_norm: &str) -> bool {
    if child_norm == root_norm || root_norm.is_empty() {
        return false;
    }
    child_norm.starts_with(&descendant_prefix(root_norm))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(target_os = "windows")]
fn is_cloud_placeholder_from_meta(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    let attrs = meta.file_attributes();
    (attrs
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS))
        != 0
}

#[cfg(not(target_os = "windows"))]
fn is_cloud_placeholder_from_meta(_meta: &std::fs::Metadata) -> bool {
    false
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
        ".git"
            | "node_modules"
            | "target"
            | ".next"
            | "dist"
            | "$recycle.bin"
            | "system volume information"
    )
}

fn is_under_skipped_dir(path: &Path, root: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(root) else {
        return false;
    };
    rel.parent().is_some_and(|p| {
        p.components().any(|c| {
            let s = c.as_os_str().to_string_lossy();
            is_skipped_dir(&s)
        })
    })
}

fn is_ignored_noise(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".ds_store" | "desktop.ini" | "thumbs.db"
    )
}

fn system_time_to_ms(time: std::io::Result<SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn compute_relative_path(path: &Path, root: &Path, fallback_name: &str) -> String {
    path.strip_prefix(root)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| fallback_name.to_string())
}

fn relative_depth(path: &Path, root: &Path) -> usize {
    path.strip_prefix(root)
        .map(|rel| rel.components().count().saturating_sub(1))
        .unwrap_or(0)
}

fn compute_top_card_path(path: &Path, root: &Path, root_str: &str, is_dir: bool) -> String {
    let Ok(rel) = path.strip_prefix(root) else {
        return root_str.to_string();
    };
    let mut comps = rel.components();
    let Some(first) = comps.next() else {
        return root_str.to_string();
    };
    // 1단계 직속 파일이면 루트 직속 카드, 1단계 폴더 또는 그 하위 항목이면 해당 1단계 폴더 카드 경로
    if comps.next().is_none() && !is_dir {
        root_str.to_string()
    } else {
        root.join(first.as_os_str()).to_string_lossy().to_string()
    }
}

fn build_indexed_item_from_meta(
    path: &Path,
    root: &Path,
    root_str: &str,
    meta: &std::fs::Metadata,
) -> Option<IndexedItem> {
    let name = path.file_name()?.to_string_lossy().to_string();
    if is_ignored_noise(&name) {
        return None;
    }
    let is_dir = meta.is_dir();
    let path_str = path.to_string_lossy().to_string();
    let top_card_path = compute_top_card_path(path, root, root_str, is_dir);
    let relative_path = compute_relative_path(path, root, &name);
    let extension = if is_dir {
        None
    } else {
        path.extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
    };
    let name_lower = name.to_lowercase();
    let chosung = extract_chosung(&name);

    Some(IndexedItem {
        entry: FsEntry {
            name,
            path: path_str,
            is_dir,
            extension,
            size: if is_dir { 0 } else { meta.len() },
            modified_ms: system_time_to_ms(meta.modified()),
            created_ms: system_time_to_ms(meta.created()),
            is_cloud_placeholder: is_cloud_placeholder_from_meta(meta),
        },
        name_lower,
        chosung,
        relative_path,
        top_card_path,
    })
}

fn collect_subtree_items(
    start_dir: &Path,
    root: &Path,
    start_depth: usize,
    top_card: &str,
    out: &mut Vec<(String, IndexedItem)>,
) {
    let mut stack: Vec<(PathBuf, usize)> = vec![(start_dir.to_path_buf(), start_depth + 1)];
    while let Some((dir, depth)) = stack.pop() {
        if out.len() >= MAX_INDEX_ENTRIES {
            break;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            if out.len() >= MAX_INDEX_ENTRIES {
                break;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if is_ignored_noise(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let is_symlink = ft.is_symlink();
            let is_dir = ft.is_dir();
            if is_dir && is_skipped_dir(&name) {
                continue;
            }
            // [ID 5.4] Windows FindNextFileW 메타데이터 재활용 -> 추가 디스크 syscall 0회
            let meta = if is_symlink {
                std::fs::symlink_metadata(&path)
            } else {
                entry.metadata()
            };
            let Ok(meta) = meta else {
                continue;
            };

            let path_str = path.to_string_lossy().to_string();
            let rel = compute_relative_path(&path, root, &name);
            let extension = if is_dir {
                None
            } else {
                path.extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
            };
            let name_lower = name.to_lowercase();
            let chosung = extract_chosung(&name);
            let key = norm_path_key(&path_str);

            out.push((
                key,
                IndexedItem {
                    entry: FsEntry {
                        name,
                        path: path_str,
                        is_dir,
                        extension,
                        size: if is_dir { 0 } else { meta.len() },
                        modified_ms: system_time_to_ms(meta.modified()),
                        created_ms: system_time_to_ms(meta.created()),
                        is_cloud_placeholder: is_cloud_placeholder_from_meta(&meta),
                    },
                    name_lower,
                    chosung,
                    relative_path: rel,
                    top_card_path: top_card.to_string(),
                },
            ));

            if is_dir && depth < MAX_INDEX_DEPTH && !is_symlink {
                stack.push((path, depth + 1));
            }
        }
    }
}

// [ID 5.4] 단일 루트 고속 인덱스 빌드 (Windows WIN32_FIND_DATAW 1회 조회 재활용 -> 기존 대비 5~10배 가속)
fn build_root_index(root: &Path) -> Result<RootIndex, String> {
    if !root.exists() {
        return Err(format!("검색 경로가 존재하지 않습니다: {}", root.display()));
    }

    let root_str = root.to_string_lossy().to_string();
    let mut items = HashMap::with_capacity(1024);
    let mut stack: Vec<(PathBuf, usize, Option<String>)> = vec![(root.to_path_buf(), 0, None)];

    while let Some((dir, depth, top_card)) = stack.pop() {
        if items.len() >= MAX_INDEX_ENTRIES {
            break;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };

        for entry in read_dir.flatten() {
            if items.len() >= MAX_INDEX_ENTRIES {
                break;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if is_ignored_noise(&name) {
                continue;
            }

            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let is_symlink = ft.is_symlink();
            let is_dir = ft.is_dir();
            if is_dir && is_skipped_dir(&name) {
                continue;
            }

            let meta = if is_symlink {
                std::fs::symlink_metadata(&path)
            } else {
                entry.metadata()
            };
            let Ok(meta) = meta else {
                continue;
            };

            let path_str = path.to_string_lossy().to_string();
            let card_path = match (&top_card, depth, is_dir) {
                (Some(existing), _, _) => existing.clone(),
                (None, 0, true) => path_str.clone(),
                (None, 0, false) => root_str.clone(),
                _ => root_str.clone(),
            };

            let rel = compute_relative_path(&path, root, &name);
            let extension = if is_dir {
                None
            } else {
                path.extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
            };

            let name_lower = name.to_lowercase();
            let chosung = extract_chosung(&name);
            let key = norm_path_key(&path_str);

            items.insert(
                key,
                IndexedItem {
                    entry: FsEntry {
                        name,
                        path: path_str,
                        is_dir,
                        extension,
                        size: if is_dir { 0 } else { meta.len() },
                        modified_ms: system_time_to_ms(meta.modified()),
                        created_ms: system_time_to_ms(meta.created()),
                        is_cloud_placeholder: is_cloud_placeholder_from_meta(&meta),
                    },
                    name_lower,
                    chosung,
                    relative_path: rel,
                    top_card_path: card_path.clone(),
                },
            );

            if is_dir && depth < MAX_INDEX_DEPTH && !is_symlink {
                stack.push((path, depth + 1, Some(card_path)));
            }
        }
    }

    Ok(RootIndex {
        root_path: root_str,
        last_used_ms: now_ms(),
        verified_this_session: true,
        items,
    })
}
