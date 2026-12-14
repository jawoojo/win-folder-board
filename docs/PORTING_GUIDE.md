# PORTING_GUIDE.md — 기존 옵시디언 플러그인 자산 재활용 & 구현 로드맵

> **목적**: 기존 옵시디언 플러그인([folder-board](https://github.com/jawoojo/folder-board))에서 이미 검증된 CSS·UX·알고리즘을 **무엇은 그대로 이식(Reuse)**하고, **무엇을 Windows 데스크톱에 맞게 교체(Adapt)**할지 한눈에 정리한 구현 계획서입니다.  
> **시각 기준**: [reference/reference-ui.jpg](./reference/reference-ui.jpg) · **CSS 원본**: [reference/obsidian-plugin-styles.css](./reference/obsidian-plugin-styles.css)

---

## 1. 기존 플러그인 → Win Folder Board 1:1 재활용 매핑표

| 영역 | 원본 플러그인 자산 (`folder-board`) | Win Folder Board 적용 전략 | 비고 |
| :--- | :--- | :--- | :--- |
| **시각 디자인 & 색상 토큰** | `styles.css` (`L1~207`, `L414~600`, `L1519~1588`) | **거의 그대로 이식 (Reuse)** | 순백 배경 + 쿨그레이 카드/열 톤 + 중립 포커스 테두리 + 7색 저채도 파스텔 형광펜(`rgba(..., 0.20~0.24)`) |
| **UI 컨트롤 아이콘** | 옵시디언 내장 Lucide SVG 아이콘 | **경량 인라인 Lucide SVG 모듈로 이식 (Reuse)** | 이모지 전면 제거, `14~16px` `stroke-width: 1.75` 선형 SVG 통일 |
| **Flow 다단 레이아웃 엔진** | `styles.css` (`L230~245`, `L349~465`), `board-view.ts` 가상 윈도우 | **그대로 이식 + 높이 고정 확장 (Reuse + Extend)** | 가로 전용 스크롤 + `break-inside: auto` + `box-decoration-break: slice` + 가상 윈도우 스크롤 + `🔒 높이 강제 고정(스페이서)` |
| **카드 하단 투명 호버 존** | `board-view.ts` / `styles.css` 하단 프리셋·`↕` 핸들 | **이식 + 상대 비율 고도화 (Reuse + Extend)** | 푸터 호버 시에만 노출: `1/3 · 1/2 · 1열 · ∞` + `🔒 고정` + 폴더별 개별 정렬 토글 + `↕ 상대 열 비율(colRatio) 드래그` + 숨은 항목 시 `···` 점 표시 |
| **파일·폴더 강조 & 정리** | `board-view.ts` 핀(`P`), 형광펜(`=`), 굵게(`Ctrl+B`), 자유 순서, 통합 `Ctrl+Z` | **그대로 이식 (Reuse)** | 100% 비파괴, `%APPDATA%\WinFolderBoard\state.json` 영속화 + 14일 유예 GC |
| **키보드 2D 탐색** | `board-view.ts` `↑↓←→`, `Tab`, `1~9`, `U/D`, `PgUp/Dn`, 경계 정지 | **그대로 이식 (Reuse)** | `e.code` 기반 한글 IME 안전 + `O(1)` DOM 포커스 갱신 |
| **파일 열기 동작** | `file-preview-views.ts` (외부 앱 차단 + 우측 편집기) | **데스크톱 탐색기 방식으로 교체 (Adapt)** | `Enter`/더블클릭 → **Windows 기본 앱 즉시 실행** (`Space` 미리보기는 Phase 3) |
| **파일·폴더 아이콘** | `native-sync.ts` (`material-icon-theme` 미러링) | **Windows 네이티브로 교체 (Adapt)** | `SHGetFileInfoW` 원본 셸 아이콘 + 확장자 캐싱 (폴백: 단색 SVG) |
| **우클릭 컨텍스트 메뉴** | 옵시디언 `Menu` + `file-menu` | **0ms 하이브리드 메뉴로 교체 (Adapt)** | 0ms 전용 깔끔 메뉴 + 하단 `Windows 원본 메뉴 더보기` / `Shift+우클릭` 즉시 `IContextMenu` |
| **드래그 앤 드롭** | 보드 내 이동 + 접힌 하위 폴더 `0.58s` 자동 펼침 + 가장자리 자동 스크롤 | **내부 로직 이식 + 외부 OLE 추가 (Reuse + Extend)** | 내부 이동 UX 계승 + 외부 앱(한글·카톡·소통메신저) 첨부용 Win32 `DoDragDrop(CF_HDROP)` |
| **검색** | 보드 내 즉시 필터링 (`/`, `Ctrl+F`) | **Rust 비동기 + 디스크 캐시 + 증분 패치 고도화 (Extend)** | `search-cache.json` 재활용(0ms) + `watcher.rs` 180ms 배치 화이트칠 패치 + 한글 초성 매칭 + 호출 시 Everything 스타일 자동 포커스(`↓`로 보드 진입) |
| **데이터 저장 & 감시** | `data.json` + Obsidian Vault 이벤트 | **Rust `storage.rs` + `notify` 감시자로 교체 (Adapt)** | 원자적 `state.json` + Windows `ReadDirectoryChangesW` / macOS `FSEvents` |

---

## 2. 디자인 토큰 이식 기준 (from `obsidian-plugin-styles.css`)

```css
/* 기본 라이트 톤 (reference-ui.jpg 기준) */
--bg-primary: #ffffff;
--bg-secondary: #f6f7f9;
--bg-column-tint: #f8f9fb;
--bg-hover: rgba(24, 24, 27, 0.055);
--bg-focused-row: rgba(24, 24, 27, 0.075);
--border-subtle: rgba(24, 24, 27, 0.08);
--border-focus-card: rgba(24, 24, 27, 0.22);
--border-focus-row: rgba(24, 24, 27, 0.34);
--text-normal: #1f2328;
--text-muted: #656d76;
--text-faint: #9aa1a9;
--folder-link: #4b7bb8; /* 하위 폴더·계층 구분용 절제된 슬레이트 블루 */

/* 7색 파스텔 형광펜 (원본 플러그인 exact alpha 값) */
--hl-gray:   rgba(24, 24, 27, 0.11);
--hl-yellow: rgba(234, 179, 8, 0.24);
--hl-green:  rgba(34, 197, 94, 0.20);
--hl-blue:   rgba(59, 130, 246, 0.20);
--hl-purple: rgba(168, 85, 247, 0.20);
--hl-pink:   rgba(236, 72, 153, 0.20);
--hl-orange: rgba(249, 115, 22, 0.22);
```

---

## 3. 단계별 구현 계획 & 현재 진행 상태

### 완료된 기반 작업
- [x] **골격 구축**: Tauri v2 (Rust + Vanilla TS/CSS) + `platform/windows.rs` / `macos.rs` 어댑터 분리 + 트레이 상주 + 글로벌 단축키
- [x] **Step A**: 실시간 폴더 감시(`notify`), 진짜 Flow 엔진(가로 전용 스크롤 + `break-inside: auto` + 가상 윈도우 스크롤 + `🔒 높이 강제 고정` + 열 경계 리사이저), `O(1)` 키보드 내비게이션
- [x] **Step B**: 폴더 자유 순서 드래그/`Shift+←→`, 1회성 정렬, 상단 핀(`P`), 7색 형광펜(`=`), 굵게(`Ctrl+B`/`*`), 통합 `Ctrl+Z`, 원자적 `state.json` 영속 저장 + 14일 유예 GC

### 다음 구현 순서 (Mac에서 바로 진행 가능 — 전체의 ~85%)
- [x] **Step B.5 — UI 디자인 1차 리스킨 + 다크모드 · 계층선 · 카드 테두리 토글 · 직속 카드 이동**
  * 이모지 UI 아이콘 전면 제거 → 경량 **Lucide 1px SVG 아이콘 모듈(`src/ui/icons.ts`)** 도입
  * `obsidian-plugin-styles.css` 기반 무채색 라이트/다크 토큰 + 카드 상시 테두리 토글(`square`) + 1/2단계 계층선(`list-tree`)
  * 동적 임시 우측 여백(우측 끝 폴더 접기 점프 방지) + 휠 누적기/노치 클램프 + 직속 카드 C안 하이브리드 순서 변경
- [x] **미구현 1 (Step C) — 초고속 보드 내 검색 (Rust 인메모리 + 한글 초성 검색)**
  * 상단 `Search...` 창 (`/` 또는 `Ctrl+F`) → Rust 백엔드 현재 탭 하위 1~5ms 검색 + 한글 초성 매칭(`ㅈㄱㅂㄱ` → `주간보고서.hwp`)
  * 검색 결과 `↑/↓` 이동, `Enter` 즉시 실행, `Ctrl/⌘+Enter` 해당 카드 위치로 점프·하이라이트
- [x] **미구현 2 — 다중 선택 풀 세트 & 클립보드 (`Ctrl+C/X/V`)**
  * `Ctrl/⌘+클릭`, `Shift+클릭`, `Shift+↑/↓`, `Ctrl/⌘+A`, `Esc` 해제, 플로팅 `"N개 선택"` 바
  * `Ctrl/⌘+C/X/V` 복사·잘라내기·붙여넣기(잘라내기 반투명 표시)
- [x] **미구현 3 — 보드 내 드래그 이동 · `Alt` 들고 이동 · 파일 조작 · 경로 자동 추적**
  * 카드 순서 `before/after` 정밀 삽입선 + 파일 단일/다중 드래그 이동(하위폴더 통합 블록 테두리, 접힌 하위폴더 `0.58초` 자동 펼침, 가장자리 `150ms` 자동 스크롤, 핀 하위폴더 28%/44% 구역 분할)
  * `Alt+방향키` 들고 이동(키 떼면 드롭, `Esc` 취소) & `Alt+1~9` 원키 카드 이동
  * 인라인 이름 바꾸기(`F2`/`R`), 새 파일/폴더(`N`/`Shift+N`), 휴지통 일괄 삭제(`Delete`/`Ctrl+⌫`, `trash` 크레이트)
  * 이름변경/이동 시 핀·형광펜·굵게 경로 자동 추적 + 파일 이동 통합 `Ctrl+Z` 실행 취소
- [x] **미구현 4 — 0ms 하이브리드 우클릭 메뉴 · 일괄 접기/펼치기(`[`, `]`) · `?` 단축키 모달**
  * 파일 위 새 파일/폴더 생성, 다중 `삭제 (N개)`, 단축키 병기, 경로 복사, 탐색기에서 보기, `Windows 원본 메뉴 더보기` 슬롯
  * `[` / `]` 포커스 폴더 하위(또는 전체) 일괄 접기/펼치기
  * `?` 단축키 치트시트 모달

### 선택 검토 (추후 필요 시 도입)
- [x] 열 분할 스냅 토글 (`flowSplitMode`: 화면 폭에 맞춰 2~5열 등분)
- [ ] '최근 수정 파일' 가상 카드
- [ ] 부드러운 폴더 접기/펼치기 슬라이드 애니메이션

### Windows 11 PC 마무리 (완료 — `src-tauri/src/platform/windows.rs`)
- [x] **네이티브 파일·폴더 아이콘**: `SHGetFileInfoW` 32×32 HiDPI + 알파 마스크 복원 + `OnceLock<RwLock>` 캐시 + 배치 IPC
- [x] **외부 앱 네이티브 드래그 아웃**: OLE `DoDragDrop` + `SHCreateDataObject`/`CF_HDROP` + 창 밖 이탈 실시간 반투명(`alpha=82`)
- [x] **Windows 원본 우클릭 셸 메뉴**: `IContextMenu`/`2`/`3` + `TrackPopupMenuEx` (항목 메뉴 + `IShellFolder::CreateViewObject` 폴더 배경 `새로 만들기` 메뉴)
- [x] **시스템 클립보드 & 8GB RAM 절전**: `CF_HDROP` + `Preferred DropEffect` 양방향 클립보드 + `ShellExecuteW` 실행 안정화 + `TrySuspend`/`Resume` (설정에서 선택 토글, 기본 OFF로 0ms 호출 최우선)

### Windows 실전 고도화 & UX 완성 (완료 — 커밋 `a43cb1c` 기준)
- [x] **탐색기 내비게이션 & 영속화**: 인라인 주소창(`Ctrl+L`/`Alt+D`/브레드크럼 클릭), 탭별 뒤로/앞으로/위로(`Alt+←/→/↑`, 마우스 측면 버튼 3/4), 펼쳐진 하위 폴더 영속 저장 + 지연 복원, 카드 내 폴더 우선 정렬 + 폴더별 개별 파일 정렬 오버라이드(`folderSortModes`)
- [x] **Flow 보드 레이아웃·스크롤 정교화**: 상대 열 비율 카드 크기(`1/3 · 1/2 · 1열 · ∞` + 수동 `colRatio` 드래그 + 양자화 `.wfb-flow` 높이 + 정수 다열 하단선 정렬 + 고아 푸터 회피), 포커스 카드 전용 세로 휠 + 그 외 보드 전체 한 손 가로 휠 + 12px 하단 스크롤바, 2.5px 미니 세로 인디케이터, 접힌 카드 `break-after: auto` 빈 공간 버그 해결, 직속 파일 카드 전용 상태 키(`__ROOT_FILES__::`) 분리
- [x] **빈 공간 상호작용 & 즐겨찾기**: 파일명 우측/카드 빈 공간 좌클릭 선택 해제 · 우클릭 폴더 배경 메뉴 · 마키(러버밴드) 다중 선택, 즐겨찾기 `+` 팝오버/경로 입력 모달 & 우클릭 즐겨찾기 추가/제거
- [x] **설정 모달(`⚙`, `Ctrl+,`) & 호출 UX**: 물리 키코드(`e.code`) 글로벌 단축키 녹음기 + 충돌 자동 롤백, 호출 시 Everything 스타일 검색창 자동 포커스(`↓`/`Tab`/`Esc`로 보드 진입, 보드 상단 `↑`는 검색창 복귀 차단), 우클릭 기본 방식(`하이브리드` vs `Windows 원본`), 고정 탭 새 탭 열기 토글
- [x] **초고속 검색 엔진 v2**: `search-cache.json` 어제 수첩 재활용 + `watcher.rs` 180ms 배치 증분 화이트칠 패치(500건 초과 시 백그라운드 무중단 스왑) + 보드 내부 0ms 즉시 리매핑 + Windows `FindNextFileW` 1회 조회 가속 + 비동기 `spawn_blocking`
- [x] **창 관리 & 포터블 배포**: `work_area` 기준 하단 잘림 방지 + `window-state.json` 위치/크기/최대화 복원, `tauri-plugin-single-instance` 중복 실행 방지, `lto = "thin"` 단일 `.exe` 빌드(`5.75MB`)

### Phase 3 확장 & 보류 아이디어 (다음 AI 작업 후보)
- [x] 다크 모드 및 사용자 단축키 설정 UI
- [ ] **`F5` 수동 새로고침 시 검색 수첩 백그라운드 강제 동기화**: 며칠간 상주 시 외부에서 3단계 이상 깊은 하위 폴더를 바꾼 누락분까지 `F5` 1회로 무중단 정합성 보정
- [ ] **좌클릭 + 숫자/알파벳 글로벌 단축키** *(보류 중 — 저수준 전역 마우스 훅의 백신 오탐·드래그 충돌 위험으로 대안 검토 필요)*
- [ ] **상세 목록(List/Detail) 뷰 모드** (`이름 | 수정일 | 생성일 | 크기 | 유형` 컬럼 정렬)
- [ ] **`Space` 빠른 미리보기** (이미지·PDF·텍스트 경량 Quick Look)
- [ ] **Windows 11 Mica 테마** & 네이티브 폴더 선택 대화상자(즐겨찾기 추가)
