use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::models::{FsEntry, PathRemap, SearchHit};
use crate::storage;

// [ID 5.4] 내 작업공간 전체 초고속 검색 안전 상한 -> 루트당 6만 건·최대 24개 루트 보관으로 메모리·속도 균형 유지
const MAX_INDEX_DEPTH: usize = 8;
const MAX_INDEX_ENTRIES: usize = 60_000;
const MAX_SEARCH_RESULTS: usize = 100;
// [ID 5.4] 디스크 캐시 보관 루트 상한 & 5초 디바운스 저장 -> SSD 쓰기 최소화 + 재시작 0ms 전체 검색
const MAX_CACHED_ROOTS: usize = 24;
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
    relative_lower: String,
    display_rel: String,
    display_rel_lower: String,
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
                            let relative_lower = p.relative_path.to_lowercase();
                            let display_rel =
                                format_workspace_relative_path(&root.root_path, &p.relative_path);
                            let display_rel_lower = display_rel.to_lowercase();
                            items.insert(
                                item_key,
                                IndexedItem {
                                    entry: p.entry,
                                    name_lower,
                                    chosung,
                                    relative_path: p.relative_path,
                                    relative_lower,
                                    display_rel,
                                    display_rel_lower,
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

    // [ID 5.4] 탭 진입 시 백그라운드 선행 워밍업
    // -> 이미 세션 내 검증된 상위 루트(예: 바탕화면)에 포함되거나 상위 루트가 빌드 중이면 중복 스캔 0회로 즉시 건너뜀
    pub fn warm_up_root(&self, root_path: &str) {
        let root_str = root_path.to_string();
        let root_key = norm_path_key(&root_str);
        if root_key.is_empty() {
            return;
        }

        let covered_by_verified = self
            .inner
            .cache
            .read()
            .ok()
            .map(|map| {
                map.iter().any(|(rk, idx)| {
                    idx.verified_this_session
                        && (rk == &root_key || is_strict_descendant(&root_key, rk))
                })
            })
            .unwrap_or(false);

        if covered_by_verified {
            return;
        }

        let covered_by_building = self
            .inner
            .building_roots
            .lock()
            .ok()
            .map(|building| {
                building
                    .iter()
                    .any(|bk| bk == &root_key || is_strict_descendant(&root_key, bk))
            })
            .unwrap_or(false);

        if covered_by_building {
            return;
        }

        self.spawn_background_rebuild(root_str);
    }

    // [ID 5.4] 내 작업공간 전체(사용자 주요 폴더 + 즐겨찾기 + 추가 검색 폴더) 백그라운드 순차 1회 예열
    // -> 스레드 폭주를 막기 위해 단일 백그라운드 워커가 미검증 루트만 차례대로 색인·캐싱
    pub fn warm_up_workspace_roots(&self, extra_roots: &[String]) {
        let roots = resolve_workspace_roots(extra_roots);
        self.spawn_sequential_warmup(roots);
    }

    fn spawn_sequential_warmup(&self, roots: Vec<String>) {
        if roots.is_empty() {
            return;
        }

        let mut queued: Vec<(String, String)> = Vec::new();
        {
            let Ok(cache) = self.inner.cache.read() else {
                return;
            };
            let Ok(mut building) = self.inner.building_roots.lock() else {
                return;
            };
            for r in roots {
                let rk = norm_path_key(&r);
                if rk.is_empty() {
                    continue;
                }
                let covered_verified = cache.iter().any(|(ck, idx)| {
                    idx.verified_this_session && (ck == &rk || is_strict_descendant(&rk, ck))
                });
                if covered_verified {
                    continue;
                }
                let covered_building = building
                    .iter()
                    .any(|bk| bk == &rk || is_strict_descendant(&rk, bk));
                if covered_building {
                    continue;
                }
                if building.insert(rk.clone()) {
                    queued.push((rk, r));
                }
            }
        }

        if queued.is_empty() {
            return;
        }

        let this = self.clone();
        std::thread::spawn(move || {
            for (rk, r_str) in queued {
                let built = build_root_index(Path::new(&r_str));
                if let Ok(index) = built {
                    this.store_built_index(index);
                }
                if let Ok(mut building) = this.inner.building_roots.lock() {
                    building.remove(&rk);
                }
            }
        });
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
            // [ID 5.4] 상위 루트가 구축되면 기존에 중복 캐싱돼 있던 하위 자식 루트 사전을 자동 정리
            map.retain(|k, _| !is_strict_descendant(k, &root_key));
            map.insert(root_key, Arc::new(index));
            trim_oldest_roots(&mut map);
        }
        self.schedule_disk_save();
    }

    // [ID 5.4] 현재 폴더 하위 1~5ms 초고속 비동기 검색
    // -> 이미 메모리에 있는 상위 루트 사전(예: 바탕화면)이 있으면 디스크 재스캔 0회로 하위 경로만 즉시 필터링
    pub fn search(
        &self,
        root_path: &str,
        query: &str,
        korean_qwerty: bool,
    ) -> Result<Vec<SearchHit>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        self.wait_for_disk_load();

        let root_key = norm_path_key(root_path);
        let (exact_opt, ancestor_opt) = {
            let map = self
                .inner
                .cache
                .read()
                .map_err(|_| "검색 인덱스 읽기 잠금 실패".to_string())?;
            let exact = map.get(&root_key).cloned();
            let ancestor = if exact.is_none() {
                map.iter()
                    .filter(|(rk, _)| is_strict_descendant(&root_key, rk))
                    .max_by_key(|(rk, _)| rk.len())
                    .map(|(_, idx)| Arc::clone(idx))
            } else {
                None
            };
            (exact, ancestor)
        };

        if let Some(existing) = exact_opt {
            if !existing.verified_this_session {
                self.spawn_background_rebuild(root_path.to_string());
            }
            return Ok(run_query_against_index(&existing, trimmed, korean_qwerty));
        }

        if let Some(ancestor) = ancestor_opt {
            if !ancestor.verified_this_session {
                self.spawn_background_rebuild(ancestor.root_path.clone());
            }
            return Ok(run_query_against_subtree(
                &ancestor,
                root_path,
                trimmed,
                korean_qwerty,
            ));
        }

        // 상위 사전에도 없는 완전히 새로운 외부 폴더 -> 락 없이 스캔 후 캐시 저장
        let built = build_root_index(Path::new(root_path))?;
        let arc = Arc::new(built);
        if let Ok(mut map) = self.inner.cache.write() {
            map.retain(|k, _| !is_strict_descendant(k, &root_key));
            map.insert(root_key, Arc::clone(&arc));
            trim_oldest_roots(&mut map);
        }
        self.schedule_disk_save();

        Ok(run_query_against_index(&arc, trimmed, korean_qwerty))
    }

    // [ID 5.4 / 5.5] 내 작업공간 전체 초고속 검색 (사용자 주요 폴더 + 즐겨찾기 + 추가 검색 폴더 + 현재 탭)
    // -> 중복/중첩 루트 자동 병합 + 결과 경로 중복 제거 + 현재 폴더 하위 항목 우선 가산점(+80)
    pub fn search_workspace(
        &self,
        active_root: &str,
        extra_roots: &[String],
        query: &str,
        korean_qwerty: bool,
    ) -> Result<Vec<SearchHit>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        self.wait_for_disk_load();

        let mut raw_roots = default_workspace_search_roots();
        raw_roots.extend(extra_roots.iter().cloned());
        if !active_root.trim().is_empty() {
            raw_roots.push(active_root.to_string());
        }
        let target_roots = dedupe_roots(&raw_roots);

        let active_norm = norm_path_key(active_root);
        let mut indexes: Vec<Arc<RootIndex>> = Vec::new();
        let mut to_warmup: Vec<String> = Vec::new();
        let mut active_covered = false;

        {
            let map = self
                .inner
                .cache
                .read()
                .map_err(|_| "검색 인덱스 읽기 잠금 실패".to_string())?;
            for r in &target_roots {
                let rk = norm_path_key(r);
                if let Some(existing) = map.get(&rk) {
                    if !existing.verified_this_session {
                        to_warmup.push(r.clone());
                    }
                    if !active_norm.is_empty()
                        && (active_norm == rk || is_strict_descendant(&active_norm, &rk))
                    {
                        active_covered = true;
                    }
                    indexes.push(Arc::clone(existing));
                } else {
                    to_warmup.push(r.clone());
                }
            }
        }

        // 현재 열려 있는 폴더가 아직 캐시에 없다면 최소한 현재 폴더만 즉시 색인해 첫 검색 공백 방지
        if !active_covered && !active_norm.is_empty() {
            if let Ok(built) = build_root_index(Path::new(active_root)) {
                let arc = Arc::new(built);
                if let Ok(mut map) = self.inner.cache.write() {
                    map.insert(active_norm.clone(), Arc::clone(&arc));
                    trim_oldest_roots(&mut map);
                }
                self.schedule_disk_save();
                indexes.push(arc);
            }
        }

        if !to_warmup.is_empty() {
            self.spawn_sequential_warmup(to_warmup);
        }

        Ok(run_query_against_workspace(
            &indexes,
            active_root,
            trimmed,
            korean_qwerty,
        ))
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
                                            let next_rel =
                                                compute_relative_path(child_p, root_path, &child.entry.name);
                                            child.entry.path = rewritten.clone();
                                            child.relative_lower = next_rel.to_lowercase();
                                            child.display_rel =
                                                format_workspace_relative_path(&root_path_str, &next_rel);
                                            child.display_rel_lower = child.display_rel.to_lowercase();
                                            child.relative_path = next_rel;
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

struct PreparedToken {
    lower: String,
    chosung: String,
    is_chosung: bool,
    ko: Option<(String, String, bool)>,
}

fn prepare_token(raw: &str, korean_qwerty: bool) -> PreparedToken {
    let lower = raw.to_lowercase();
    let chosung = extract_chosung(&lower);
    let is_chosung = is_pure_or_mixed_chosung(&lower);
    let ko = if korean_qwerty && raw.chars().any(|c| c.is_ascii_alphabetic()) {
        let converted = qwerty_to_hangul(raw);
        if converted != lower && !converted.is_empty() {
            let ko_chosung = extract_chosung(&converted);
            let ko_is_chosung = is_pure_or_mixed_chosung(&converted);
            Some((converted, ko_chosung, ko_is_chosung))
        } else {
            None
        }
    } else {
        None
    };
    PreparedToken {
        lower,
        chosung,
        is_chosung,
        ko,
    }
}

fn score_item_for_query(
    item: &IndexedItem,
    rel_lower: &str,
    q_lower: &str,
    q_chosung: &str,
    is_chosung_query: bool,
    penalty: i32,
) -> (i32, bool) {
    let (raw, matched_in_name) = if item.name_lower == q_lower {
        (1000, true)
    } else if item.name_lower.starts_with(q_lower) {
        (800, true)
    } else if item.name_lower.contains(q_lower) {
        (600, true)
    } else if is_chosung_query && !q_chosung.is_empty() {
        if item.chosung.starts_with(q_chosung) {
            (520, true)
        } else if item.chosung.contains(q_chosung) {
            (420, true)
        } else {
            (0, false)
        }
    } else if rel_lower.contains(q_lower) {
        (260, false)
    } else {
        (0, false)
    };
    if raw > 0 {
        ((raw - penalty).max(1), matched_in_name)
    } else {
        (0, false)
    }
}

fn score_item_for_token(item: &IndexedItem, rel_lower: &str, tok: &PreparedToken) -> (i32, bool) {
    let (mut best, mut in_name) =
        score_item_for_query(item, rel_lower, &tok.lower, &tok.chosung, tok.is_chosung, 0);
    if let Some((ref ko_lower, ref ko_chosung, ko_is_chosung)) = tok.ko {
        let (ko_score, ko_in_name) =
            score_item_for_query(item, rel_lower, ko_lower, ko_chosung, ko_is_chosung, 35);
        if ko_score > best {
            best = ko_score;
            in_name = ko_in_name;
        }
    }
    (best, in_name)
}

// [ID 5.4 / 5.5] 공백 구분 순서 무관 다중 키워드 AND 검색 (+ 토큰별 초성·영타 두벌식 보정)
// -> "생활 학교", "학교 생활", "2026 기재", "ㅎㄱ ㄱㅈ" 모두 "2026 학교생활기록부 기재요령"을 즉시 매칭
fn run_query_against_index(
    root_index: &RootIndex,
    trimmed: &str,
    korean_qwerty: bool,
) -> Vec<SearchHit> {
    let tokens: Vec<PreparedToken> = trimmed
        .split_whitespace()
        .map(|t| prepare_token(t, korean_qwerty))
        .collect();
    if tokens.is_empty() {
        return Vec::new();
    }

    let full_token = if tokens.len() > 1 {
        Some(prepare_token(trimmed, korean_qwerty))
    } else {
        None
    };

    let mut scored: Vec<(i32, &IndexedItem)> = Vec::new();

    for item in root_index.items.values() {
        let rel_lower = item.relative_lower.as_str();

        let score = if tokens.len() == 1 {
            score_item_for_token(item, &rel_lower, &tokens[0]).0
        } else {
            let mut sum = 0i32;
            let mut all_matched = true;
            let mut all_in_name = true;

            for tok in &tokens {
                let (s, in_name) = score_item_for_token(item, &rel_lower, tok);
                if s == 0 {
                    all_matched = false;
                    break;
                }
                sum += s;
                if !in_name {
                    all_in_name = false;
                }
            }

            if !all_matched {
                0
            } else {
                let mut total = sum / (tokens.len() as i32);
                if all_in_name {
                    total += 220;
                }
                if let Some(ref full) = full_token {
                    let (full_s, _) = score_item_for_token(item, &rel_lower, full);
                    if full_s > 0 {
                        total = total.max(full_s + 120);
                    }
                }
                total
            }
        };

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

// [ID 5.4] 상위 루트 사전(예: 바탕화면)에서 특정 하위 폴더(예: 바탕화면\업무)만 0-스캔 메모리 필터링
fn run_query_against_subtree(
    ancestor_index: &RootIndex,
    sub_root: &str,
    trimmed: &str,
    korean_qwerty: bool,
) -> Vec<SearchHit> {
    let tokens: Vec<PreparedToken> = trimmed
        .split_whitespace()
        .map(|t| prepare_token(t, korean_qwerty))
        .collect();
    if tokens.is_empty() {
        return Vec::new();
    }

    let full_token = if tokens.len() > 1 {
        Some(prepare_token(trimmed, korean_qwerty))
    } else {
        None
    };

    let sub_root_norm = norm_path_key(sub_root);
    let sub_prefix = descendant_prefix(&sub_root_norm);
    let sub_root_path = Path::new(sub_root);
    let mut scored: Vec<(i32, &IndexedItem)> = Vec::new();

    for (item_key, item) in &ancestor_index.items {
        if !item_key.starts_with(&sub_prefix) {
            continue;
        }
        let rel_lower = &item_key[sub_prefix.len()..];

        let score = if tokens.len() == 1 {
            score_item_for_token(item, rel_lower, &tokens[0]).0
        } else {
            let mut sum = 0i32;
            let mut all_matched = true;
            let mut all_in_name = true;

            for tok in &tokens {
                let (s, in_name) = score_item_for_token(item, rel_lower, tok);
                if s == 0 {
                    all_matched = false;
                    break;
                }
                sum += s;
                if !in_name {
                    all_in_name = false;
                }
            }

            if !all_matched {
                0
            } else {
                let mut total = sum / (tokens.len() as i32);
                if all_in_name {
                    total += 220;
                }
                if let Some(ref full) = full_token {
                    let (full_s, _) = score_item_for_token(item, rel_lower, full);
                    if full_s > 0 {
                        total = total.max(full_s + 120);
                    }
                }
                total
            }
        };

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
        .map(|(_, item)| {
            let item_p = Path::new(&item.entry.path);
            SearchHit {
                entry: item.entry.clone(),
                relative_path: compute_relative_path(item_p, sub_root_path, &item.entry.name),
                top_card_path: compute_top_card_path(
                    item_p,
                    sub_root_path,
                    sub_root,
                    item.entry.is_dir,
                ),
            }
        })
        .collect()
}

// [ID 5.4] 다중 루트(내 작업공간 전체) 통합 검색 -> 중복 경로 제거 + 현재 폴더 가산점 + 사전 계산 소문자 경로 재활용
fn run_query_against_workspace(
    indexes: &[Arc<RootIndex>],
    active_root: &str,
    trimmed: &str,
    korean_qwerty: bool,
) -> Vec<SearchHit> {
    let tokens: Vec<PreparedToken> = trimmed
        .split_whitespace()
        .map(|t| prepare_token(t, korean_qwerty))
        .collect();
    if tokens.is_empty() || indexes.is_empty() {
        return Vec::new();
    }

    let full_token = if tokens.len() > 1 {
        Some(prepare_token(trimmed, korean_qwerty))
    } else {
        None
    };

    let active_norm = norm_path_key(active_root);
    let active_path_ref = Path::new(active_root);
    // 경로 중복 제거: 동일 파일이 여러 루트에 걸칠 경우 최고 점수 1건만 유지
    let mut best_by_path: HashMap<String, (i32, SearchHit, String)> = HashMap::new();

    for root_index in indexes {
        for (item_norm, item) in &root_index.items {
            let rel_lower = item.display_rel_lower.as_str();

            let base_score = if tokens.len() == 1 {
                score_item_for_token(item, rel_lower, &tokens[0]).0
            } else {
                let mut sum = 0i32;
                let mut all_matched = true;
                let mut all_in_name = true;

                for tok in &tokens {
                    let (s, in_name) = score_item_for_token(item, rel_lower, tok);
                    if s == 0 {
                        all_matched = false;
                        break;
                    }
                    sum += s;
                    if !in_name {
                        all_in_name = false;
                    }
                }

                if !all_matched {
                    0
                } else {
                    let mut total = sum / (tokens.len() as i32);
                    if all_in_name {
                        total += 220;
                    }
                    if let Some(ref full) = full_token {
                        let (full_s, _) = score_item_for_token(item, rel_lower, full);
                        if full_s > 0 {
                            total = total.max(full_s + 120);
                        }
                    }
                    total
                }
            };

            if base_score <= 0 {
                continue;
            }

            let in_active = !active_norm.is_empty() && is_strict_descendant(item_norm, &active_norm);
            let final_score = if in_active { base_score + 80 } else { base_score };

            if let Some((prev_score, _, _)) = best_by_path.get(item_norm) {
                if *prev_score >= final_score {
                    continue;
                }
            }

            let top_card_path = if in_active {
                compute_top_card_path(
                    Path::new(&item.entry.path),
                    active_path_ref,
                    active_root,
                    item.entry.is_dir,
                )
            } else {
                item.top_card_path.clone()
            };

            best_by_path.insert(
                item_norm.clone(),
                (
                    final_score,
                    SearchHit {
                        entry: item.entry.clone(),
                        relative_path: item.display_rel.clone(),
                        top_card_path,
                    },
                    item.name_lower.clone(),
                ),
            );
        }
    }

    let mut scored: Vec<(i32, SearchHit, String)> = best_by_path.into_values().collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.entry.modified_ms.cmp(&a.1.entry.modified_ms))
            .then_with(|| a.2.cmp(&b.2))
    });

    scored
        .into_iter()
        .take(MAX_SEARCH_RESULTS)
        .map(|(_, hit, _)| hit)
        .collect()
}

// [ID 5.4] 검색·실시간 감시 공용 작업공간 최종 루트 목록 계산 (기본 주요 폴더 + 즐겨찾기/추가 폴더 중첩 제거)
pub(crate) fn resolve_workspace_roots(extra_roots: &[String]) -> Vec<String> {
    let mut combined = default_workspace_search_roots();
    combined.extend(extra_roots.iter().cloned());
    dedupe_roots(&combined)
}

// [ID 5.4] 내 작업공간 기본 검색 루트 (관리자 권한 불필요 · 시스템 폴더 노이즈 제외)
fn default_workspace_search_roots() -> Vec<String> {
    let candidates = [
        dirs::desktop_dir(),
        dirs::document_dir(),
        dirs::download_dir(),
        dirs::picture_dir(),
        dirs::video_dir(),
        dirs::audio_dir(),
    ];
    candidates
        .into_iter()
        .flatten()
        .filter(|p| p.is_dir())
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

// [ID 5.4] 중복·상하위 중첩 검색 루트 병합 -> 상위 폴더가 이미 포함되면 하위 루트 중복 스캔 차단
fn dedupe_roots(raw_roots: &[String]) -> Vec<String> {
    let mut normalized: Vec<(String, String)> = raw_roots
        .iter()
        .map(|r| (r.trim().to_string(), norm_path_key(r.trim())))
        .filter(|(raw, norm)| !norm.is_empty() && Path::new(raw).is_dir())
        .collect();
    normalized.sort_by(|a, b| a.1.len().cmp(&b.1.len()).then_with(|| a.1.cmp(&b.1)));

    let mut kept: Vec<(String, String)> = Vec::new();
    for (raw, norm) in normalized {
        let covered = kept
            .iter()
            .any(|(_, k_norm)| norm == *k_norm || is_strict_descendant(&norm, k_norm));
        if !covered {
            kept.push((raw, norm));
        }
    }
    kept.into_iter().map(|(raw, _)| raw).collect()
}

// [ID 5.4 / 5.6] 전체 검색 결과 경로 표시 -> 소속 루트명 포함(예: Desktop\업무\파일.hwp, D:\자료\파일.hwp)
fn format_workspace_relative_path(root_path: &str, rel_path: &str) -> String {
    let p = Path::new(root_path);
    let prefix = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| root_path.trim_end_matches(['\\', '/']).to_string());
    if prefix.is_empty() {
        return rel_path.to_string();
    }
    if rel_path.is_empty() {
        return prefix;
    }
    #[cfg(target_os = "windows")]
    {
        format!("{prefix}\\{rel_path}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("{prefix}/{rel_path}")
    }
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

// [ID 5.5] 표준 두벌식(KS X 5002) 영문 QWERTY -> 한글 조합 오토마타
// -> 영문 상태에서 오타 입력(wnrks -> 주간, wrrq -> ㅈㄱㅂㄱ, tlfgod -> 실행) 시 지우고 다시 치지 않아도 즉시 매칭
fn qwerty_to_hangul(input: &str) -> String {
    #[derive(Clone, Copy)]
    enum Jamo {
        Consonant(u32), // 초성 인덱스 0..18
        Vowel(u32),     // 중성 인덱스 0..20
    }

    fn map_key(ch: char) -> Option<Jamo> {
        match ch {
            'r' => Some(Jamo::Consonant(0)),  // ㄱ
            'R' => Some(Jamo::Consonant(1)),  // ㄲ
            's' | 'S' => Some(Jamo::Consonant(2)),  // ㄴ
            'e' => Some(Jamo::Consonant(3)),  // ㄷ
            'E' => Some(Jamo::Consonant(4)),  // ㄸ
            'f' | 'F' => Some(Jamo::Consonant(5)),  // ㄹ
            'a' | 'A' => Some(Jamo::Consonant(6)),  // ㅁ
            'q' => Some(Jamo::Consonant(7)),  // ㅂ
            'Q' => Some(Jamo::Consonant(8)),  // ㅃ
            't' => Some(Jamo::Consonant(9)),  // ㅅ
            'T' => Some(Jamo::Consonant(10)), // ㅆ
            'd' | 'D' => Some(Jamo::Consonant(11)), // ㅇ
            'w' => Some(Jamo::Consonant(12)), // ㅈ
            'W' => Some(Jamo::Consonant(13)), // ㅉ
            'c' | 'C' => Some(Jamo::Consonant(14)), // ㅊ
            'z' | 'Z' => Some(Jamo::Consonant(15)), // ㅋ
            'x' | 'X' => Some(Jamo::Consonant(16)), // ㅌ
            'v' | 'V' => Some(Jamo::Consonant(17)), // ㅍ
            'g' | 'G' => Some(Jamo::Consonant(18)), // ㅎ
            'k' | 'K' => Some(Jamo::Vowel(0)),  // ㅏ
            'o' => Some(Jamo::Vowel(1)),        // ㅐ
            'i' | 'I' => Some(Jamo::Vowel(2)),  // ㅑ
            'O' => Some(Jamo::Vowel(3)),        // ㅒ
            'j' | 'J' => Some(Jamo::Vowel(4)),  // ㅓ
            'p' => Some(Jamo::Vowel(5)),        // ㅔ
            'u' | 'U' => Some(Jamo::Vowel(6)),  // ㅕ
            'P' => Some(Jamo::Vowel(7)),        // ㅖ
            'h' | 'H' => Some(Jamo::Vowel(8)),  // ㅗ
            'y' | 'Y' => Some(Jamo::Vowel(12)), // ㅛ
            'n' | 'N' => Some(Jamo::Vowel(13)), // ㅜ
            'b' | 'B' => Some(Jamo::Vowel(17)), // ㅠ
            'm' | 'M' => Some(Jamo::Vowel(18)), // ㅡ
            'l' | 'L' => Some(Jamo::Vowel(20)), // ㅣ
            _ => None,
        }
    }

    fn combine_vowel(v1: u32, v2: u32) -> Option<u32> {
        match (v1, v2) {
            (8, 0) => Some(9),   // ㅗ + ㅏ = ㅘ
            (8, 1) => Some(10),  // ㅗ + ㅐ = ㅙ
            (8, 20) => Some(11), // ㅗ + ㅣ = ㅚ
            (13, 4) => Some(14), // ㅜ + ㅓ = ㅝ
            (13, 5) => Some(15), // ㅜ + ㅔ = ㅞ
            (13, 20) => Some(16),// ㅜ + ㅣ = ㅟ
            (18, 20) => Some(19),// ㅡ + ㅣ = ㅢ
            _ => None,
        }
    }

    // 초성 인덱스(0..18) -> 단일 종성 인덱스(1..27), ㄸ/ㅃ/ㅉ는 종성 불가
    fn cho_to_jong(cho: u32) -> Option<u32> {
        match cho {
            0 => Some(1),   // ㄱ
            1 => Some(2),   // ㄲ
            2 => Some(4),   // ㄴ
            3 => Some(7),   // ㄷ
            5 => Some(8),   // ㄹ
            6 => Some(16),  // ㅁ
            7 => Some(17),  // ㅂ
            9 => Some(19),  // ㅅ
            10 => Some(20), // ㅆ
            11 => Some(21), // ㅇ
            12 => Some(22), // ㅈ
            14 => Some(23), // ㅊ
            15 => Some(24), // ㅋ
            16 => Some(25), // ㅌ
            17 => Some(26), // ㅍ
            18 => Some(27), // ㅎ
            _ => None,
        }
    }

    fn combine_jong(j1: u32, cho2: u32) -> Option<u32> {
        match (j1, cho2) {
            (1, 9) => Some(3),   // ㄱ + ㅅ = ㄳ
            (4, 12) => Some(5),  // ㄴ + ㅈ = ㄵ
            (4, 18) => Some(6),  // ㄴ + ㅎ = ㄶ
            (8, 0) => Some(9),   // ㄹ + ㄱ = ㄺ
            (8, 6) => Some(10),  // ㄹ + ㅁ = ㄻ
            (8, 7) => Some(11),  // ㄹ + ㅂ = ㄼ
            (8, 9) => Some(12),  // ㄹ + ㅅ = ㄽ
            (8, 16) => Some(13), // ㄹ + ㅌ = ㄾ
            (8, 17) => Some(14), // ㄹ + ㅍ = ㄿ
            (8, 18) => Some(15), // ㄹ + ㅎ = ㅀ
            (17, 9) => Some(18), // ㅂ + ㅅ = ㅄ
            _ => None,
        }
    }

    // 종성 분리 (모음이 뒤따를 때 도깨비불 현상: (남는 종성, 다음 초성))
    fn split_jong(jong: u32) -> (u32, u32) {
        match jong {
            1 => (0, 0),   // ㄱ
            2 => (0, 1),   // ㄲ
            3 => (1, 9),   // ㄳ -> ㄱ, ㅅ
            4 => (0, 2),   // ㄴ
            5 => (4, 12),  // ㄵ -> ㄴ, ㅈ
            6 => (4, 18),  // ㄶ -> ㄴ, ㅎ
            7 => (0, 3),   // ㄷ
            8 => (0, 5),   // ㄹ
            9 => (8, 0),   // ㄺ -> ㄹ, ㄱ
            10 => (8, 6),  // ㄻ -> ㄹ, ㅁ
            11 => (8, 7),  // ㄼ -> ㄹ, ㅂ
            12 => (8, 9),  // ㄽ -> ㄹ, ㅅ
            13 => (8, 16), // ㄾ -> ㄹ, ㅌ
            14 => (8, 17), // ㄿ -> ㄹ, ㅍ
            15 => (8, 18), // ㅀ -> ㄹ, ㅎ
            16 => (0, 6),  // ㅁ
            17 => (0, 7),  // ㅂ
            18 => (17, 9), // ㅄ -> ㅂ, ㅅ
            19 => (0, 9),  // ㅅ
            20 => (0, 10), // ㅆ
            21 => (0, 11), // ㅇ
            22 => (0, 12), // ㅈ
            23 => (0, 14), // ㅊ
            24 => (0, 15), // ㅋ
            25 => (0, 16), // ㅌ
            26 => (0, 17), // ㅍ
            27 => (0, 18), // ㅎ
            _ => (0, 0),
        }
    }

    const VOWEL_COMPAT: [char; 21] = [
        'ㅏ', 'ㅐ', 'ㅑ', 'ㅒ', 'ㅓ', 'ㅔ', 'ㅕ', 'ㅖ', 'ㅗ', 'ㅘ', 'ㅙ', 'ㅚ', 'ㅛ', 'ㅜ', 'ㅝ',
        'ㅞ', 'ㅟ', 'ㅠ', 'ㅡ', 'ㅢ', 'ㅣ',
    ];

    let mut out = String::with_capacity(input.len() * 2);
    let mut cho: Option<u32> = None;
    let mut jung: Option<u32> = None;
    let mut jong: u32 = 0;

    let flush = |out: &mut String, cho: &mut Option<u32>, jung: &mut Option<u32>, jong: &mut u32| {
        match (*cho, *jung) {
            (Some(c), Some(v)) => {
                let code = 0xAC00 + c * 588 + v * 28 + *jong;
                if let Some(ch) = char::from_u32(code) {
                    out.push(ch);
                }
            }
            (Some(c), None) => {
                if let Some(&ch) = HANGUL_CHOSUNG.get(c as usize) {
                    out.push(ch);
                }
            }
            (None, Some(v)) => {
                if let Some(&ch) = VOWEL_COMPAT.get(v as usize) {
                    out.push(ch);
                }
            }
            (None, None) => {}
        }
        *cho = None;
        *jung = None;
        *jong = 0;
    };

    for ch in input.chars() {
        let Some(jamo) = map_key(ch) else {
            flush(&mut out, &mut cho, &mut jung, &mut jong);
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            continue;
        };

        match jamo {
            Jamo::Consonant(c) => match (cho, jung, jong) {
                (None, None, _) => {
                    cho = Some(c);
                }
                (Some(_), None, _) => {
                    flush(&mut out, &mut cho, &mut jung, &mut jong);
                    cho = Some(c);
                }
                (Some(_), Some(_), 0) => {
                    if let Some(j) = cho_to_jong(c) {
                        jong = j;
                    } else {
                        flush(&mut out, &mut cho, &mut jung, &mut jong);
                        cho = Some(c);
                    }
                }
                (Some(_), Some(_), cur_j) => {
                    if let Some(combined) = combine_jong(cur_j, c) {
                        jong = combined;
                    } else {
                        flush(&mut out, &mut cho, &mut jung, &mut jong);
                        cho = Some(c);
                    }
                }
                (None, Some(_), _) => {
                    flush(&mut out, &mut cho, &mut jung, &mut jong);
                    cho = Some(c);
                }
            },
            Jamo::Vowel(v) => match (cho, jung, jong) {
                (None, None, _) => {
                    jung = Some(v);
                }
                (Some(_), None, _) => {
                    jung = Some(v);
                }
                (Some(_), Some(cur_v), 0) => {
                    if let Some(combined) = combine_vowel(cur_v, v) {
                        jung = Some(combined);
                    } else {
                        flush(&mut out, &mut cho, &mut jung, &mut jong);
                        jung = Some(v);
                    }
                }
                (Some(_), Some(_), cur_j) => {
                    let (rem_j, next_c) = split_jong(cur_j);
                    jong = rem_j;
                    flush(&mut out, &mut cho, &mut jung, &mut jong);
                    cho = Some(next_c);
                    jung = Some(v);
                }
                (None, Some(cur_v), _) => {
                    if let Some(combined) = combine_vowel(cur_v, v) {
                        jung = Some(combined);
                    } else {
                        flush(&mut out, &mut cho, &mut jung, &mut jong);
                        jung = Some(v);
                    }
                }
            },
        }
    }

    flush(&mut out, &mut cho, &mut jung, &mut jong);
    out
}

pub(crate) fn is_skipped_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | "node_modules"
            | "target"
            | ".next"
            | "dist"
            | "$recycle.bin"
            | "system volume information"
            | "appdata"
            | "windows"
            | "program files"
            | "program files (x86)"
            | "programdata"
            | "$windows.~bt"
            | ".cache"
            | "__pycache__"
            | ".venv"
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
    let relative_lower = relative_path.to_lowercase();
    let display_rel = format_workspace_relative_path(root_str, &relative_path);
    let display_rel_lower = display_rel.to_lowercase();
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
        relative_lower,
        display_rel,
        display_rel_lower,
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
    let root_str = root.to_string_lossy().to_string();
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
            let relative_lower = rel.to_lowercase();
            let display_rel = format_workspace_relative_path(&root_str, &rel);
            let display_rel_lower = display_rel.to_lowercase();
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
                    relative_lower,
                    display_rel,
                    display_rel_lower,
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
            let relative_lower = rel.to_lowercase();
            let display_rel = format_workspace_relative_path(&root_str, &rel);
            let display_rel_lower = display_rel.to_lowercase();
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
                    relative_lower,
                    display_rel,
                    display_rel_lower,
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
