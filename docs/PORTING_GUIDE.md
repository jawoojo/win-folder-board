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
| **카드 하단 투명 호버 존** | `board-view.ts` / `styles.css` 하단 프리셋·`↕` 핸들 | **그대로 이식 (Reuse)** | `소(4) / 중(15) / 대(1열) / ∞(전체)` + `🔒 고정` + `↕ 2~200줄 드래그` |
| **파일·폴더 강조 & 정리** | `board-view.ts` 핀(`P`), 형광펜(`=`), 굵게(`Ctrl+B`), 자유 순서, 통합 `Ctrl+Z` | **그대로 이식 (Reuse)** | 100% 비파괴, `%APPDATA%\WinFolderBoard\state.json` 영속화 + 14일 유예 GC |
| **키보드 2D 탐색** | `board-view.ts` `↑↓←→`, `Tab`, `1~9`, `U/D`, `PgUp/Dn`, 경계 정지 | **그대로 이식 (Reuse)** | `e.code` 기반 한글 IME 안전 + `O(1)` DOM 포커스 갱신 |
| **파일 열기 동작** | `file-preview-views.ts` (외부 앱 차단 + 우측 편집기) | **데스크톱 탐색기 방식으로 교체 (Adapt)** | `Enter`/더블클릭 → **Windows 기본 앱 즉시 실행** (`Space` 미리보기는 Phase 3) |
| **파일·폴더 아이콘** | `native-sync.ts` (`material-icon-theme` 미러링) | **Windows 네이티브로 교체 (Adapt)** | `SHGetFileInfoW` 원본 셸 아이콘 + 확장자 캐싱 (폴백: 단색 SVG) |
| **우클릭 컨텍스트 메뉴** | 옵시디언 `Menu` + `file-menu` | **0ms 하이브리드 메뉴로 교체 (Adapt)** | 0ms 전용 깔끔 메뉴 + 하단 `Windows 원본 메뉴 더보기` / `Shift+우클릭` 즉시 `IContextMenu` |
| **드래그 앤 드롭** | 보드 내 이동 + 접힌 하위 폴더 `0.58s` 자동 펼침 + 가장자리 자동 스크롤 | **내부 로직 이식 + 외부 OLE 추가 (Reuse + Extend)** | 내부 이동 UX 계승 + 외부 앱(한글·카톡·소통메신저) 첨부용 Win32 `DoDragDrop(CF_HDROP)` |
| **검색** | 보드 내 즉시 필터링 (`/`, `Ctrl+F`) | **Rust 인메모리 + 한글 초성 검색으로 고도화 (Extend)** | 현재 탭 하위 1~5ms 검색 + `ㅈㄱㅂㄱ` 초성 매칭 (전역 검색은 Everything 위임) |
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
- [x] **Step B.5 — UI 디자인 1차 리스킨 (최우선!)**
  * 이모지 UI 아이콘 전면 제거 → 경량 **Lucide 1px SVG 아이콘 모듈(`src/ui/icons.ts`)** 도입
  * `obsidian-plugin-styles.css` 기반 무채색 디자인 토큰 적용 (중립 포커스 카드/행 테두리, 절제된 7색 파스텔 알파값, 얇은 열 리듬)
  * 툴바 `<select>` 제거 → 깔끔한 **아이콘 툴바 + 커스텀 팝오버 드롭다운 + 캡슐형 `Search...` 입력창**으로 교체 (`reference-ui.jpg` 일치)
- [ ] **Step C — 초고속 보드 내 검색 (Rust 인메모리 + 한글 초성 검색)**
  * 상단 `Search...` 창 (`/` 또는 `Ctrl+F`) → Rust 백엔드 현재 탭 하위 1~5ms 검색 + 한글 초성 매칭(`ㅈㄱㅂㄱ` → `주간보고서.hwp`)
  * 검색 결과에서 `Enter` 즉시 실행 / `Ctrl+Enter` 해당 카드 위치로 점프·하이라이트
- [ ] **Step D — 파일 조작 + 보드 내 드래그 이동 + 0ms 하이브리드 우클릭 메뉴**
  * 인라인 이름 변경(`F2`), 새 파일/폴더(`N`/`Shift+N`), 휴지통 삭제(`trash` 크레이트 — Mac/Win 공용)
  * 보드 내 폴더 간 파일 드래그 이동(하위 폴더 통합 블록 하이라이트, 접힌 하위 폴더 `0.58초` 자동 펼침, 가장자리 자동 스크롤)
  * **0ms 전용 우클릭 메뉴 UI** (`열기 / 복사·잘라내기·붙여넣기 / 이름 바꾸기 / 경로 복사 / 삭제 / 새 파일·폴더 / 핀·형광펜·굵게 / 탐색기에서 보기` + 하단 `Windows 원본 메뉴 더보기 ▸` 슬롯)

### Windows 11 PC 마무리 (나머지 ~15% — `src-tauri/src/platform/windows.rs`)
- [ ] **네이티브 파일·폴더 아이콘**: `SHGetFileInfoW` + 확장자/경로별 메모리 캐시
- [ ] **외부 앱 네이티브 드래그 아웃**: OLE `DoDragDrop` + `CF_HDROP` + 2단계 창 동작(내부 유지 / 외부 반투명 · 최대화 상단 숨김존)
- [ ] **Windows 원본 우클릭 셸 메뉴**: `IContextMenu` / `TrackPopupMenuEx` (`Shift+우클릭` 즉시 호출 + 하이브리드 더보기 연동)
- [ ] **시스템 클립보드 & 8GB RAM 절전**: `CF_HDROP` 클립보드 복사/잘라내기 + `IFileOperation` 배치 휴지통 + 트레이 숨김 시 WebView2 `TrySuspend`

### Phase 3 확장
- [ ] **상세 목록(List/Detail) 뷰 모드** (`이름 | 수정일 | 생성일 | 크기 | 유형` 컬럼 정렬)
- [ ] **`Space` 빠른 미리보기** (이미지·PDF·텍스트 경량 Quick Look)
- [ ] 다크 모드 / Windows 11 Mica 테마 및 사용자 단축키 설정 UI
