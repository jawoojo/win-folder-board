use serde::{Deserialize, Serialize};

// [ID 3.1] 파일·폴더 단일 항목 DTO
// -> 프론트엔드 Flow 카드와 상태바에 필요한 메타데이터만 경량 직렬화하여 IPC 오버헤드 최소화
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub extension: Option<String>,
    pub size: u64,
    pub modified_ms: u64,
    pub created_ms: u64,
    // [ID 2.4] 클라우드 플레이스홀더 여부 -> Google Drive/OneDrive 온라인 전용 파일 오실행·강제 다운로드 방어용
    pub is_cloud_placeholder: bool,
}

// [ID 3.2 / 4.9] Flow 카드 단위 섹션 데이터
// -> 루트 직속 파일 카드(is_root_files=true), 1단계 하위 폴더 카드, 폴더 메모 카드(is_memo=true)를 동일 스키마로 렌더링
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCard {
    pub name: String,
    pub path: String,
    pub is_root_files: bool,
    #[serde(default)]
    pub is_memo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memo_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memo_read_only_reason: Option<String>,
    // [ID 4.10] 1열 자세히 보기(Detail View)에서 하위 폴더의 수정일·생성일 표시 및 날짜 정렬용
    #[serde(default)]
    pub modified_ms: u64,
    #[serde(default)]
    pub created_ms: u64,
    pub items: Vec<FsEntry>,
    pub total_count: usize,
}

// [ID 3.3] 보드 1회 로딩 응답 (지연 로딩 단위)
// -> 현재 열린 폴더의 1~2단계만 읽어 '내 PC' 등 거대 경로에서도 0ms급 반응성 보장
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSnapshot {
    pub root_path: String,
    pub root_name: String,
    pub parent_path: Option<String>,
    pub cards: Vec<FolderCard>,
    pub platform: String,
}

// [ID 3.4] 좌측 베이스캠프 사이드바 항목 DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickPlace {
    pub id: String,
    pub label: String,
    pub path: String,
    pub kind: String, // "favorite" | "drive" | "trash"
}

// [ID 3.5] 베이스캠프 초기 데이터 (즐겨찾기 · 내 PC 드라이브 · 휴지통)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BasecampInfo {
    pub favorites: Vec<QuickPlace>,
    pub drives: Vec<QuickPlace>,
    pub default_root: String,
    pub platform: String,
}

// [ID 5.4] 보드 내 초고속 검색 결과 DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub entry: FsEntry,
    pub relative_path: String,
    pub top_card_path: String,
}

// [ID 6.5] 이름 변경·이동 결과 매핑 (핀/형광펜/굵게 경로 자동 추적 + Ctrl+Z 복원용)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathRemap {
    pub old_path: String,
    pub new_path: String,
}

// [ID 3.10] 인라인 주소창 경로 해석 결과 -> 폴더면 그대로 이동, 파일이면 상위 폴더 이동 후 해당 파일 자동 포커스
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNavigationPath {
    pub dir_path: String,
    pub focus_item_path: Option<String>,
}

// [ID 2.2] 네이티브 셸 아이콘 배치 조회 요청 DTO
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeIconRequest {
    pub cache_key: String,
    pub path: String,
    pub is_dir: bool,
    pub extension: Option<String>,
    pub is_cloud_placeholder: bool,
}

// [ID 2.6] OS 시스템 클립보드 파일 목록 DTO (Windows CF_HDROP + Preferred DropEffect 연동)
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardFilesPayload {
    pub mode: String, // "copy" | "cut"
    pub paths: Vec<String>,
}
