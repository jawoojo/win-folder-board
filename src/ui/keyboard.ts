import type { AppState, CarryDirection } from "../state/store";
import {
  findEntryByPath,
  flattenCardRows,
  getActiveTab,
  getDetailOrderedEntries,
  getOrderedCards,
} from "../state/store";
import type { TabState } from "../types";

export interface FocusTarget {
  cardPath: string;
  itemPath: string | null; // null = 카드 헤더 포커스
}

export interface KeyboardActions {
  boardPanesEl: HTMLElement;
  onFocusUpdated: (tab: TabState) => void;
  onOpenFilePath: (path: string) => void;
  onEnterFolder: (tabId: string, folderPath: string, folderName: string, forceNewTab: boolean) => void;
  onStartEditMemoCard: (tabId: string, cardPath: string) => void;
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onToggleCardHeightLock: (cardPath: string) => void;
  onScrollCardWindow: (tabId: string, cardPath: string, deltaRows: number) => boolean;
  onMoveFolderCardByDelta: (rootPath: string, orderKey: string, delta: number) => void;
  onTogglePinFocusedItem: (parentPath: string, itemPath: string) => void;
  onOpenHighlightPalette: (anchorEl: HTMLElement | null, targetPath: string) => void;
  onToggleBoldTarget: (targetPath: string) => void;
  onUndo: () => void;
  onHandleOverlayKey: (e: KeyboardEvent) => boolean;
  onFocusSearch: () => void;
  onFocusAddressBar: () => void;
  onToggleShortcutModal: () => void;
  onToggleSettingsModal: () => void;
  onRangeSelect: (tabId: string, cardPath: string, anchorPath: string, focusPath: string) => void;
  onRangeSelectFolderCards: (tabId: string, anchorCardPath: string, focusCardPath: string) => void;
  onSelectAllInCard: (tabId: string, cardPath: string) => void;
  onClearTransientStates: () => boolean;
  onHideWindow: () => void;
  onCopySelected: () => void;
  onCutSelected: () => void;
  onPasteToFocused: () => void;
  onStartRename: (path: string) => void;
  onNewFile: () => void;
  onNewFolder: () => void;
  onTrashSelected: () => void;
  onBulkFoldSubfolders: (expand: boolean) => void;
  onStepCarry?: (direction: CarryDirection) => void;
  onCommitCarry: () => void;
  onCancelCarry: () => void;
  onMoveSelectedToFavoriteIndex: (idx: number) => void;
  onNavigateFavoriteByIndex: (idx: number, openInNewTab: boolean) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoParent: () => void;
  onRefresh: () => void;
  onToggleSidebar: () => void;
  onToggleCompactDate: () => void;
  onToggleViewMode: () => void;
  onNewTab: () => void;
  onCloseActiveTab: () => void;
  onSwitchTabByIndex: (idx: number) => void;
  onCycleTab: (delta: number) => void;
}

function getActivePaneEl(boardPanesEl: HTMLElement, tabId: string): HTMLElement | null {
  return boardPanesEl.querySelector<HTMLElement>(`.wfb-pane[data-tab-id="${CSS.escape(tabId)}"]`);
}

function getCardTargets(cardEl: HTMLElement): FocusTarget[] {
  const cardPath = cardEl.dataset.cardPath ?? "";
  const isRootFiles = cardEl.dataset.isRootFiles === "1";
  const targets: FocusTarget[] = [];

  if (!isRootFiles) {
    targets.push({ cardPath, itemPath: null });
  }

  cardEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]").forEach((row) => {
    const itemPath = row.dataset.itemPath;
    if (itemPath) {
      targets.push({ cardPath, itemPath });
    }
  });

  return targets;
}

const PARENT_SCOPE_CLASSES = [
  "is-parent-scope",
  "is-parent-scope-start",
  "is-parent-scope-end",
];

function isPathInsideDir(itemPath: string, dirPath: string): boolean {
  return itemPath.startsWith(`${dirPath}/`) || itemPath.startsWith(`${dirPath}\\`);
}

function rowIndentMarginPx(depth: number): number {
  return depth > 0 ? depth * 14 + 2 : 0;
}

// [ID 4.1] 직속 부모 제목 줄과 소속 자식 행 전체를 왼쪽 끝선이 일치하는 하나의 둥근 직사각형 덩어리로 마킹
function applyUnifiedParentScopeBlock(parentRowEl: HTMLElement | null, childRows: HTMLElement[]): void {
  if (childRows.length === 0) return;
  const parentDepth = Number(parentRowEl?.dataset.depth ?? "0");
  const parentMargin = parentRowEl ? rowIndentMarginPx(parentDepth) : 0;
  if (parentRowEl) {
    parentRowEl.classList.add("is-parent-scope-start");
  }
  for (let i = 0; i < childRows.length; i++) {
    const r = childRows[i];
    const rowDepth = Number(r.dataset.depth ?? "0");
    const inset = Math.max(0, rowIndentMarginPx(rowDepth) - parentMargin);
    r.style.setProperty("--parent-scope-inset", `${inset}px`);
    r.classList.add("is-parent-scope");
    if (i === childRows.length - 1) {
      r.classList.add("is-parent-scope-end");
    }
  }
}

// [ID 5.3] O(1) DOM 포커스 타겟 갱신 -> 방향키 이동 시 보드 전체 재렌더링 없이 포커스·직속 부모 영역 음영 클래스만 교체
export function applyFocusDom(boardPanesEl: HTMLElement, tab: TabState, shouldScrollIntoView = true): void {
  const pane = getActivePaneEl(boardPanesEl, tab.id);
  if (!pane) return;

  pane
    .querySelectorAll<HTMLElement>(
      ".wfb-card.is-focused, .wfb-card-header.is-focused, .wfb-row.is-focused, " +
        ".wfb-card-header.is-parent-focused, .wfb-row.is-parent-focused, .wfb-row.is-parent-scope",
    )
    .forEach((el) => {
      el.classList.remove("is-focused", "is-parent-focused", ...PARENT_SCOPE_CLASSES);
      el.style.removeProperty("--parent-scope-inset");
    });

  if (!tab.focusedCardPath) return;

  const cardEl = pane.querySelector<HTMLElement>(
    `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
  );
  if (!cardEl) return;
  cardEl.classList.add("is-focused");

  let focusEl: HTMLElement | null = null;
  if (tab.focusedItemPath === null) {
    focusEl = cardEl.querySelector<HTMLElement>(".wfb-card-header");
  } else {
    focusEl = cardEl.querySelector<HTMLElement>(
      `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
    );
  }

  if (focusEl) {
    focusEl.classList.add("is-focused");

    // [ID 4.1] 직속 부모 하위 폴더(depth >= 1) 5% 중립 음영 O(1) 반영 -> depth 0은 카드 자체 음영으로 구분되므로 헤더 음영 생략
    if (tab.focusedItemPath !== null) {
      const parentPath = focusEl.dataset.parentPath ?? "";
      if (parentPath && parentPath !== tab.focusedCardPath) {
        const parentRowEl = cardEl.querySelector<HTMLElement>(
          `.wfb-row[data-item-path="${CSS.escape(parentPath)}"]`,
        );
        parentRowEl?.classList.add("is-parent-focused");
        const scopeRows = Array.from(cardEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]")).filter(
          (r) => {
            const p = r.dataset.itemPath ?? "";
            return p.length > 0 && isPathInsideDir(p, parentPath);
          },
        );
        applyUnifiedParentScopeBlock(parentRowEl, scopeRows);
      }
    }

    if (shouldScrollIntoView) {
      focusEl.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  } else if (shouldScrollIntoView) {
    cardEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

interface VisualColumnItem {
  el: HTMLElement;
  target: FocusTarget;
  centerY: number;
}

function groupFocusableElementsIntoColumns(pane: HTMLElement): VisualColumnItem[][] {
  const nodes = Array.from(pane.querySelectorAll<HTMLElement>(".wfb-card-header, .wfb-row[data-item-path]"));
  const columns: Array<{ left: number; items: VisualColumnItem[] }> = [];

  for (const el of nodes) {
    const cardPath = el.dataset.cardPath ?? el.closest<HTMLElement>(".wfb-card")?.dataset.cardPath ?? "";
    if (!cardPath) continue;
    const itemPath = el.classList.contains("wfb-row") ? (el.dataset.itemPath ?? null) : null;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;

    let col = columns.find((c) => Math.abs(c.left - rect.left) < 40);
    if (!col) {
      col = { left: rect.left, items: [] };
      columns.push(col);
    }
    col.items.push({ el, target: { cardPath, itemPath }, centerY: rect.top + rect.height / 2 });
  }

  columns.sort((a, b) => a.left - b.left);
  return columns.map((c) => {
    c.items.sort((a, b) => a.centerY - b.centerY);
    return c.items;
  });
}

function getFocusedElement(pane: HTMLElement): HTMLElement | null {
  return (
    pane.querySelector<HTMLElement>(".wfb-row.is-focused") ??
    pane.querySelector<HTMLElement>(".wfb-card-header.is-focused") ??
    pane.querySelector<HTMLElement>(".wfb-card.is-focused")
  );
}

function getFocusedElementCenterY(pane: HTMLElement): number {
  const focused = getFocusedElement(pane);
  if (!focused) return 0;
  const r = focused.getBoundingClientRect();
  return r.top + r.height / 2;
}

function focusCardFirstMeaningfulTarget(cardEl: HTMLElement): FocusTarget {
  const targets = getCardTargets(cardEl);
  if (targets.length >= 2 && targets[0].itemPath === null) {
    return targets[1];
  }
  return targets[0] ?? { cardPath: cardEl.dataset.cardPath ?? "", itemPath: null };
}

function ensureInitialFocus(pane: HTMLElement, tab: TabState): boolean {
  if (tab.focusedCardPath) return false;
  const firstCard = pane.querySelector<HTMLElement>(".wfb-card");
  if (!firstCard) return false;
  const target = focusCardFirstMeaningfulTarget(firstCard);
  tab.focusedCardPath = target.cardPath;
  tab.focusedItemPath = target.itemPath;
  return true;
}

// [ID 5.4] 검색창에서 ↓ / Esc / Tab으로 보드에 진입할 때 기존 유효 포커스 유지 또는 첫 번째 항목 즉시 포커스
export function focusBoardFromOutside(boardPanesEl: HTMLElement, state: AppState, tab: TabState): boolean {
  const pane = getActivePaneEl(boardPanesEl, tab.id);
  if (!pane) return false;

  let hasValidFocus = false;
  if (tab.focusedCardPath) {
    const cardEl = pane.querySelector<HTMLElement>(
      `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
    );
    if (cardEl) {
      if (tab.focusedItemPath === null) {
        hasValidFocus = cardEl.dataset.isRootFiles !== "1";
      } else {
        hasValidFocus =
          cardEl.querySelector<HTMLElement>(
            `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
          ) !== null;
      }
    }
  }

  if (!hasValidFocus) {
    tab.focusedCardPath = null;
    tab.focusedItemPath = null;
    if (!ensureInitialFocus(pane, tab)) return false;
  }

  state.inspectedEntry = findEntryByPath(state, tab, tab.focusedItemPath);
  applyFocusDom(boardPanesEl, tab, true);
  return true;
}

function setFocus(state: AppState, tab: TabState, target: FocusTarget, actions: KeyboardActions): void {
  tab.focusedCardPath = target.cardPath;
  tab.focusedItemPath = target.itemPath;
  // [ID 6.6] 일반 포커스 이동 시 이전 Shift 다중 선택과 앵커를 즉시 초기화 -> 다음 Shift 선택이 새 위치부터 시작되게 보장
  state.selectionAnchorPath = target.itemPath ?? target.cardPath;
  if (state.selectedPaths.size > 0) {
    state.selectedPaths.clear();
    const pane = getActivePaneEl(actions.boardPanesEl, tab.id);
    pane
      ?.querySelectorAll<HTMLElement>(".wfb-row.is-selected, .wfb-card.is-selected, .wfb-card-header.is-selected")
      .forEach((el) => {
        el.classList.remove("is-selected");
      });
  }
  state.inspectedEntry = findEntryByPath(state, tab, target.itemPath);
  applyFocusDom(actions.boardPanesEl, tab);
  actions.onFocusUpdated(tab);
}

// [ID 5.2] 한글 IME 무관 물리 키코드(e.code) 기반 키보드 퍼스트 내비게이션 바인딩
export function bindKeyboardNavigation(state: AppState, actions: KeyboardActions): void {
  // [ID 6.7] Alt 들고 이동 중 Alt 키를 떼면 대상 폴더에 즉시 드롭, 창 포커스 이탈(Alt+Tab 등) 시 안전 취소
  window.addEventListener("keyup", (e) => {
    if ((e.key === "Alt" || e.code === "AltLeft" || e.code === "AltRight") && state.carry) {
      actions.onCommitCarry();
    }
  });

  window.addEventListener("blur", () => {
    if (state.carry) {
      actions.onCancelCarry();
    }
  });

  // [ID 3.11] 마우스 측면 뒤로/앞으로 버튼(Button 3 / 4) -> Windows 탐색기·브라우저와 동일 동작
  window.addEventListener("mousedown", (e) => {
    if (e.button === 3 || e.button === 4) {
      e.preventDefault();
    }
  });
  window.addEventListener("mouseup", (e) => {
    if (e.button === 3) {
      e.preventDefault();
      actions.onGoBack();
    } else if (e.button === 4) {
      e.preventDefault();
      actions.onGoForward();
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;

    // 플로팅 팔레트 / 모달 등 오버레이 최우선 처리
    if (actions.onHandleOverlayKey(e)) {
      return;
    }

    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl &&
      (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.tagName === "SELECT")
    ) {
      if (e.code === "Escape") {
        targetEl.blur();
      }
      return;
    }

    const mod = e.ctrlKey || e.metaKey;

    // [ID 6.8] ? 키 -> 단축키 치트시트 모달 토글
    if (!mod && !e.altKey && (e.key === "?" || (e.shiftKey && e.code === "Slash"))) {
      e.preventDefault();
      actions.onToggleShortcutModal();
      return;
    }

    // [ID 1.4] Ctrl/⌘ + , -> 설정 모달 토글
    if (mod && !e.altKey && !e.shiftKey && e.code === "Comma") {
      e.preventDefault();
      actions.onToggleSettingsModal();
      return;
    }

    // [ID 5.4] / 또는 Ctrl/⌘+F -> 상단 보드 내 초고속 검색창 즉시 포커스
    if ((!mod && !e.altKey && !e.shiftKey && e.code === "Slash") || (mod && !e.altKey && e.code === "KeyF")) {
      e.preventDefault();
      actions.onFocusSearch();
      return;
    }

    // [ID 3.10] Ctrl/⌘+L 또는 Alt+D -> Windows 탐색기 스타일 인라인 주소창 포커스
    if (
      (mod && !e.altKey && !e.shiftKey && e.code === "KeyL") ||
      (!mod && e.altKey && !e.shiftKey && e.code === "KeyD")
    ) {
      e.preventDefault();
      actions.onFocusAddressBar();
      return;
    }

    // [ID 6.6 / 6.7 / 1.7] Esc -> 1순위 들고 이동·다중 선택·잘라내기 취소 -> 2순위 비어 있을 때 창 트레이 숨김(옵션)
    if (e.code === "Escape") {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (actions.onClearTransientStates()) {
        e.preventDefault();
        return;
      }
      if (state.escToHideWindow) {
        e.preventDefault();
        actions.onHideWindow();
      }
      return;
    }

    // [ID 6.4] 통합 Ctrl/⌘+Z 실행 취소
    if (mod && !e.shiftKey && !e.altKey && e.code === "KeyZ") {
      e.preventDefault();
      actions.onUndo();
      return;
    }

    // [ID 6.6] Ctrl/⌘ + C / X / V 복사·잘라내기·붙여넣기
    if (mod && !e.altKey && !e.shiftKey && e.code === "KeyC") {
      e.preventDefault();
      actions.onCopySelected();
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && e.code === "KeyX") {
      e.preventDefault();
      actions.onCutSelected();
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && e.code === "KeyV") {
      e.preventDefault();
      actions.onPasteToFocused();
      return;
    }

    // [ID 6.5] Delete 또는 Ctrl/⌘+Backspace -> OS 휴지통 안전 삭제
    if (e.code === "Delete" || (mod && e.code === "Backspace")) {
      e.preventDefault();
      actions.onTrashSelected();
      return;
    }

    // 전역 앱/탭 제어 단축키
    if (mod && e.code === "Backslash") {
      e.preventDefault();
      actions.onToggleSidebar();
      return;
    }
    if (mod && e.code === "KeyT") {
      e.preventDefault();
      actions.onNewTab();
      return;
    }
    if (mod && e.code === "KeyW") {
      e.preventDefault();
      actions.onCloseActiveTab();
      return;
    }
    if (mod && e.code === "Tab") {
      e.preventDefault();
      actions.onCycleTab(e.shiftKey ? -1 : 1);
      return;
    }
    if (mod && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      e.preventDefault();
      actions.onSwitchTabByIndex(Number(e.code.slice(5)) - 1);
      return;
    }
    // [ID 4.2 / 5.2] 1~9 -> N번째 즐겨찾기 폴더 즉시 이동 (Shift+1~9: 새 탭, 빈 폴더·자세히 보기·사이드바 접힘 공용)
    if (!mod && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      e.preventDefault();
      actions.onNavigateFavoriteByIndex(Number(e.code.slice(5)) - 1, e.shiftKey);
      return;
    }
    // [ID 4.2 / 6.7] Alt + 1~9 -> 선택/포커스 항목을 N번째 즐겨찾기 폴더로 원키 즉시 이동 (보드·자세히 보기 공용)
    if (!mod && e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
      e.preventDefault();
      actions.onMoveSelectedToFavoriteIndex(Number(e.code.slice(5)) - 1);
      return;
    }
    if (e.code === "F5" || (mod && e.code === "KeyR")) {
      e.preventDefault();
      actions.onRefresh();
      return;
    }
    if (!mod && !e.altKey && !e.shiftKey && e.code === "KeyM") {
      e.preventDefault();
      actions.onToggleCompactDate();
      return;
    }
    // [ID 4.10] V 키 -> 현재 폴더 2D Flow 보드 <-> 1열 자세히 보기 즉시 토글
    if (!mod && !e.altKey && !e.shiftKey && e.code === "KeyV") {
      e.preventDefault();
      actions.onToggleViewMode();
      return;
    }
    if (!mod && !e.altKey && e.code === "Backspace") {
      e.preventDefault();
      actions.onGoParent();
      return;
    }

    // [ID 6.5] N / Shift+N -> 포커스 폴더에 새 파일 / 새 폴더 생성
    if (!mod && !e.altKey && e.code === "KeyN") {
      e.preventDefault();
      if (e.shiftKey) actions.onNewFolder();
      else actions.onNewFile();
      return;
    }

    // [ID 6.8] [ / ] -> 포커스 폴더 하위(또는 전체) 일괄 접기/펼치기
    if (!mod && !e.altKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
      e.preventDefault();
      actions.onBulkFoldSubfolders(e.code === "BracketRight");
      return;
    }

    const tab = getActiveTab(state);
    if (!tab) return;
    const pane = getActivePaneEl(actions.boardPanesEl, tab.id);
    if (!pane) return;

    const cards = Array.from(pane.querySelectorAll<HTMLElement>(".wfb-card"));
    if (cards.length === 0) return;

    // [ID 6.6] Ctrl/⌘ + A -> 현재 포커스 카드 전체 항목 선택 (폴더 메모 카드는 제외)
    if (mod && !e.altKey && !e.shiftKey && e.code === "KeyA") {
      if (tab.focusedCardPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
        );
        if (cardEl?.dataset.isMemo === "1") return;
        e.preventDefault();
        actions.onSelectAllInCard(tab.id, tab.focusedCardPath);
      }
      return;
    }

    // [ID 6.5] F2 / R -> 제자리 인라인 이름 바꾸기 (직속 카드 · 폴더 메모 카드는 파일명 고정이므로 제외)
    if (
      (!mod && !e.altKey && !e.shiftKey && e.code === "F2") ||
      (!mod && !e.altKey && !e.shiftKey && e.code === "KeyR")
    ) {
      const targetPath = tab.focusedItemPath ?? tab.focusedCardPath;
      if (targetPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath ?? "")}"]`,
        );
        if (
          tab.focusedItemPath === null &&
          (cardEl?.dataset.isRootFiles === "1" || cardEl?.dataset.isMemo === "1")
        ) {
          return;
        }
        e.preventDefault();
        actions.onStartRename(targetPath);
      }
      return;
    }

    // [ID 3.11] Windows 탐색기 기본 단축키: Alt+← 뒤로 · Alt+→ 앞으로 · Alt+↑ 상위 폴더
    // -> Carry 모드 로직은 보존하되, 탐색기 본연의 이동 단축키를 최우선 배치
    if (!mod && e.altKey && !e.shiftKey && e.code === "ArrowLeft") {
      e.preventDefault();
      actions.onGoBack();
      return;
    }
    if (!mod && e.altKey && !e.shiftKey && e.code === "ArrowRight") {
      e.preventDefault();
      actions.onGoForward();
      return;
    }
    if (!mod && e.altKey && !e.shiftKey && e.code === "ArrowUp") {
      e.preventDefault();
      actions.onGoParent();
      return;
    }

    // [ID 6.1 / 6.1.1 / 6.6] Ctrl/⌘ + Shift + ←/→ -> 포커스된 카드(직속·메모 카드 포함) 순서 1칸 좌/우 이동
    if (mod && !e.altKey && e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
      if (tab.focusedCardPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
        );
        const orderKey = cardEl?.dataset.orderKey;
        if (orderKey) {
          e.preventDefault();
          actions.onMoveFolderCardByDelta(
            tab.rootPath,
            orderKey,
            e.code === "ArrowRight" ? 1 : -1,
          );
        }
      }
      return;
    }

    // [ID 6.6 / 4.10] Shift + ↑/↓/←/→ -> 1단계 폴더 카드 4방향 다중 선택 · 카드/자세히 보기 파일 범위 다중 선택
    if (
      !mod &&
      !e.altKey &&
      e.shiftKey &&
      (e.code === "ArrowUp" ||
        e.code === "ArrowDown" ||
        e.code === "ArrowLeft" ||
        e.code === "ArrowRight")
    ) {
      if (!tab.snapshot) return;
      const isDetailPane = pane.dataset.viewMode === "detail";
      const isHoriz = e.code === "ArrowLeft" || e.code === "ArrowRight";

      // 1) 보드 뷰에서 폴더 카드 헤더 포커스 상태 -> 실제 폴더 카드들 사이를 4방향으로 범위 다중 선택
      if (!isDetailPane && tab.focusedItemPath === null && tab.focusedCardPath) {
        const realFolders = getOrderedCards(state, tab.rootPath, tab.snapshot.cards).filter(
          (c) => !c.isRootFiles && !c.isMemo,
        );
        const folderPaths = realFolders.map((c) => c.path);
        const curIdx = folderPaths.indexOf(tab.focusedCardPath);
        if (curIdx === -1) return;

        let nextPath: string | null = null;
        if (isHoriz) {
          // 시각적 인접 열에서 가장 가까운 실제 폴더 카드 헤더 탐색
          const headerNodes = Array.from(
            pane.querySelectorAll<HTMLElement>('.wfb-card-header[data-is-real-folder="1"]'),
          );
          const cols: Array<{ left: number; items: Array<{ path: string; centerY: number }> }> = [];
          for (const h of headerNodes) {
            const p = h.dataset.cardPath ?? "";
            if (!p) continue;
            const r = h.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            let col = cols.find((c) => Math.abs(c.left - r.left) < 40);
            if (!col) {
              col = { left: r.left, items: [] };
              cols.push(col);
            }
            col.items.push({ path: p, centerY: r.top + r.height / 2 });
          }
          cols.sort((a, b) => a.left - b.left);
          const colIdx = cols.findIndex((c) => c.items.some((it) => it.path === tab.focusedCardPath));
          const targetColIdx = e.code === "ArrowRight" ? colIdx + 1 : colIdx - 1;
          if (colIdx !== -1 && targetColIdx >= 0 && targetColIdx < cols.length) {
            const curCenterY = getFocusedElementCenterY(pane);
            let best = cols[targetColIdx].items[0];
            let bestDist = Number.POSITIVE_INFINITY;
            for (const cand of cols[targetColIdx].items) {
              const d = Math.abs(cand.centerY - curCenterY);
              if (d < bestDist) {
                bestDist = d;
                best = cand;
              }
            }
            nextPath = best.path;
          } else {
            const step = e.code === "ArrowRight" ? 1 : -1;
            const clamped = Math.max(0, Math.min(folderPaths.length - 1, curIdx + step));
            nextPath = folderPaths[clamped];
          }
        } else {
          const step = e.code === "ArrowDown" ? 1 : -1;
          const clamped = Math.max(0, Math.min(folderPaths.length - 1, curIdx + step));
          nextPath = folderPaths[clamped];
        }

        if (!nextPath) return;
        e.preventDefault();
        const anchorPath =
          state.selectedPaths.size > 0 &&
          state.selectionAnchorPath &&
          folderPaths.includes(state.selectionAnchorPath)
            ? state.selectionAnchorPath
            : folderPaths[curIdx];
        actions.onRangeSelectFolderCards(tab.id, anchorPath, nextPath);
        return;
      }

      // 2) 행 포커스(보드 내 파일·자세히 보기) -> ↑/↓ 범위 다중 선택
      if (isHoriz) return;

      let orderedPaths: string[] = [];
      let targetCardPath = tab.focusedCardPath ?? tab.rootPath;

      if (isDetailPane) {
        orderedPaths = getDetailOrderedEntries(state, tab.snapshot).map((entry) => entry.path);
        targetCardPath = tab.rootPath;
      } else {
        if (!tab.focusedCardPath) return;
        const ordered = getOrderedCards(state, tab.rootPath, tab.snapshot.cards);
        const cardObj = ordered.find((c) => c.path === tab.focusedCardPath);
        if (!cardObj) return;
        orderedPaths = flattenCardRows(state, cardObj).map((r) => r.entry.path);
        targetCardPath = cardObj.path;
      }
      if (orderedPaths.length === 0) return;

      e.preventDefault();
      const curIdx = tab.focusedItemPath ? orderedPaths.indexOf(tab.focusedItemPath) : 0;
      const safeCur = curIdx === -1 ? 0 : curIdx;
      const step = e.code === "ArrowDown" ? 1 : -1;
      const nextIdx = Math.max(0, Math.min(orderedPaths.length - 1, safeCur + step));
      const anchorPath =
        state.selectedPaths.size > 0 && state.selectionAnchorPath
          ? state.selectionAnchorPath
          : orderedPaths[safeCur];
      const nextPath = orderedPaths[nextIdx];
      actions.onRangeSelect(tab.id, targetCardPath, anchorPath, nextPath);
      return;
    }

    // [ID 6.2] P 키 -> 현재 포커스된 파일/하위폴더 상단 핀 고정 토글
    if (!mod && !e.altKey && !e.shiftKey && e.code === "KeyP") {
      if (tab.focusedItemPath) {
        const rowEl = pane.querySelector<HTMLElement>(
          `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
        );
        const parentPath = rowEl?.dataset.parentPath ?? tab.focusedCardPath;
        if (parentPath) {
          e.preventDefault();
          actions.onTogglePinFocusedItem(parentPath, tab.focusedItemPath);
        }
      }
      return;
    }

    // [ID 6.2] = 키 -> 7색 파스텔 형광펜 플로팅 팔레트 오픈
    if (!mod && !e.altKey && !e.shiftKey && e.code === "Equal") {
      const targetPath = tab.focusedItemPath ?? tab.focusedCardPath;
      if (targetPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath ?? "")}"]`,
        );
        if (tab.focusedItemPath === null && cardEl?.dataset.isRootFiles === "1") {
          return;
        }
        e.preventDefault();
        actions.onOpenHighlightPalette(getFocusedElement(pane), targetPath);
      }
      return;
    }

    // [ID 6.2] Ctrl/⌘ + B 또는 * -> 굵게(Bold) 토글
    const isBoldKey =
      (mod && !e.altKey && e.code === "KeyB") ||
      (!mod && !e.altKey && (e.key === "*" || e.code === "NumpadMultiply"));
    if (isBoldKey) {
      const targetPath = tab.focusedItemPath ?? tab.focusedCardPath;
      if (targetPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath ?? "")}"]`,
        );
        if (tab.focusedItemPath === null && cardEl?.dataset.isRootFiles === "1") {
          return;
        }
        e.preventDefault();
        actions.onToggleBoldTarget(targetPath);
      }
      return;
    }

    // [ID 4.1.2] L 키 -> 현재 포커스 카드 높이 강제 고정 토글
    if (!mod && !e.altKey && !e.shiftKey && e.code === "KeyL") {
      if (tab.focusedCardPath) {
        e.preventDefault();
        actions.onToggleCardHeightLock(tab.focusedCardPath);
      }
      return;
    }

    // [ID 5.2] Tab / Shift+Tab -> 카드 단위 순차 이동
    if (!mod && !e.altKey && e.code === "Tab") {
      e.preventDefault();
      if (ensureInitialFocus(pane, tab)) {
        setFocus(state, tab, { cardPath: tab.focusedCardPath!, itemPath: tab.focusedItemPath }, actions);
        return;
      }
      const curIdx = cards.findIndex((c) => c.dataset.cardPath === tab.focusedCardPath);
      const nextIdx = e.shiftKey
        ? Math.max(0, (curIdx === -1 ? 0 : curIdx) - 1)
        : Math.min(cards.length - 1, (curIdx === -1 ? -1 : curIdx) + 1);
      setFocus(state, tab, focusCardFirstMeaningfulTarget(cards[nextIdx]), actions);
      return;
    }

    // [ID 5.2] Ctrl/⌘ + ←/→ -> 첫 번째 / 마지막 카드로 즉시 점프
    if (mod && !e.altKey && !e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
      e.preventDefault();
      const targetCard = e.code === "ArrowLeft" ? cards[0] : cards[cards.length - 1];
      setFocus(state, tab, focusCardFirstMeaningfulTarget(targetCard), actions);
      return;
    }

    // [ID 5.2] ← / → 방향키: 시각적 열 이동 + 양 끝 열 경계 정지(무순환)
    if (!mod && !e.altKey && !e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
      e.preventDefault();
      if (ensureInitialFocus(pane, tab)) {
        setFocus(state, tab, { cardPath: tab.focusedCardPath!, itemPath: tab.focusedItemPath }, actions);
        return;
      }

      const columns = groupFocusableElementsIntoColumns(pane);
      const colIdx = columns.findIndex((col) =>
        col.some(
          (item) =>
            item.target.cardPath === tab.focusedCardPath &&
            item.target.itemPath === tab.focusedItemPath,
        ),
      );
      if (colIdx === -1) return;

      const nextColIdx = e.code === "ArrowRight" ? colIdx + 1 : colIdx - 1;
      if (nextColIdx < 0 || nextColIdx >= columns.length) return;

      const curCenterY = getFocusedElementCenterY(pane);
      let best = columns[nextColIdx][0];
      let bestDist = Number.POSITIVE_INFINITY;
      for (const candidate of columns[nextColIdx]) {
        const dist = Math.abs(candidate.centerY - curCenterY);
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate;
        }
      }
      setFocus(state, tab, best.target, actions);
      return;
    }

    // [ID 5.2] ↑ / ↓, Ctrl+↑/↓, PgUp/PgDn, U/D
    const isUp = e.code === "ArrowUp";
    const isDown = e.code === "ArrowDown";
    const isPageUp = e.code === "PageUp" || (!mod && !e.altKey && !e.shiftKey && e.code === "KeyU");
    const isPageDown = e.code === "PageDown" || (!mod && !e.altKey && !e.shiftKey && e.code === "KeyD");

    if (isUp || isDown || isPageUp || isPageDown) {
      e.preventDefault();
      if (ensureInitialFocus(pane, tab)) {
        setFocus(state, tab, { cardPath: tab.focusedCardPath!, itemPath: tab.focusedItemPath }, actions);
        return;
      }

      const curCardIdx = cards.findIndex((c) => c.dataset.cardPath === tab.focusedCardPath);
      if (curCardIdx === -1) return;
      const curCardEl = cards[curCardIdx];
      const curCardPath = curCardEl.dataset.cardPath ?? "";
      const isWindowed = curCardEl.dataset.windowed === "true";
      const curTargets = getCardTargets(curCardEl);
      if (curTargets.length === 0) return;

      const curTargetIdx = Math.max(
        0,
        curTargets.findIndex((t) => t.itemPath === tab.focusedItemPath),
      );

      if (mod && isUp) {
        if (isWindowed) actions.onScrollCardWindow(tab.id, curCardPath, -9999);
        const refreshed = getCardTargets(curCardEl);
        setFocus(state, tab, refreshed[0] ?? curTargets[0], actions);
        return;
      }
      if (mod && isDown) {
        if (isWindowed) actions.onScrollCardWindow(tab.id, curCardPath, 9999);
        const refreshed = getCardTargets(curCardEl);
        setFocus(state, tab, refreshed[refreshed.length - 1] ?? curTargets[curTargets.length - 1], actions);
        return;
      }
      if (isPageUp || isPageDown) {
        const delta = isPageDown ? 15 : -15;
        if (isWindowed && actions.onScrollCardWindow(tab.id, curCardPath, delta)) {
          const refreshed = getCardTargets(curCardEl);
          const pick = isPageDown ? refreshed[refreshed.length - 1] : refreshed[Math.min(1, refreshed.length - 1)];
          if (pick) setFocus(state, tab, pick, actions);
          return;
        }
        const clamped = Math.max(0, Math.min(curTargets.length - 1, curTargetIdx + delta));
        setFocus(state, tab, curTargets[clamped], actions);
        return;
      }

      const step = isDown ? 1 : -1;
      const hasHeader = curTargets[0]?.itemPath === null;
      const firstRowIdx = hasHeader ? 1 : 0;

      if (isWindowed && step > 0 && curTargetIdx === curTargets.length - 1) {
        if (actions.onScrollCardWindow(tab.id, curCardPath, 1)) {
          const refreshed = getCardTargets(curCardEl);
          setFocus(state, tab, refreshed[refreshed.length - 1], actions);
          return;
        }
      }
      if (isWindowed && step < 0 && curTargetIdx === firstRowIdx) {
        if (actions.onScrollCardWindow(tab.id, curCardPath, -1)) {
          const refreshed = getCardTargets(curCardEl);
          setFocus(state, tab, refreshed[firstRowIdx] ?? refreshed[0], actions);
          return;
        }
      }

      const nextIdx = curTargetIdx + step;
      if (nextIdx >= 0 && nextIdx < curTargets.length) {
        setFocus(state, tab, curTargets[nextIdx], actions);
      } else {
        const nextCardIdx = curCardIdx + step;
        if (nextCardIdx >= 0 && nextCardIdx < cards.length) {
          const nextTargets = getCardTargets(cards[nextCardIdx]);
          if (nextTargets.length > 0) {
            const pick = step > 0 ? nextTargets[0] : nextTargets[nextTargets.length - 1];
            setFocus(state, tab, pick, actions);
          }
        }
      }
      return;
    }

    // [ID 5.2] Enter -> 파일 기본 앱 실행 / 폴더 진입
    if (e.code === "Enter" && !e.altKey) {
      if (!tab.focusedCardPath) return;
      e.preventDefault();

      if (tab.focusedItemPath === null) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
        );
        if (cardEl?.dataset.isMemo === "1") {
          actions.onStartEditMemoCard(tab.id, tab.focusedCardPath);
          return;
        }
        if (cardEl && cardEl.dataset.isRootFiles !== "1") {
          actions.onEnterFolder(tab.id, tab.focusedCardPath, cardEl.dataset.cardName ?? "폴더", mod);
        }
        return;
      }

      const rowEl = pane.querySelector<HTMLElement>(
        `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
      );
      if (!rowEl) return;

      if (rowEl.dataset.isDir === "1") {
        actions.onEnterFolder(tab.id, tab.focusedItemPath, rowEl.dataset.itemName ?? "폴더", mod);
      } else {
        actions.onOpenFilePath(tab.focusedItemPath);
      }
      return;
    }

    // [ID 5.2] Space -> 폴더 헤더 / 하위 폴더 접기·펼치기 (자세히 보기 모드에서는 트리 펼침 미사용)
    if (e.code === "Space" && !mod && !e.altKey) {
      if (pane.dataset.viewMode === "detail") return;
      if (!tab.focusedCardPath) return;
      e.preventDefault();

      if (tab.focusedItemPath === null) {
        actions.onToggleCardCollapse(tab.focusedCardPath);
        return;
      }

      const rowEl = pane.querySelector<HTMLElement>(
        `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
      );
      if (rowEl?.dataset.isDir === "1") {
        actions.onToggleSubfolder(tab.focusedItemPath);
      }
    }
  });
}
