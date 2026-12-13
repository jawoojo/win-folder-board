use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::search::SearchIndexState;

// [ID 3.9] 단일 루트당 감시할 1단계 하위 폴더 상한 -> C:\ 같은 거대 경로에서 OS 감시 핸들 고갈 방지
const MAX_WATCHED_SUBDIRS: usize = 80;
// [ID 3.9] 연속 파일 이벤트 디바운스 간격 -> 오피스/브라우저 임시파일 생성·이름변경 연타를 1회 갱신으로 병합
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(180);
// [ID 5.4] 대량 변경(압축 해제 등) 안전밸브 -> 임계치 초과 시 개별 패치 대신 백그라운드 무중단 스왑
const MAX_INCREMENTAL_PATCH_PATHS: usize = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsChangedPayload {
    pub watched_roots: Vec<String>,
}

// [ID 3.9] 실시간 디렉토리 감시자 전역 상태
// -> 활성 탭(및 2분할 보조 탭)의 루트와 1단계 하위 폴더를 NonRecursive로 감시하여 저부하·실시간 반영 달성
pub struct DirWatcherState {
    watcher: Mutex<Option<RecommendedWatcher>>,
    watched_paths: Mutex<HashSet<PathBuf>>,
    watched_roots: Arc<Mutex<Vec<String>>>,
    debounce_tx: mpsc::Sender<Vec<PathBuf>>,
}

impl DirWatcherState {
    pub fn new(app: AppHandle) -> Self {
        let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
        let watched_roots = Arc::new(Mutex::new(Vec::<String>::new()));
        let roots_for_thread = Arc::clone(&watched_roots);

        // [ID 3.9 / 5.4] 비동기 180ms 디바운스 배치 스레드 -> 중복 경로 제거 후 검색 수첩 부분 화이트칠 + UI 1회 통지
        std::thread::spawn(move || {
            while let Ok(initial_paths) = rx.recv() {
                let mut changed_paths: HashSet<PathBuf> = initial_paths.into_iter().collect();
                let deadline = Instant::now() + DEBOUNCE_WINDOW;
                loop {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    match rx.recv_timeout(remaining) {
                        Ok(more_paths) => {
                            changed_paths.extend(more_paths);
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => break,
                        Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                }

                let roots = roots_for_thread
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();

                if !roots.is_empty() {
                    if let Some(search_idx) = app.try_state::<SearchIndexState>() {
                        if changed_paths.is_empty()
                            || changed_paths.len() > MAX_INCREMENTAL_PATCH_PATHS
                        {
                            search_idx.refresh_roots_background(&roots);
                        } else {
                            let batch: Vec<PathBuf> = changed_paths.into_iter().collect();
                            search_idx.patch_changed_paths(&batch);
                        }
                    }
                    let _ = app.emit("fs-changed", FsChangedPayload { watched_roots: roots });
                }
            }
        });

        Self {
            watcher: Mutex::new(None),
            watched_paths: Mutex::new(HashSet::new()),
            watched_roots,
            debounce_tx: tx,
        }
    }

    // [ID 3.9] 감시 대상 루트 목록 갱신 -> 기존 감시 해제 후 새 루트 + 1단계 하위 폴더만 안전하게 등록
    pub fn set_roots(&self, roots: Vec<String>, extra_subfolders: Vec<String>) -> Result<(), String> {
        let mut target_paths = HashSet::new();
        let mut clean_roots = Vec::new();

        for root_str in roots {
            let root = PathBuf::from(&root_str);
            if !root.is_dir() {
                continue;
            }
            clean_roots.push(root_str);
            target_paths.insert(root.clone());

            if let Ok(entries) = std::fs::read_dir(&root) {
                let mut count = 0usize;
                for entry in entries.flatten() {
                    if count >= MAX_WATCHED_SUBDIRS {
                        break;
                    }
                    let path = entry.path();
                    if path.is_dir() {
                        target_paths.insert(path);
                        count += 1;
                    }
                }
            }
        }

        for sub in extra_subfolders {
            let path = PathBuf::from(sub);
            if path.is_dir() {
                target_paths.insert(path);
            }
        }

        if let Ok(mut guard) = self.watched_roots.lock() {
            *guard = clean_roots;
        }

        let mut watcher_guard = self
            .watcher
            .lock()
            .map_err(|_| "감시자 잠금 획득 실패".to_string())?;
        let mut current_paths = self
            .watched_paths
            .lock()
            .map_err(|_| "감시 경로 잠금 획득 실패".to_string())?;

        // 최초 호출 시 OS 네이티브 감시자 지연 생성
        if watcher_guard.is_none() {
            let tx = self.debounce_tx.clone();
            let watcher = RecommendedWatcher::new(
                move |res: notify::Result<notify::Event>| {
                    if let Ok(event) = res {
                        let relevant = matches!(
                            event.kind,
                            EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(_) | EventKind::Any
                        );
                        if relevant {
                            let _ = tx.send(event.paths);
                        }
                    }
                },
                Config::default(),
            )
            .map_err(|e| format!("폴더 감시자 초기화 실패: {e}"))?;
            *watcher_guard = Some(watcher);
        }

        let Some(watcher) = watcher_guard.as_mut() else {
            return Ok(());
        };

        // 제거된 경로 언워치
        let to_remove: Vec<PathBuf> = current_paths
            .difference(&target_paths)
            .cloned()
            .collect();
        for path in to_remove {
            let _ = watcher.unwatch(&path);
            current_paths.remove(&path);
        }

        // 신규 경로 NonRecursive 감시 등록
        let to_add: Vec<PathBuf> = target_paths
            .difference(&current_paths)
            .cloned()
            .collect();
        for path in to_add {
            if watch_non_recursive(watcher, &path).is_ok() {
                current_paths.insert(path);
            }
        }

        Ok(())
    }
}

fn watch_non_recursive(watcher: &mut RecommendedWatcher, path: &Path) -> notify::Result<()> {
    watcher.watch(path, RecursiveMode::NonRecursive)
}
