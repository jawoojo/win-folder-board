import type { AppState } from "../state/store";
import { findEntryByPath, getActiveTab } from "../state/store";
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
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onToggleCardHeightLock: (cardPath: string) => void;
  onMoveFolderCardByDelta: (rootPath: string, cardPath: string, delta: number) => void;
  onTogglePinFocusedItem: (parentPath: string, itemPath: string) => void;
  onOpenHighlightPalette: (anchorEl: HTMLElement | null, targetPath: string) => void;
  onToggleBoldTarget: (targetPath: string) => void;
  onUndo: () => void;
  onHandleOverlayKey: (e: KeyboardEvent) => boolean;
  onGoParent: () => void;
  onRefresh: () => void;
  onToggleSidebar: () => void;
  onToggleCompactDate: () => void;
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

// [ID 5.3] O(1) DOM 포커스 타겟 갱신 -> 방향키 이동 시 보드 전체 재렌더링 없이 포커스 클래스만 교체
export function applyFocusDom(boardPanesEl: HTMLElement, tab: TabState): void {
  const pane = getActivePaneEl(boardPanesEl, tab.id);
  if (!pane) return;

  pane
    .querySelectorAll<HTMLElement>(".wfb-card.is-focused, .wfb-card-header.is-focused, .wfb-row.is-focused")
    .forEach((el) => el.classList.remove("is-focused"));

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
    focusEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  } else {
    cardEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

// [ID 5.3] 화면 좌표 기반 Flow 열 클러스터링 -> 좌/우 방향키 경계 정지(무순환) 계산용
function groupCardsIntoVisualColumns(pane: HTMLElement): HTMLElement[][] {
  const cards = Array.from(pane.querySelectorAll<HTMLElement>(".wfb-card"));
  const columns: Array<{ left: number; cards: Array<{ top: number; el: HTMLElement }> }> = [];

  for (const el of cards) {
    const rect = el.getBoundingClientRect();
    let col = columns.find((c) => Math.abs(c.left - rect.left) < 40);
    if (!col) {
      col = { left: rect.left, cards: [] };
      columns.push(col);
    }
    col.cards.push({ top: rect.top, el });
  }

  columns.sort((a, b) => a.left - b.left);
  return columns.map((c) => {
    c.cards.sort((a, b) => a.top - b.top);
    return c.cards.map((item) => item.el);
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

function setFocus(state: AppState, tab: TabState, target: FocusTarget, actions: KeyboardActions): void {
  tab.focusedCardPath = target.cardPath;
  tab.focusedItemPath = target.itemPath;
  state.inspectedEntry = findEntryByPath(state, tab, target.itemPath);
  applyFocusDom(actions.boardPanesEl, tab);
  actions.onFocusUpdated(tab);
}

// [ID 5.2] 한글 IME 무관 물리 키코드(e.code) 기반 키보드 퍼스트 내비게이션 바인딩
export function bindKeyboardNavigation(state: AppState, actions: KeyboardActions): void {
  window.addEventListener("keydown", (e) => {
    // 플로팅 팔레트 등 오버레이가 열려 있으면 우선 처리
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

    // [ID 6.4] 통합 Ctrl/⌘+Z 실행 취소
    if (mod && !e.shiftKey && !e.altKey && e.code === "KeyZ") {
      e.preventDefault();
      actions.onUndo();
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
    if (e.code === "F5" || (mod && e.code === "KeyR")) {
      e.preventDefault();
      actions.onRefresh();
      return;
    }
    if (!mod && !e.altKey && e.code === "KeyM") {
      e.preventDefault();
      actions.onToggleCompactDate();
      return;
    }
    if (!mod && !e.altKey && e.code === "Backspace") {
      e.preventDefault();
      actions.onGoParent();
      return;
    }

    const tab = getActiveTab(state);
    if (!tab) return;
    const pane = getActivePaneEl(actions.boardPanesEl, tab.id);
    if (!pane) return;

    const cards = Array.from(pane.querySelectorAll<HTMLElement>(".wfb-card"));
    if (cards.length === 0) return;

    // [ID 6.1] Shift + ←/→ -> 포커스된 폴더 카드 순서 1칸 좌/우 이동
    if (!mod && !e.altKey && e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
      if (tab.focusedCardPath) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
        );
        if (cardEl && cardEl.dataset.isRootFiles !== "1") {
          e.preventDefault();
          actions.onMoveFolderCardByDelta(
            tab.rootPath,
            tab.focusedCardPath,
            e.code === "ArrowRight" ? 1 : -1,
          );
        }
      }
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

    // [ID 6.2] = 키 -> 7색 파스텔 형광펜 플로팅 팔레트 오픈 (파일 및 폴더 카드 모두 지원)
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

    // [ID 6.2] Ctrl/⌘ + B 또는 * (Shift+8 / NumpadMultiply) -> 굵게(Bold) 토글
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

    // [ID 5.2] 1~9 숫자 키 -> N번째 카드로 즉시 점프
    if (!mod && !e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
      const idx = Number(e.code.slice(5)) - 1;
      const cardEl = cards[idx];
      if (cardEl) {
        e.preventDefault();
        setFocus(state, tab, focusCardFirstMeaningfulTarget(cardEl), actions);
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
    if (mod && !e.altKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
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

      const columns = groupCardsIntoVisualColumns(pane);
      const colIdx = columns.findIndex((col) =>
        col.some((c) => c.dataset.cardPath === tab.focusedCardPath),
      );
      if (colIdx === -1) return;

      const nextColIdx = e.code === "ArrowRight" ? colIdx + 1 : colIdx - 1;
      if (nextColIdx < 0 || nextColIdx >= columns.length) return;

      const curCenterY = getFocusedElementCenterY(pane);
      let bestCard = columns[nextColIdx][0];
      let bestDist = Number.POSITIVE_INFINITY;
      for (const candidate of columns[nextColIdx]) {
        const r = candidate.getBoundingClientRect();
        const dist = Math.abs(r.top + r.height / 2 - curCenterY);
        if (dist < bestDist) {
          bestDist = dist;
          bestCard = candidate;
        }
      }
      setFocus(state, tab, focusCardFirstMeaningfulTarget(bestCard), actions);
      return;
    }

    // [ID 5.2] ↑ / ↓, Ctrl+↑/↓, PgUp/PgDn, U/D -> 카드 내 항목 이동 및 경계 넘김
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
      const curTargets = getCardTargets(cards[curCardIdx]);
      if (curTargets.length === 0) return;

      const curTargetIdx = Math.max(
        0,
        curTargets.findIndex((t) => t.itemPath === tab.focusedItemPath),
      );

      if (mod && isUp) {
        setFocus(state, tab, curTargets[0], actions);
        return;
      }
      if (mod && isDown) {
        setFocus(state, tab, curTargets[curTargets.length - 1], actions);
        return;
      }
      if (isPageUp || isPageDown) {
        const delta = isPageDown ? 15 : -15;
        const clamped = Math.max(0, Math.min(curTargets.length - 1, curTargetIdx + delta));
        setFocus(state, tab, curTargets[clamped], actions);
        return;
      }

      const step = isDown ? 1 : -1;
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

    // [ID 5.2] Enter -> 파일은 즉시 기본 앱 실행, 폴더 헤더/하위폴더는 해당 폴더 진입 (Ctrl+Enter 새 탭)
    if (e.code === "Enter" && !e.altKey) {
      if (!tab.focusedCardPath) return;
      e.preventDefault();

      if (tab.focusedItemPath === null) {
        const cardEl = pane.querySelector<HTMLElement>(
          `.wfb-card[data-card-path="${CSS.escape(tab.focusedCardPath)}"]`,
        );
        if (cardEl && cardEl.dataset.isRootFiles !== "1") {
          actions.onEnterFolder(
            tab.id,
            tab.focusedCardPath,
            cardEl.dataset.cardName ?? "폴더",
            mod,
          );
        }
        return;
      }

      const rowEl = pane.querySelector<HTMLElement>(
        `.wfb-row[data-item-path="${CSS.escape(tab.focusedItemPath)}"]`,
      );
      if (!rowEl) return;

      if (rowEl.dataset.isDir === "1") {
        actions.onEnterFolder(
          tab.id,
          tab.focusedItemPath,
          rowEl.dataset.itemName ?? "폴더",
          mod,
        );
      } else {
        actions.onOpenFilePath(tab.focusedItemPath);
      }
      return;
    }

    // [ID 5.2] Space -> 폴더 헤더 접기/펼치기, 하위폴더 행 인라인 펼침/접기
    if (e.code === "Space" && !mod && !e.altKey) {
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
