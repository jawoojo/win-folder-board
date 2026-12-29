import { createIcon } from "./icons";

interface ShortcutGroup {
  title: string;
  items: Array<{ keys: string; desc: string }>;
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "탐색 & 검색",
    items: [
      { keys: "↑ ↓ ← →", desc: "항목 · 카드 · 인접 열 이동 (양 끝 열 정지)" },
      { keys: "Tab / Shift+Tab", desc: "다음 · 이전 카드 순차 이동" },
      { keys: "1 ~ 9", desc: "즐겨찾기 1~9번 폴더 이동 / 파일 즉시 실행 (Shift: 새 탭 · 위치)" },
      { keys: "Ctrl/⌘ + ←/→", desc: "첫 번째 · 마지막 카드로 점프" },
      { keys: "Ctrl/⌘ + ↑/↓", desc: "현재 카드 맨 위 · 맨 아래로 점프" },
      { keys: "PgUp/Dn · U/D", desc: "현재 카드 15줄씩 빠른 이동" },
      { keys: "Enter", desc: "파일 기본 앱 실행 / 폴더 진입 (Ctrl+Enter 새 탭)" },
      { keys: "Alt + ← / →", desc: "이전 · 다음 방문 폴더 이동 (마우스 측면 버튼 지원)" },
      { keys: "Alt + ↑ · Backspace", desc: "상위 폴더로 이동 (위로가기)" },
      { keys: "Ctrl/⌘+L · Alt+D", desc: "인라인 주소창 열기 (경로 복사·붙여넣기 이동)" },
      { keys: "/ · Ctrl/⌘+F", desc: "작업공간 전체 초고속 검색 (> 현재 폴더 · Alt+C 토글 · 초성)" },
      { keys: "Ctrl/⌘ + \\", desc: "좌측 베이스캠프 사이드바 접기/펼치기" },
    ],
  },
  {
    title: "파일 관리 & 정리",
    items: [
      { keys: "Alt + 1 ~ 9", desc: "선택 항목을 즐겨찾기 1~9번 폴더로 즉시 이동" },
      { keys: "Shift + ↑↓←→", desc: "범위 다중 선택 (폴더 카드 · 파일, Ctrl/⌘+클릭 개별)" },
      { keys: "Ctrl/⌘ + A", desc: "선택 항목이 속한 폴더 내부 전체 선택" },
      { keys: "Ctrl/⌘ + C/X/V", desc: "복사 · 잘라내기 · 붙여넣기" },
      { keys: "N / Shift+N", desc: "포커스 폴더에 새 파일 / 새 폴더 생성" },
      { keys: "F2 / R", desc: "제자리 인라인 이름 바꾸기" },
      { keys: "Del / Ctrl+⌫", desc: "선택 항목 휴지통으로 안전 삭제" },
      { keys: "Ctrl/⌘ + Z", desc: "이동 · 순서 · 스타일 · 핀 · 크기 통합 실행 취소" },
    ],
  },
  {
    title: "강조 · 접기 · 레이아웃",
    items: [
      { keys: "P", desc: "파일 · 하위폴더 상단 핀 고정 토글" },
      { keys: "=", desc: "7색 파스텔 형광펜 팔레트 (= 연타 최근 색 토글)" },
      { keys: "Ctrl/⌘+B · *", desc: "파일 · 폴더 이름 굵게 토글" },
      { keys: "Space", desc: "폴더 카드 / 하위 폴더 접기·펼치기" },
      { keys: "[ / ]", desc: "포커스 폴더 하위(또는 전체) 일괄 접기/펼치기" },
      { keys: "Ctrl+Shift+←/→", desc: "카드 순서 좌/우 이동 (직속·메모 카드 포함)" },
      { keys: "L", desc: "포커스 카드 높이 강제 고정 토글" },
      { keys: "M", desc: "카드 우측 5글자 압축 날짜 표시 토글" },
      { keys: "V", desc: "2D 보드 ↔ 1열 자세히 보기 토글 (폴더별 기억)" },
      { keys: "Esc", desc: "메뉴·검색·선택·포커스 단계별 해제 / 모두 해제 시 창 숨기기" },
      { keys: "Ctrl/⌘ + ,", desc: "설정 창 열기/닫기 (호출 단축키 변경 등)" },
      { keys: "?", desc: "단축키 도움말 열기/닫기" },
    ],
  },
];

let activeBackdrop: HTMLElement | null = null;

export function isShortcutModalOpen(): boolean {
  return activeBackdrop !== null;
}

export function closeShortcutModal(): void {
  if (activeBackdrop) {
    activeBackdrop.remove();
    activeBackdrop = null;
  }
}

// [ID 6.8] ? 단축키 치트시트 모달 토글
export function toggleShortcutModal(): void {
  if (activeBackdrop) {
    closeShortcutModal();
    return;
  }

  const backdrop = document.createElement("div");
  backdrop.className = "wfb-modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "wfb-shortcut-dialog";

  const header = document.createElement("div");
  header.className = "wfb-shortcut-header";

  const title = document.createElement("span");
  title.className = "wfb-modal-title";
  title.textContent = "키보드 단축키";
  header.appendChild(title);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "wfb-tool-btn";
  closeBtn.appendChild(createIcon("x", 15));
  closeBtn.addEventListener("click", closeShortcutModal);
  header.appendChild(closeBtn);
  dialog.appendChild(header);

  const grid = document.createElement("div");
  grid.className = "wfb-shortcut-grid";

  for (const group of SHORTCUT_GROUPS) {
    const sec = document.createElement("div");
    sec.className = "wfb-shortcut-group";

    const secTitle = document.createElement("div");
    secTitle.className = "wfb-shortcut-group-title";
    secTitle.textContent = group.title;
    sec.appendChild(secTitle);

    for (const item of group.items) {
      const row = document.createElement("div");
      row.className = "wfb-shortcut-row";

      const kbd = document.createElement("kbd");
      kbd.className = "wfb-kbd";
      kbd.textContent = item.keys;
      row.appendChild(kbd);

      const desc = document.createElement("span");
      desc.className = "wfb-shortcut-desc";
      desc.textContent = item.desc;
      row.appendChild(desc);

      sec.appendChild(row);
    }

    grid.appendChild(sec);
  }

  dialog.appendChild(grid);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  activeBackdrop = backdrop;

  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) closeShortcutModal();
  });
}
