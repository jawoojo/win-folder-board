# AGENTS.md — Win Folder Board AI 개발 지침서

> **이 문서의 목적**: 어떤 AI 모델·도구·OS(Mac / Windows)에서 새 세션을 열더라도, **기존 옵시디언 플러그인(`Folder Board`)의 검증된 디자인과 UX 자산을 정확히 계승**하여 일관된 품질로 작업을 이어갈 수 있도록 하는 최우선 개발 규칙서입니다.

---

## 1. 프로젝트 정체성 & 필수 사전 참고 자료

* **제품**: **Win Folder Board** — Windows 11 업무용 초고속 2D Flow 파일 탐색기 (Tauri v2 · Rust · Vanilla TypeScript/CSS).
* **원본 레퍼런스 자산 (작업 전 반드시 확인)**:
  1. **[docs/PRD.md](./docs/PRD.md)** — 확정 제품 요구사항 명세서 (v0.3)
  2. **[docs/PORTING_GUIDE.md](./docs/PORTING_GUIDE.md)** — 기존 옵시디언 플러그인 코드·CSS 1:1 재활용 매핑표 및 단계별 구현 계획
  3. **[docs/reference/reference-ui.jpg](./docs/reference/reference-ui.jpg)** — **공식 목표 UI 시각 기준** (옵시디언 Folder Board 실제 실행 스크린샷)
  4. **[docs/reference/obsidian-plugin-styles.css](./docs/reference/obsidian-plugin-styles.css)** — 기존 옵시디언 플러그인의 검증된 스타일시트 원본 (MIT 오픈소스, 원본 저장소: `https://github.com/jawoojo/folder-board`)
  5. *(로컬 병행 환경에 형제 폴더 `../folder_board/src/`가 함께 존재한다면 `board-view.ts`·`native-sync.ts`·`shortcuts.ts`의 검증된 알고리즘도 직접 참고할 것)*

---

## 2. 절대 어기면 안 되는 시각·디자인 규칙 (UI Quality Gates)

모든 UI 변경은 **[docs/reference/reference-ui.jpg](./docs/reference/reference-ui.jpg)** 수준의 정제된 옵시디언 미니멀 톤(Things / Minimal 스타일)을 반드시 유지해야 합니다.

1. **이모지 UI 아이콘 전면 금지**: 툴바·사이드바·카드 헤더·핀·잠금·화살표 등 UI 컨트롤에 `📁`, `📄`, `📌`, `🔒`, `⭐`, `💻`, `🗑️` 같은 OS 컬러 이모지를 쓰지 않는다.
   * 모든 UI 컨트롤 아이콘은 **1px 선형 Lucide 스타일 SVG 아이콘**(`14~16px`, `stroke-width: 1.75`, `currentColor`)으로 통일한다.
   * 파일/폴더 항목 아이콘은 Windows에서 **`SHGetFileInfoW` 네이티브 셸 아이콘**을 사용하며, 폴백 시에도 단색 1px 선형 SVG 아이콘을 사용한다.
2. **투박한 브라우저 기본 `<select>` 금지**: 툴바에 네이티브 `<select>` 드롭다운 박스를 그대로 노출하지 않는다.
   * 툴바는 **깔끔한 아이콘 버튼 + 캡슐형 인라인 검색창(`Search...`) + 경량 커스텀 팝오버 메뉴**로 구성한다.
3. **무채색 중립 포커스 & 은은한 파스텔 톤 유지**:
   * 포커스된 카드나 파일 행에 원색 파란 테두리(`#2563eb`)를 남발하지 않는다.
   * 기존 플러그인(`obsidian-plugin-styles.css`)과 동일하게 **순백 캔버스(`#ffffff`) + 연한 쿨그레이 카드/열 톤(`#f6f7f9`) + 중립 1px 포커스 테두리(`rgba(24,24,27,0.22~0.38)`)**를 기본으로 한다.
   * 7색 형광펜은 반드시 `obsidian-plugin-styles.css`의 부드러운 저채도 파스텔 알파값(`0.11 ~ 0.24`)을 그대로 사용한다.
4. **0ms 호버 반응 & 불필요한 깜빡임 금지**:
   * 파일 행(`.wfb-row:hover`)에 `transition`을 넣지 않는다(저사양 PC 0ms 즉각 반응).
   * 방향키/클릭 포커스 이동은 보드 전체 리렌더 없이 **`O(1)` DOM 클래스 교체**로 처리한다.
   * 카드 마우스 호버만으로 카드 전체 테두리가 강조되지 않게 하여 키보드 포커스 혼동을 방지한다.

---

## 3. Flow 레이아웃 & 아키텍처 핵심 불변식

1. **순수 가로 스크롤 + 다단 연속 이어짐**:
   * Flow 캔버스(`.wfb-pane`)는 **`overflow-x: auto; overflow-y: hidden`**(세로 캔버스 스크롤 금지).
   * `.wfb-flow`는 `height: 100%; width: var(--flow-col-width); column-width: var(--flow-col-width); column-fill: auto`.
   * `.wfb-card`는 **`break-inside: auto; box-decoration-break: slice;`**로 열 하단에서 자연스럽게 다음 열 상단으로 이어지며, 카드 본문에 `overflow-y: auto`를 걸지 않는다(카드 내부 스크롤은 **가상 윈도우 슬라이스**로 구현).
2. **카드 높이 강제 고정(Lock)**:
   * 파일이 0~3개뿐인 카드를 지정 높이로 유지할 때도 `overflow-y: auto` 대신 **투명 `26px` 스페이서 행**을 채워 다단 이어짐(`break-inside: auto`)을 깨뜨리지 않는다.
3. **OS 종속 코드 격리 (`src-tauri/src/platform/`)**:
   * 전체 코드 80%+는 공용 코어로 유지하고, Windows Win32 전용 코드(`SHGetFileInfoW`, `DoDragDrop`, `IContextMenu`, `IFileOperation`, `TrySuspend`)는 반드시 `src-tauri/src/platform/windows.rs`에만 격리한다.
   * `windows` 크레이트는 `Cargo.toml`의 `[target.'cfg(windows)'.dependencies]`에만 두어 macOS 개발 빌드가 깨지지 않게 유지한다.
4. **클라우드 드라이브 안전 방어선**:
   * `is_cloud_placeholder`가 참인 파일(Google Drive/OneDrive 온라인 전용 파일)은 내용을 임의로 읽거나 썸네일 추출을 시도하지 않는다.
5. **지연 로딩(Lazy Loading)**:
   * `'내 PC'`·드라이브·하위 폴더는 사용자가 실제로 진입한 깊이만 읽으며, 검색 인덱스도 현재 열린 작업공간 내부로만 한정한다.

---

## 4. 기존 플러그인에서 검증된 Chromium / WebView2 주의 함정 (재발 방지)

1. **Multi-Column `getBoundingClientRect()` 팽창**: 열이 갈라진 카드의 외곽 rect가 2열 전체를 덮을 수 있으므로, `← / →` 열 탐색은 반드시 **개별 행/헤더 요소의 rect** 기준으로 계산한다.
2. **`scrollbar-width: thin` + `::-webkit-scrollbar` 혼용 금지**: Chromium 121+에서 `::-webkit-scrollbar` 커스텀이 무력화된다.
3. **한글 IME 안전 가드**: 단축키는 물리 키코드(`e.code`) 기반으로 처리하고, `Enter`/`Esc` 등에서 `!e.isComposing` 및 `INPUT`/`TEXTAREA` 포커스 양보를 지킨다.
4. **Windows 원자적 파일 저장**: `state.json` 덮어쓰기 시 Windows에서는 기존 파일이 있으면 `fs::rename`이 실패할 수 있으므로 `#[cfg(target_os = "windows")]` 분기를 유지한다.
5. **Tauri v2 `dragDropEnabled: false` 필수 유지**: `src-tauri/tauri.conf.json`에서 창 기본값 `dragDropEnabled: true`를 끄지 않으면 Tauri 네이티브 드롭 핸들러가 내부 HTML5 `dragover`/`drop` 이벤트를 가로채 초록 `+` 커서가 뜨고 드래그 이동·카드 순서 변경이 무력화된다.

---

## 5. 빌드 검증 & 협업 규칙

* **수정 후 순차 검증 명령**:
  ```bash
  npm run build && cd src-tauri && cargo check
  ```
* **CDD-LD 주석 표준**: 새로 추가·수정한 코드 블록에는 `// [ID X.Y] 요약 -> 의도/방어 이유` 형식의 1~2줄 주석을 함께 작성하고, 요청받지 않은 무관한 코드의 드라이브바이 수정은 피한다.
* **의견 vs 실행**: 사용자가 의견이나 비교를 물으면 코드를 먼저 고치지 말고 솔직하게 답한 뒤 확인을 받고 진행한다.
* **언어**: 간결한 한국어로 소통한다.
