# Win Folder Board

Windows 11 업무용 초고속 2D Flow 파일 탐색기 (Tauri v2 · Rust · Vanilla TypeScript/CSS).

* 제품 요구사항 명세서: [docs/PRD.md](./docs/PRD.md)
* 플러그인 자산 재활용 & 구현 계획: [docs/PORTING_GUIDE.md](./docs/PORTING_GUIDE.md)
* AI 협업 및 디자인 규칙서: [AGENTS.md](./AGENTS.md)
* 목표 UI 레퍼런스: [docs/reference/reference-ui.jpg](./docs/reference/reference-ui.jpg)

---

## 프로젝트 구조

```text
win-folder-board/
├── docs/PRD.md                    # 확정 제품 요구사항 명세서 (v0.2)
├── src/                           # 프론트엔드 (Mac/Windows 100% 공용, Vanilla TS + CSS)
│   ├── main.ts                    # 진입점, 단축키, 화면 오케스트레이션
│   ├── types.ts                   # Rust IPC 데이터 계약
│   ├── services/ipc.ts            # Tauri invoke 래퍼
│   ├── state/store.ts             # 탭·2분할·사이드바·압축 날짜 상태
│   ├── styles/main.css            # 옵시디언급 미니멀 스타일 & Flow 레이아웃
│   └── ui/                        # tab-bar, sidebar, flow-board, status-bar
└── src-tauri/                     # Rust 백엔드 & OS 네이티브 브리지
    └── src/
        ├── lib.rs                 # 트레이 상주, 글로벌 단축키, 창 숨김 라이프사이클
        ├── commands.rs            # 지연 로딩 보드 스냅샷, 실행, 단축키 변경 IPC
        ├── models.rs              # 직렬화 DTO
        └── platform/
            ├── mod.rs             # OS 어댑터 트레이트 (공용 코어 ↔ OS 분리 경계)
            ├── windows.rs         # Windows 11 전용 Win32 어댑터 (핵심 구현 대상)
            └── macos.rs           # macOS 개발·테스트용 어댑터 (추후 macOS 확장 포인트)
```

---

## Windows 11 개발 환경 세팅 (최초 1회)

1. **Node.js (LTS)** 설치: https://nodejs.org
2. **Rust (rustup)** 설치: https://rustup.rs
3. **Visual Studio Build Tools (C++ 데스크톱 개발)** 설치: https://visualstudio.microsoft.com/visual-cpp-build-tools/
   - Windows 11에는 WebView2가 기본 탑재되어 있어 별도 설치가 필요 없습니다.
4. 레포 클론 후 실행:
   ```powershell
   npm install
   npm run tauri dev
   ```
5. 배포용 `.exe` / 설치 파일 빌드:
   ```powershell
   npm run tauri build
   ```

## macOS 개발·UI 확인 (병행 작업용)

```bash
npm install
npm run tauri dev
```
> 프론트엔드 UI/CSS만 브라우저에서 빠르게 확인할 때는 `npm run dev`로도 실행 가능합니다.
