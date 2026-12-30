import type { AppState } from "../state/store";
import { DEFAULT_GLOBAL_HOTKEY, resolveEffectiveLanguage } from "../state/store";
import type { AppLanguage, ContextMenuMode, FileSortMode, ThemeMode } from "../types";
import { createIcon } from "./icons";

export interface SettingsModalCallbacks {
  onApplyGlobalHotkey: (shortcut: string) => Promise<boolean>;
  onToggleAutoFocusSearchOnSummon: (enabled: boolean) => void;
  onToggleEscToHideWindow: (enabled: boolean) => void;
  onChangeLanguage: (lang: AppLanguage) => void;
  onToggleAutoKoreanIme: (enabled: boolean) => void;
  onAddExtraSearchRoot: () => Promise<boolean>;
  onRemoveExtraSearchRoot: (path: string) => void;
  onToggleTraySuspend: (enabled: boolean) => Promise<void>;
  onTogglePinnedTabNewTab: (enabled: boolean) => void;
  onToggleAutoExpandOneLevelSubfolders: (enabled: boolean) => void;
  onChangeContextMenuMode: (mode: ContextMenuMode) => void;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeFileSortMode: (mode: FileSortMode) => void;
  onToggleFlowSplitMode: (enabled: boolean) => void;
  onToggleSubfolderGuides: (enabled: boolean) => void;
  onToggleCardBorders: (enabled: boolean) => void;
  onToggleCompactDate: (enabled: boolean) => void;
}

const MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "MetaLeft",
  "MetaRight",
]);

// [ID 1.2] 한글 IME 무관 물리 키코드(e.code) -> Tauri global-shortcut 표준 문자열 변환
function buildHotkeyFromEvent(e: KeyboardEvent): string | null {
  if (MODIFIER_CODES.has(e.code)) return null;

  let key: string | null = null;
  if (/^Key[A-Z]$/.test(e.code)) {
    key = e.code.slice(3);
  } else if (/^Digit[0-9]$/.test(e.code)) {
    key = e.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(e.code)) {
    key = e.code;
  } else {
    const specialMap: Record<string, string> = {
      Space: "Space",
      Tab: "Tab",
      Enter: "Enter",
      Backspace: "Backspace",
      Delete: "Delete",
      Insert: "Insert",
      Home: "Home",
      End: "End",
      PageUp: "PageUp",
      PageDown: "PageDown",
      ArrowUp: "Up",
      ArrowDown: "Down",
      ArrowLeft: "Left",
      ArrowRight: "Right",
      Backquote: "`",
      Minus: "-",
      Equal: "=",
      BracketLeft: "[",
      BracketRight: "]",
      Backslash: "\\",
      Semicolon: ";",
      Quote: "'",
      Comma: ",",
      Period: ".",
      Slash: "/",
    };
    key = specialMap[e.code] ?? null;
  }

  if (!key) return null;

  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(key);
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");

  // 일반 키를 수정자 없이 글로벌 등록하면 타 앱 타이핑이 마비되므로 F1~F12 외엔 수정자 필수
  if (parts.length === 0 && !isFunctionKey) {
    return null;
  }

  parts.push(key);
  return parts.join("+");
}

let activeBackdrop: HTMLElement | null = null;
let recordingHotkey = false;
let currentStateRef: AppState | null = null;
let currentCbRef: SettingsModalCallbacks | null = null;

export function isSettingsModalOpen(): boolean {
  return activeBackdrop !== null;
}

export function closeSettingsModal(): void {
  recordingHotkey = false;
  if (activeBackdrop) {
    activeBackdrop.remove();
    activeBackdrop = null;
  }
  currentStateRef = null;
  currentCbRef = null;
}

export function handleSettingsModalKey(e: KeyboardEvent): boolean {
  if (!activeBackdrop) return false;

  if (recordingHotkey) {
    e.preventDefault();
    e.stopPropagation();
    if (e.code === "Escape") {
      recordingHotkey = false;
      rerenderModalBody();
      return true;
    }
    const combo = buildHotkeyFromEvent(e);
    if (!combo) return true;
    recordingHotkey = false;
    rerenderModalBody();
    if (currentCbRef) {
      void currentCbRef.onApplyGlobalHotkey(combo).then(() => {
        if (activeBackdrop) rerenderModalBody();
      });
    }
    return true;
  }

  if (e.code === "Escape" || ((e.ctrlKey || e.metaKey) && e.code === "Comma")) {
    e.preventDefault();
    closeSettingsModal();
    return true;
  }
  return true;
}

function createToggleSwitch(checked: boolean, onChange: (next: boolean) => void): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.role = "switch";
  btn.setAttribute("aria-checked", String(checked));
  btn.className = `wfb-switch${checked ? " is-on" : ""}`;
  const thumb = document.createElement("span");
  thumb.className = "wfb-switch-thumb";
  btn.appendChild(thumb);
  btn.addEventListener("click", () => onChange(!checked));
  return btn;
}

function createSegmentControl<T extends string>(
  options: Array<{ value: T; label: string }>,
  current: T,
  onSelect: (value: T) => void,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "wfb-segment";
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wfb-segment-btn${current === opt.value ? " is-active" : ""}`;
    btn.textContent = opt.label;
    btn.addEventListener("click", () => {
      if (current !== opt.value) onSelect(opt.value);
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

function createSettingRow(title: string, desc: string, control: HTMLElement): HTMLElement {
  const row = document.createElement("div");
  row.className = "wfb-setting-row";

  const info = document.createElement("div");
  info.className = "wfb-setting-info";
  const label = document.createElement("div");
  label.className = "wfb-setting-label";
  label.textContent = title;
  const sub = document.createElement("div");
  sub.className = "wfb-setting-desc";
  sub.textContent = desc;
  info.appendChild(label);
  info.appendChild(sub);

  const right = document.createElement("div");
  right.className = "wfb-setting-control";
  right.appendChild(control);

  row.appendChild(info);
  row.appendChild(right);
  return row;
}

function rerenderModalBody(): void {
  if (!activeBackdrop || !currentStateRef || !currentCbRef) return;
  const body = activeBackdrop.querySelector<HTMLElement>(".wfb-settings-body");
  if (!body) return;
  const state = currentStateRef;
  const cb = currentCbRef;

  body.textContent = "";

  // 섹션 1: 호출 & 창 동작
  const sec1 = document.createElement("section");
  sec1.className = "wfb-settings-section";
  const s1Title = document.createElement("div");
  s1Title.className = "wfb-settings-section-title";
  s1Title.textContent = "호출 & 창 동작";
  sec1.appendChild(s1Title);

  const hotkeyCtrl = document.createElement("div");
  hotkeyCtrl.className = "wfb-hotkey-controls";

  const recBtn = document.createElement("button");
  recBtn.type = "button";
  recBtn.className = `wfb-hotkey-capture${recordingHotkey ? " is-recording" : ""}`;
  recBtn.textContent = recordingHotkey
    ? "키 조합 입력 중... (Esc 취소)"
    : state.globalHotkey || "사용 안 함";
  recBtn.title = "클릭 후 원하는 단축키 조합(예: Alt+Space, Ctrl+Shift+Space, F9)을 누르세요";
  recBtn.addEventListener("click", () => {
    recordingHotkey = !recordingHotkey;
    rerenderModalBody();
  });
  hotkeyCtrl.appendChild(recBtn);

  if (state.globalHotkey !== DEFAULT_GLOBAL_HOTKEY) {
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "wfb-setting-mini-btn";
    resetBtn.textContent = "초기화";
    resetBtn.title = `기본값(${DEFAULT_GLOBAL_HOTKEY})으로 복원`;
    resetBtn.addEventListener("click", () => {
      recordingHotkey = false;
      void cb.onApplyGlobalHotkey(DEFAULT_GLOBAL_HOTKEY).then(() => {
        if (activeBackdrop) rerenderModalBody();
      });
    });
    hotkeyCtrl.appendChild(resetBtn);
  }

  if (state.globalHotkey) {
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "wfb-setting-mini-btn";
    clearBtn.textContent = "끄기";
    clearBtn.title = "글로벌 호출 단축키 해제";
    clearBtn.addEventListener("click", () => {
      recordingHotkey = false;
      void cb.onApplyGlobalHotkey("").then(() => {
        if (activeBackdrop) rerenderModalBody();
      });
    });
    hotkeyCtrl.appendChild(clearBtn);
  }

  sec1.appendChild(
    createSettingRow(
      "글로벌 호출 단축키",
      "어느 앱에서나 보드를 즉시 불러오거나 숨깁니다. 다른 앱과 충돌 시 클릭해 변경하세요.",
      hotkeyCtrl,
    ),
  );

  sec1.appendChild(
    createSettingRow(
      "호출 시 검색창 자동 포커스",
      "단축키·트레이로 보드를 불러올 때 검색창에 즉시 포커스합니다. ↓ 키로 파일 목록 탐색으로 바로 넘어갑니다.",
      createToggleSwitch(state.autoFocusSearchOnSummon, (next) => {
        cb.onToggleAutoFocusSearchOnSummon(next);
        rerenderModalBody();
      }),
    ),
  );

  // [ID 1.7] 단계별 Esc 창 숨기기 토글 (기본 ON)
  sec1.appendChild(
    createSettingRow(
      "Esc 키로 창 숨기기",
      "열린 메뉴·검색·선택·포커스를 단계별로 먼저 해제하고, 아무 포커스도 없을 때 Esc로 창을 트레이로 숨깁니다.",
      createToggleSwitch(state.escToHideWindow, (next) => {
        cb.onToggleEscToHideWindow(next);
        rerenderModalBody();
      }),
    ),
  );

  // [ID 5.5] 언어·검색 입력 모드 (외국어 배포 대비: 영어 모드에서는 영문 기본 유지)
  const effectiveLang = resolveEffectiveLanguage(state);
  sec1.appendChild(
    createSettingRow(
      "언어 / 검색 입력 모드",
      "자동은 OS 언어를 따릅니다. 한국어 모드에서는 초성·영타 한글 보정과 한글 IME 전환을 사용하며, English 모드에서는 영문 기본으로 동작합니다.",
      createSegmentControl<AppLanguage>(
        [
          { value: "auto", label: "자동" },
          { value: "ko", label: "한국어" },
          { value: "en", label: "English" },
        ],
        state.language,
        (lang) => {
          cb.onChangeLanguage(lang);
          rerenderModalBody();
        },
      ),
    ),
  );

  sec1.appendChild(
    createSettingRow(
      "검색 시 한글 IME 자동 전환",
      effectiveLang === "ko"
        ? "/ · Ctrl+F · 창 호출로 검색창 진입 시 영문 상태라면 자동으로 한글 입력 모드로 전환합니다."
        : "현재 English 모드이므로 영문 기본으로 유지됩니다. (한국어 모드에서만 작동)",
      createToggleSwitch(state.autoKoreanImeOnSearch, (next) => {
        cb.onToggleAutoKoreanIme(next);
        rerenderModalBody();
      }),
    ),
  );

  // [ID 5.4] 내 작업공간 전체 검색 추가 포함 폴더 (사용자 주요 폴더 + 즐겨찾기는 자동 포함)
  const addRootBtn = document.createElement("button");
  addRootBtn.type = "button";
  addRootBtn.className = "wfb-setting-mini-btn";
  addRootBtn.textContent = "+ 폴더 추가";
  addRootBtn.title = "전체 검색에 추가할 폴더 또는 드라이브 경로 입력";
  addRootBtn.addEventListener("click", () => {
    void cb.onAddExtraSearchRoot().then((added) => {
      if (added && activeBackdrop) rerenderModalBody();
    });
  });

  sec1.appendChild(
    createSettingRow(
      "전체 검색 추가 포함 폴더",
      "바탕화면·문서·다운로드 등 사용자 주요 폴더와 즐겨찾기는 자동 포함됩니다. D:\\ 같은 별도 폴더·드라이브를 추가할 수 있습니다.",
      addRootBtn,
    ),
  );

  if (state.extraSearchRoots.length > 0) {
    const rootsList = document.createElement("div");
    rootsList.className = "wfb-extra-roots-list";
    for (const rootPath of state.extraSearchRoots) {
      const chip = document.createElement("div");
      chip.className = "wfb-extra-root-chip";
      const pathSpan = document.createElement("span");
      pathSpan.className = "wfb-extra-root-path";
      pathSpan.textContent = rootPath;
      pathSpan.title = rootPath;
      chip.appendChild(pathSpan);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "wfb-extra-root-remove";
      rmBtn.title = "전체 검색 추가 폴더에서 제거";
      rmBtn.appendChild(createIcon("x", 12));
      rmBtn.addEventListener("click", () => {
        cb.onRemoveExtraSearchRoot(rootPath);
        rerenderModalBody();
      });
      chip.appendChild(rmBtn);
      rootsList.appendChild(chip);
    }
    sec1.appendChild(rootsList);
  }

  sec1.appendChild(
    createSettingRow(
      "트레이 숨김 시 초절전 모드 (TrySuspend)",
      "백그라운드 메모리를 더 아끼지만 창 복귀 시 약간의 지연이나 깜빡임이 생길 수 있습니다.",
      createToggleSwitch(state.traySuspendEnabled, (next) => {
        void cb.onToggleTraySuspend(next).then(() => {
          if (activeBackdrop) rerenderModalBody();
        });
      }),
    ),
  );

  body.appendChild(sec1);

  // 섹션 2: 탐색 & 우클릭
  const sec2 = document.createElement("section");
  sec2.className = "wfb-settings-section";
  const s2Title = document.createElement("div");
  s2Title.className = "wfb-settings-section-title";
  s2Title.textContent = "탐색 & 우클릭";
  sec2.appendChild(s2Title);

  sec2.appendChild(
    createSettingRow(
      "고정 탭에서 폴더 진입 시 새 탭으로 열기",
      "핀 고정된 허브 탭(바탕화면 등)을 유지한 채 하위 폴더를 새 탭으로 엽니다.",
      createToggleSwitch(state.pinnedTabOpensNewTab, (next) => {
        cb.onTogglePinnedTabNewTab(next);
        rerenderModalBody();
      }),
    ),
  );

  // [ID 4.1] 폴더 진입 · 카드 펼침 · 하위 폴더 펼침 시 직계 1단계 하위 폴더 자동 펼침 (직접 접은 폴더는 예외 유지)
  sec2.appendChild(
    createSettingRow(
      "폴더·카드 펼칠 때 1단계 하위 폴더 자동 펼침",
      "폴더에 들어가거나 카드·하위 폴더를 펼칠 때 바로 아래 1단계 폴더들을 자동으로 펼칩니다. 직접 접은 폴더는 접힌 상태를 기억합니다.",
      createToggleSwitch(state.autoExpandOneLevelSubfolders, (next) => {
        cb.onToggleAutoExpandOneLevelSubfolders(next);
        rerenderModalBody();
      }),
    ),
  );

  sec2.appendChild(
    createSettingRow(
      "기본 우클릭 메뉴 방식",
      "하이브리드: 0ms 전용 메뉴(Shift+우클릭 원본) · Windows 원본: 탐색기 메뉴 즉시 열기(Shift+우클릭 전용 메뉴)",
      createSegmentControl<ContextMenuMode>(
        [
          { value: "hybrid", label: "하이브리드" },
          { value: "native", label: "Windows 원본" },
        ],
        state.contextMenuMode,
        (mode) => {
          cb.onChangeContextMenuMode(mode);
          rerenderModalBody();
        },
      ),
    ),
  );

  body.appendChild(sec2);

  // 섹션 3: 화면 표시
  const sec3 = document.createElement("section");
  sec3.className = "wfb-settings-section";
  const s3Title = document.createElement("div");
  s3Title.className = "wfb-settings-section-title";
  s3Title.textContent = "화면 표시";
  sec3.appendChild(s3Title);

  sec3.appendChild(
    createSettingRow(
      "테마",
      "OS 시스템 설정을 따르거나 라이트/다크 모드를 고정합니다.",
      createSegmentControl<ThemeMode>(
        [
          { value: "system", label: "시스템" },
          { value: "light", label: "라이트" },
          { value: "dark", label: "다크" },
        ],
        state.theme,
        (theme) => {
          cb.onChangeTheme(theme);
          rerenderModalBody();
        },
      ),
    ),
  );

  sec3.appendChild(
    createSettingRow(
      "파일 기본 정렬",
      "카드 내 하위 폴더 아래에 나열되는 파일의 기본 정렬 기준입니다.",
      createSegmentControl<FileSortMode>(
        [
          { value: "modified", label: "최근 수정순" },
          { value: "name", label: "이름순" },
        ],
        state.fileSortMode,
        (mode) => {
          cb.onChangeFileSortMode(mode);
          rerenderModalBody();
        },
      ),
    ),
  );

  sec3.appendChild(
    createSettingRow(
      "Flow 열 N분할 스냅 모드",
      "끄면(기본) 창 크기를 바꿔도 카드 가로 폭이 고정되어 안정적입니다. 켜면 창 너비에 맞춰 열 폭을 N등분으로 자동 맞춤합니다.",
      createToggleSwitch(state.flowSplitMode, (next) => {
        cb.onToggleFlowSplitMode(next);
        rerenderModalBody();
      }),
    ),
  );

  sec3.appendChild(
    createSettingRow(
      "하위 폴더 세로 계층선",
      "카드 호버·포커스 시 2단계 이상 하위 폴더의 세로 계층선을 은은하게 표시합니다.",
      createToggleSwitch(state.showSubfolderGuides, (next) => {
        cb.onToggleSubfolderGuides(next);
        rerenderModalBody();
      }),
    ),
  );

  sec3.appendChild(
    createSettingRow(
      "카드 테두리·배경 상시 표시",
      "비포커스 카드에도 연한 배경과 테두리를 유지합니다. 끄면 포커스 카드만 강조됩니다.",
      createToggleSwitch(state.showCardBorders, (next) => {
        cb.onToggleCardBorders(next);
        rerenderModalBody();
      }),
    ),
  );

  sec3.appendChild(
    createSettingRow(
      "카드 내 5글자 압축 날짜 표시",
      "파일명 우측 끝에 수정일(10:30 / 12.08 / 25.11)을 간략히 병기합니다. (단축키 M)",
      createToggleSwitch(state.showCompactDate, (next) => {
        cb.onToggleCompactDate(next);
        rerenderModalBody();
      }),
    ),
  );

  body.appendChild(sec3);
}

// [ID 1.4] 설정 모달 토글 (툴바 ⚙ 버튼 또는 Ctrl/⌘+,)
export function toggleSettingsModal(state: AppState, cb: SettingsModalCallbacks): void {
  if (activeBackdrop) {
    closeSettingsModal();
    return;
  }

  currentStateRef = state;
  currentCbRef = cb;
  recordingHotkey = false;

  const backdrop = document.createElement("div");
  backdrop.className = "wfb-modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "wfb-settings-dialog";

  const header = document.createElement("div");
  header.className = "wfb-settings-header";

  const titleWrap = document.createElement("div");
  titleWrap.className = "wfb-settings-title-wrap";
  titleWrap.appendChild(createIcon("settings", 15));
  const title = document.createElement("span");
  title.className = "wfb-modal-title";
  title.textContent = "설정";
  titleWrap.appendChild(title);
  header.appendChild(titleWrap);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "wfb-tool-btn";
  closeBtn.title = "닫기 (Esc)";
  closeBtn.appendChild(createIcon("x", 15));
  closeBtn.addEventListener("click", closeSettingsModal);
  header.appendChild(closeBtn);
  dialog.appendChild(header);

  const body = document.createElement("div");
  body.className = "wfb-settings-body";
  dialog.appendChild(body);

  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  activeBackdrop = backdrop;

  rerenderModalBody();

  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) closeSettingsModal();
  });
}
