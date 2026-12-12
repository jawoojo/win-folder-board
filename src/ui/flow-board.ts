import type { AppState, FlatCardRow } from "../state/store";
import {
  DEFAULT_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  ROW_HEIGHT_PX,
  cardWindowKey,
  flattenCardRows,
  getActiveTab,
  getCardOrderKey,
  getCardSizeConfig,
  getOrderedCards,
  getSecondaryTab,
  isItemPinned,
} from "../state/store";
import type { CardSizeConfig, CardSizePreset, FolderCard, FsEntry, TabState } from "../types";
import { formatCompactDate } from "./format";
import { createIcon, getEntryIconName } from "./icons";

const FLOW_COLUMN_GAP = 12;
const PANE_PADDING_LEFT = 14;
// [ID 4.1.3] 가상 윈도우 휠 누적 임계치(px) & 1회 이벤트 최대 이동 행 상한
const CARD_WHEEL_STEP_PX = 50;
const CARD_WHEEL_MAX_ROWS_PER_EVENT = 2;
const CARD_WHEEL_RESET_MS = 180;

const cardWheelAccum = new Map<string, number>();
const cardWheelTimers = new Map<string, number>();

export interface ContextMenuTarget {
  kind: "row" | "card" | "empty";
  tabId: string;
  cardPath: string;
  parentPath: string;
  entry?: FsEntry;
  card?: FolderCard;
}

export interface FlowBoardCallbacks {
  onFocusPane: (tabId: string) => void;
  onEnterFolder: (tabId: string, folderPath: string, folderName: string, forceNewTab: boolean) => void;
  onOpenFile: (entry: FsEntry) => void;
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onInspectEntry: (entry: FsEntry | null) => void;
  onFocusCardItem: (tabId: string, cardPath: string, itemPath: string | null) => void;
  onSelectRowClick: (
    tabId: string,
    cardPath: string,
    entry: FsEntry,
    flatRows: FlatCardRow[],
    modifiers: { ctrl: boolean; shift: boolean },
  ) => void;
  onUpdateCardSize: (cardPath: string, config: CardSizeConfig) => void;
  onColumnWidthChange: (width: number) => void;
  onTogglePinItem: (parentPath: string, itemPath: string) => void;
  onCommitInlineRename: (oldPath: string, newName: string) => void;
  onCancelInlineRename: () => void;
  onContextMenu: (e: MouseEvent, target: ContextMenuTarget) => void;
}

// [ID 4.1.2] 프리셋별 표시 행 한도 계산 (대=1열 꽉참, ∞=무제한)
export function computeCardRowLimit(cfg: CardSizeConfig, paneHeight: number): number {
  switch (cfg.preset) {
    case "s":
      return 4;
    case "m":
      return 15;
    case "l": {
      const avail = Math.max(260, paneHeight - 76);
      return Math.max(8, Math.floor(avail / ROW_HEIGHT_PX));
    }
    case "custom":
      return Math.max(2, Math.min(200, cfg.rows ?? 15));
    case "inf":
      return Number.POSITIVE_INFINITY;
  }
}

function measureActualCardsRightEdge(pane: HTMLElement): number {
  const paneRect = pane.getBoundingClientRect();
  let maxRight = PANE_PADDING_LEFT;
  pane.querySelectorAll<HTMLElement>(".wfb-card").forEach((card) => {
    const r = card.getBoundingClientRect();
    const rightInPane = r.right - paneRect.left + pane.scrollLeft;
    if (rightInPane > maxRight) maxRight = rightInPane;
  });
  return Math.ceil(maxRight + PANE_PADDING_LEFT);
}

// [ID 4.1.5] 오른쪽 끝 폴더 접기 시 브라우저 scrollLeft 강제 클램핑(화면 점프) 방어용 동적 우측 여백 적용
function restoreScrollWithTrailingSlack(
  pane: HTMLElement,
  savedScrollLeft: number,
  sameRoot: boolean,
): void {
  if (!sameRoot || savedScrollLeft <= 0) {
    pane.scrollLeft = 0;
    return;
  }

  const naturalScrollWidth = pane.scrollWidth;
  const neededRightEdge = Math.ceil(savedScrollLeft + pane.clientWidth);

  if (neededRightEdge > naturalScrollWidth) {
    const slack = document.createElement("div");
    slack.className = "wfb-tail-slack";
    slack.style.left = `${neededRightEdge - 1}px`;
    pane.appendChild(slack);

    let currentSlackRight = neededRightEdge;
    pane.addEventListener(
      "scroll",
      () => {
        const viewRight = Math.ceil(pane.scrollLeft + pane.clientWidth);
        if (viewRight < currentSlackRight) {
          const nextSlack = Math.max(naturalScrollWidth, viewRight);
          if (nextSlack <= naturalScrollWidth) {
            slack.remove();
            currentSlackRight = naturalScrollWidth;
          } else {
            currentSlackRight = nextSlack;
            slack.style.left = `${nextSlack - 1}px`;
          }
        }
      },
      { passive: true },
    );
  }

  pane.scrollLeft = savedScrollLeft;
}

// [ID 4.1] Flow 단일 2D 보드 렌더러 (순수 좌우 가로 스크롤 + 다단 연속 이어짐 + 가상 윈도우 스크롤)
export function renderBoardPanes(container: HTMLElement, state: AppState, cb: FlowBoardCallbacks): void {
  const prevPaneState = new Map<string, { scrollLeft: number; rootPath: string }>();
  container.querySelectorAll<HTMLElement>(".wfb-pane[data-tab-id]").forEach((el) => {
    const id = el.dataset.tabId;
    if (id) {
      prevPaneState.set(id, {
        scrollLeft: el.scrollLeft,
        rootPath: el.dataset.rootPath ?? "",
      });
    }
  });

  const paneHeight = container.clientHeight || window.innerHeight - 100;

  container.textContent = "";
  container.classList.toggle("is-split", state.splitEnabled);
  container.style.setProperty("--flow-col-width", `${state.columnWidth}px`);

  const primary = getActiveTab(state);
  if (primary) {
    const pane = renderSinglePane(primary, true, paneHeight, state, cb);
    container.appendChild(pane);
    const prev = prevPaneState.get(primary.id);
    if (prev) {
      restoreScrollWithTrailingSlack(pane, prev.scrollLeft, prev.rootPath === primary.rootPath);
    }
    requestAnimationFrame(() => rebuildColumnResizers(pane, container, state, cb));
  }

  const secondary = getSecondaryTab(state);
  if (state.splitEnabled && secondary) {
    const pane = renderSinglePane(secondary, false, paneHeight, state, cb);
    container.appendChild(pane);
    const prev = prevPaneState.get(secondary.id);
    if (prev) {
      restoreScrollWithTrailingSlack(pane, prev.scrollLeft, prev.rootPath === secondary.rootPath);
    }
    requestAnimationFrame(() => rebuildColumnResizers(pane, container, state, cb));
  }
}

function renderSinglePane(
  tab: TabState,
  isPrimary: boolean,
  paneHeight: number,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const pane = document.createElement("section");
  pane.className = `wfb-pane${isPrimary ? " is-active-pane" : ""}`;
  pane.dataset.tabId = tab.id;
  pane.dataset.rootPath = tab.rootPath;
  pane.addEventListener("mousedown", () => {
    if (!isPrimary) cb.onFocusPane(tab.id);
  });

  // [ID 6.3] 빈 캔버스 우클릭 메뉴 -> 현재 루트에 새 파일/새 폴더 생성 지원
  pane.addEventListener("contextmenu", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".wfb-card")) return;
    e.preventDefault();
    cb.onContextMenu(e, {
      kind: "empty",
      tabId: tab.id,
      cardPath: tab.rootPath,
      parentPath: tab.rootPath,
    });
  });

  // [ID 4.1.3] Flow 휠 라우팅 (픽셀 누적기 + 노치 클램프로 1~2칸 정밀 스크롤)
  pane.addEventListener(
    "wheel",
    (e: WheelEvent) => {
      if (e.shiftKey) {
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (delta !== 0) {
          pane.scrollLeft += delta;
          e.preventDefault();
        }
        return;
      }

      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const windowedCard = target?.closest<HTMLElement>('.wfb-card[data-windowed="true"]');
      if (windowedCard && e.deltaY !== 0) {
        const cardPath = windowedCard.dataset.cardPath;
        if (cardPath && tab.snapshot) {
          const card = tab.snapshot.cards.find((c) => c.path === cardPath);
          if (card) {
            e.preventDefault();
            const activePaneHeight = pane.clientHeight || paneHeight;
            let normDelta = e.deltaY;
            if (e.deltaMode === 1) normDelta *= ROW_HEIGHT_PX;
            else if (e.deltaMode === 2) normDelta *= activePaneHeight;

            const winKey = cardWindowKey(tab.id, card.path);
            const flatRows = flattenCardRows(state, card);
            const limit = computeCardRowLimit(getCardSizeConfig(state, card.path), activePaneHeight);
            const maxOffset = Math.max(0, flatRows.length - limit);
            const curOffset = Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(winKey) ?? 0));

            let accum = (cardWheelAccum.get(winKey) ?? 0) + normDelta;
            if ((curOffset <= 0 && accum < 0) || (curOffset >= maxOffset && accum > 0)) {
              accum = 0;
            }

            const prevTimer = cardWheelTimers.get(winKey);
            if (prevTimer !== undefined) window.clearTimeout(prevTimer);
            cardWheelTimers.set(
              winKey,
              window.setTimeout(() => {
                cardWheelAccum.delete(winKey);
                cardWheelTimers.delete(winKey);
              }, CARD_WHEEL_RESET_MS),
            );

            const rawSteps = Math.trunc(accum / CARD_WHEEL_STEP_PX);
            if (rawSteps === 0) {
              cardWheelAccum.set(winKey, accum);
              return;
            }

            const clampedSteps = Math.max(
              -CARD_WHEEL_MAX_ROWS_PER_EVENT,
              Math.min(CARD_WHEEL_MAX_ROWS_PER_EVENT, rawSteps),
            );
            const nextAccum = clampedSteps === rawSteps ? accum - rawSteps * CARD_WHEEL_STEP_PX : 0;
            cardWheelAccum.set(winKey, nextAccum);
            scrollCardWindowInPlace(windowedCard, card, tab, activePaneHeight, clampedSteps, state, cb);
            return;
          }
        }
      }

      if (Math.abs(e.deltaY) > 0) {
        pane.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false },
  );

  if (tab.loading && !tab.snapshot) {
    const empty = document.createElement("div");
    empty.className = "wfb-empty";
    empty.textContent = "폴더를 불러오는 중...";
    pane.appendChild(empty);
    return pane;
  }

  if (tab.error) {
    const err = document.createElement("div");
    err.className = "wfb-empty is-error";
    err.textContent = tab.error;
    pane.appendChild(err);
    return pane;
  }

  const snapshot = tab.snapshot;
  if (!snapshot || snapshot.cards.length === 0) {
    const empty = document.createElement("div");
    empty.className = "wfb-empty";
    empty.textContent = "표시할 파일이나 폴더가 없습니다.";
    pane.appendChild(empty);
    return pane;
  }

  const flow = document.createElement("div");
  flow.className = "wfb-flow";

  const orderedCards = getOrderedCards(state, snapshot.rootPath, snapshot.cards);
  orderedCards.forEach((card, index) => {
    flow.appendChild(renderCard(card, index, paneHeight, tab, state, cb));
  });

  pane.appendChild(flow);

  const resizersOverlay = document.createElement("div");
  resizersOverlay.className = "wfb-col-resizers";
  pane.appendChild(resizersOverlay);

  return pane;
}

// [ID 4.1.1] 열 경계선마다 투명 리사이즈 바 오버레이 배치
function rebuildColumnResizers(
  pane: HTMLElement,
  panesContainer: HTMLElement,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  const overlay = pane.querySelector<HTMLElement>(".wfb-col-resizers");
  if (!overlay) return;
  overlay.textContent = "";

  const colW = state.columnWidth;
  const pitch = colW + FLOW_COLUMN_GAP;
  const totalWidth = measureActualCardsRightEdge(pane);
  const colCount = Math.max(1, Math.min(40, Math.ceil((totalWidth - PANE_PADDING_LEFT) / pitch)));

  for (let col = 0; col < colCount; col++) {
    const bar = document.createElement("div");
    bar.className = "wfb-col-resizer";
    bar.style.left = `${Math.round(PANE_PADDING_LEFT + col * pitch + colW)}px`;
    bar.title = "좌우 드래그로 열 너비 조절 (더블클릭 260px 초기화)";

    bar.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      state.columnWidth = DEFAULT_COLUMN_WIDTH;
      panesContainer.style.setProperty("--flow-col-width", `${DEFAULT_COLUMN_WIDTH}px`);
      cb.onColumnWidthChange(DEFAULT_COLUMN_WIDTH);
      requestAnimationFrame(() => rebuildColumnResizers(pane, panesContainer, state, cb));
    });

    bar.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = state.columnWidth;
      const divisor = Math.max(1, col + 1);
      document.body.classList.add("is-col-resizing");

      const onMove = (moveEvent: MouseEvent) => {
        const deltaPerCol = (moveEvent.clientX - startX) / divisor;
        const next = Math.max(
          MIN_COLUMN_WIDTH,
          Math.min(MAX_COLUMN_WIDTH, Math.round(startWidth + deltaPerCol)),
        );
        state.columnWidth = next;
        panesContainer.style.setProperty("--flow-col-width", `${next}px`);
        overlay.querySelectorAll<HTMLElement>(".wfb-col-resizer").forEach((b, idx) => {
          b.style.left = `${Math.round(PANE_PADDING_LEFT + idx * (next + FLOW_COLUMN_GAP) + next)}px`;
        });
      };

      const onUp = () => {
        document.body.classList.remove("is-col-resizing");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        cb.onColumnWidthChange(state.columnWidth);
        requestAnimationFrame(() => rebuildColumnResizers(pane, panesContainer, state, cb));
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    overlay.appendChild(bar);
  }
}

// [ID 4.1.3] 가상 윈도우 카드 내부 스크롤 -> 전체 보드 재렌더 없이 해당 카드 본문만 O(limit) 교체
export function scrollCardWindowInPlace(
  cardEl: HTMLElement,
  card: FolderCard,
  tab: TabState,
  paneHeight: number,
  deltaRows: number,
  state: AppState,
  cb: FlowBoardCallbacks,
): boolean {
  const flatRows = flattenCardRows(state, card);
  const sizeCfg = getCardSizeConfig(state, card.path);
  const limit = computeCardRowLimit(sizeCfg, paneHeight);
  if (flatRows.length <= limit || !Number.isFinite(limit)) return false;

  const key = cardWindowKey(tab.id, card.path);
  const maxOffset = Math.max(0, flatRows.length - limit);
  const curOffset = Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(key) ?? 0));
  const nextOffset = Math.max(0, Math.min(maxOffset, curOffset + deltaRows));
  if (nextOffset === curOffset) return false;

  state.cardWindowOffsets.set(key, nextOffset);
  const bodyEl = cardEl.querySelector<HTMLElement>(".wfb-card-body");
  if (bodyEl) {
    populateCardBody(bodyEl, flatRows, nextOffset, limit, sizeCfg, card.path, tab, state, cb);
  }
  const badgeEl = cardEl.querySelector<HTMLElement>(".wfb-card-window-badge");
  if (badgeEl) {
    badgeEl.textContent = `${nextOffset + 1}-${Math.min(flatRows.length, nextOffset + limit)}/${flatRows.length}`;
  }
  return true;
}

// [ID 6.5] 인라인 이름 바꾸기 입력창 빌더 (확장자 제외 파일명 자동 선택)
function createInlineRenameInput(
  oldPath: string,
  currentName: string,
  isDir: boolean,
  cb: FlowBoardCallbacks,
): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "wfb-inline-rename";
  input.value = currentName;
  let settled = false;

  const commit = () => {
    if (settled) return;
    settled = true;
    const next = input.value.trim();
    if (!next || next === currentName) {
      cb.onCancelInlineRename();
    } else {
      cb.onCommitInlineRename(oldPath, next);
    }
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    cb.onCancelInlineRename();
  };

  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("dblclick", (e) => e.stopPropagation());
  input.addEventListener("pointerdown", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.code === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commit();
    } else if (e.code === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  });
  input.addEventListener("blur", commit);

  requestAnimationFrame(() => {
    input.focus();
    const dot = !isDir ? currentName.lastIndexOf(".") : -1;
    if (dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  });

  return input;
}

function renderCard(
  card: FolderCard,
  cardIndex: number,
  paneHeight: number,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const isFocused = tab.focusedCardPath === card.path;
  const isHeaderFocused = isFocused && tab.focusedItemPath === null;
  const isCollapsed = state.collapsedCards.has(card.path);
  const sizeCfg = getCardSizeConfig(state, card.path);
  const cardHl = state.highlights.get(card.path);
  const cardBold = state.boldItems.has(card.path);
  const orderKey = getCardOrderKey(card);
  const isRootMoved = card.isRootFiles && cardIndex > 0;
  const isCarryTarget = Boolean(
    state.carry &&
      state.carry.targetCardPath === card.path &&
      state.carry.targetFolderPath === card.path,
  );

  const flatRows = isCollapsed ? [] : flattenCardRows(state, card);
  const limit = computeCardRowLimit(sizeCfg, paneHeight);
  const isWindowed = !isCollapsed && Number.isFinite(limit) && flatRows.length > limit;
  const winKey = cardWindowKey(tab.id, card.path);
  const maxOffset = isWindowed ? Math.max(0, flatRows.length - limit) : 0;
  const offset = isWindowed ? Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(winKey) ?? 0)) : 0;
  if (isWindowed) {
    state.cardWindowOffsets.set(winKey, offset);
  }

  const section = document.createElement("article");
  section.className =
    `wfb-card${isFocused ? " is-focused" : ""}${card.isRootFiles ? " is-root-card" : ""}` +
    `${isRootMoved ? " is-root-moved" : ""}${isCollapsed ? " is-collapsed" : ""}` +
    `${sizeCfg.locked ? " is-height-locked" : ""}${isCarryTarget ? " is-carry-target" : ""}`;
  section.dataset.cardPath = card.path;
  section.dataset.orderKey = orderKey;
  section.dataset.cardName = card.name;
  section.dataset.cardIndex = String(cardIndex);
  section.dataset.isRootFiles = card.isRootFiles ? "1" : "0";
  section.dataset.windowed = isWindowed ? "true" : "false";

  // [ID 6.3] 카드 빈 영역/헤더 우클릭 컨텍스트 메뉴
  section.addEventListener("contextmenu", (e) => {
    if ((e.target as HTMLElement | null)?.closest(".wfb-row")) return;
    e.preventDefault();
    e.stopPropagation();
    cb.onFocusCardItem(tab.id, card.path, null);
    cb.onContextMenu(e, {
      kind: "card",
      tabId: tab.id,
      cardPath: card.path,
      parentPath: card.path,
      card,
    });
  });

  if (card.isRootFiles && !isRootMoved) {
    const hoverZone = document.createElement("div");
    hoverZone.className = "wfb-root-hover-zone";

    const grip = document.createElement("div");
    grip.className = "wfb-root-hover-grip";
    grip.title = "드래그 또는 Shift+←/→로 직속 파일 카드 순서 변경";
    grip.appendChild(createIcon("grip-horizontal", 12));
    hoverZone.appendChild(grip);
    section.appendChild(hoverZone);
  } else if (card.isRootFiles && isRootMoved) {
    const header = document.createElement("div");
    header.className = `wfb-card-header is-root-moved-header${isHeaderFocused ? " is-focused" : ""}`;
    header.dataset.cardPath = card.path;
    header.addEventListener("click", () => {
      cb.onFocusCardItem(tab.id, card.path, null);
      cb.onToggleCardCollapse(card.path);
    });

    header.appendChild(createIcon("grip-horizontal", 12, "wfb-root-header-grip"));
    header.appendChild(createIcon(isCollapsed ? "chevron-right" : "chevron-down", 13, "wfb-chevron"));

    const titleWrap = document.createElement("span");
    titleWrap.className = "wfb-card-title is-root-moved-title";
    titleWrap.textContent = card.name;
    header.appendChild(titleWrap);

    if (sizeCfg.locked) {
      const lockBadge = createIcon("lock", 11, "wfb-card-lock-badge");
      lockBadge.title = "높이 강제 고정 활성 (L 키로 토글)";
      header.appendChild(lockBadge);
    }

    if (isWindowed) {
      const winBadge = document.createElement("span");
      winBadge.className = "wfb-card-window-badge";
      winBadge.textContent = `${offset + 1}-${Math.min(flatRows.length, offset + limit)}/${flatRows.length}`;
      header.appendChild(winBadge);
    } else {
      const count = document.createElement("span");
      count.className = "wfb-card-count";
      count.textContent = String(card.totalCount);
      header.appendChild(count);
    }

    section.appendChild(header);
  } else {
    const header = document.createElement("div");
    header.className = `wfb-card-header${isHeaderFocused ? " is-focused" : ""}`;
    header.dataset.cardPath = card.path;
    const isRenamingCard = state.renamingPath === card.path;
    header.addEventListener("click", () => {
      if (isRenamingCard) return;
      cb.onFocusCardItem(tab.id, card.path, null);
      cb.onToggleCardCollapse(card.path);
    });

    header.appendChild(createIcon(isCollapsed ? "chevron-right" : "chevron-down", 13, "wfb-chevron"));
    header.appendChild(createIcon("folder", 14, "wfb-card-folder-icon"));

    if (isRenamingCard) {
      header.appendChild(createInlineRenameInput(card.path, card.name, true, cb));
    } else {
      const titleWrap = document.createElement("span");
      titleWrap.className = "wfb-card-title";
      titleWrap.title = card.path;

      const titleText = document.createElement("span");
      titleText.className = `wfb-name-text${cardHl ? ` hl-${cardHl}` : ""}${cardBold ? " is-bold" : ""}`;
      titleText.textContent = card.name;
      titleWrap.appendChild(titleText);
      header.appendChild(titleWrap);
    }

    if (sizeCfg.locked) {
      const lockBadge = createIcon("lock", 11, "wfb-card-lock-badge");
      lockBadge.title = "높이 강제 고정 활성 (L 키로 토글)";
      header.appendChild(lockBadge);
    }

    if (isWindowed) {
      const winBadge = document.createElement("span");
      winBadge.className = "wfb-card-window-badge";
      winBadge.textContent = `${offset + 1}-${Math.min(flatRows.length, offset + limit)}/${flatRows.length}`;
      winBadge.title = "카드 위에서 마우스 휠로 내부 스크롤 (Shift+휠: 보드 가로 스크롤)";
      header.appendChild(winBadge);
    } else {
      const count = document.createElement("span");
      count.className = "wfb-card-count";
      count.textContent = String(card.totalCount);
      header.appendChild(count);
    }

    const enterBtn = document.createElement("button");
    enterBtn.type = "button";
    enterBtn.className = "wfb-card-enter";
    enterBtn.title = "이 폴더로 들어가기 (Ctrl+클릭: 새 탭)";
    enterBtn.appendChild(createIcon("arrow-right", 13));
    enterBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onEnterFolder(tab.id, card.path, card.name, e.ctrlKey || e.metaKey);
    });
    enterBtn.addEventListener("mousedown", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        cb.onEnterFolder(tab.id, card.path, card.name, true);
      }
    });
    header.appendChild(enterBtn);

    section.appendChild(header);
  }

  if (!isCollapsed) {
    const body = document.createElement("div");
    body.className = "wfb-card-body";
    populateCardBody(body, flatRows, offset, limit, sizeCfg, card.path, tab, state, cb);

    section.appendChild(body);
    section.appendChild(
      renderCardFooter(card, flatRows, offset, limit, sizeCfg, body, section, tab, state, cb),
    );
  }

  return section;
}

function populateCardBody(
  bodyEl: HTMLElement,
  flatRows: FlatCardRow[],
  offset: number,
  limit: number,
  sizeCfg: CardSizeConfig,
  cardPath: string,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  bodyEl.textContent = "";

  const visibleRows = Number.isFinite(limit) ? flatRows.slice(offset, offset + limit) : flatRows;

  if (visibleRows.length === 0) {
    const emptyRow = document.createElement("div");
    emptyRow.className = "wfb-card-empty";
    emptyRow.textContent = "비어 있음";
    bodyEl.appendChild(emptyRow);
  } else {
    for (const item of visibleRows) {
      bodyEl.appendChild(createEntryRow(item, flatRows, cardPath, tab, state, cb));
    }
  }

  if (sizeCfg.locked && Number.isFinite(limit)) {
    const renderedCount = Math.max(1, visibleRows.length);
    const padRows = Math.max(0, limit - renderedCount);
    for (let i = 0; i < padRows; i++) {
      const spacer = document.createElement("div");
      spacer.className = "wfb-spacer-row";
      bodyEl.appendChild(spacer);
    }
  }
}

function renderCardFooter(
  card: FolderCard,
  flatRows: FlatCardRow[],
  offset: number,
  currentLimit: number,
  sizeCfg: CardSizeConfig,
  bodyEl: HTMLElement,
  cardEl: HTMLElement,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const footer = document.createElement("div");
  footer.className = "wfb-card-footer";

  const presets: Array<{ id: CardSizePreset; label: string; title: string }> = [
    { id: "s", label: "소", title: "소 (4줄)" },
    { id: "m", label: "중", title: "중 (기본 15줄)" },
    { id: "l", label: "대", title: "대 (1열 꽉참)" },
    { id: "inf", label: "∞", title: "전체 자동 확장" },
  ];

  const group = document.createElement("div");
  group.className = "wfb-preset-group";

  for (const preset of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wfb-preset-btn${sizeCfg.preset === preset.id ? " is-active" : ""}`;
    btn.textContent = preset.label;
    btn.title = preset.title;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const locked = preset.id === "inf" ? false : Boolean(sizeCfg.locked);
      cb.onUpdateCardSize(card.path, { preset: preset.id, locked });
    });
    group.appendChild(btn);
  }

  const lockBtn = document.createElement("button");
  lockBtn.type = "button";
  lockBtn.className = `wfb-preset-btn wfb-lock-btn${sizeCfg.locked ? " is-active" : ""}`;
  lockBtn.appendChild(createIcon(sizeCfg.locked ? "lock" : "unlock", 11));
  const lockText = document.createElement("span");
  lockText.textContent = "고정";
  lockBtn.appendChild(lockText);
  lockBtn.title = "카드 높이 강제 고정 (파일이 적어도 지정 높이를 유지)";
  lockBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const nextLocked = !sizeCfg.locked;
    const nextPreset: CardSizePreset = nextLocked && sizeCfg.preset === "inf" ? "l" : sizeCfg.preset;
    cb.onUpdateCardSize(card.path, {
      preset: nextPreset,
      rows: sizeCfg.rows,
      locked: nextLocked,
    });
  });
  group.appendChild(lockBtn);

  footer.appendChild(group);

  const dragHandle = document.createElement("button");
  dragHandle.type = "button";
  dragHandle.className = "wfb-height-drag";
  const renderDragLabel = (rows?: number) => {
    dragHandle.textContent = "";
    dragHandle.appendChild(createIcon("chevrons-up-down", 11));
    if (rows !== undefined) {
      const s = document.createElement("span");
      s.textContent = `${rows}줄`;
      dragHandle.appendChild(s);
    }
  };
  renderDragLabel(sizeCfg.preset === "custom" ? (sizeCfg.rows ?? 15) : undefined);
  dragHandle.title = "상하 드래그로 카드 표시 줄 수 조절";
  dragHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const initialRows = Number.isFinite(currentLimit) ? currentLimit : Math.max(4, Math.min(40, flatRows.length));
    let currentRows = initialRows;
    cardEl.classList.add("is-height-dragging");
    document.body.classList.add("is-row-resizing");

    const onMove = (moveEvent: MouseEvent) => {
      const deltaRows = Math.round((moveEvent.clientY - startY) / ROW_HEIGHT_PX);
      const nextRows = Math.max(2, Math.min(200, initialRows + deltaRows));
      if (nextRows === currentRows) return;
      currentRows = nextRows;
      const liveCfg: CardSizeConfig = { preset: "custom", rows: currentRows, locked: true };
      populateCardBody(bodyEl, flatRows, offset, currentRows, liveCfg, card.path, tab, state, cb);
      renderDragLabel(currentRows);
    };

    const onUp = () => {
      cardEl.classList.remove("is-height-dragging");
      document.body.classList.remove("is-row-resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cb.onUpdateCardSize(card.path, { preset: "custom", rows: currentRows, locked: true });
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
  footer.appendChild(dragHandle);

  return footer;
}

function createEntryRow(
  flatRow: FlatCardRow,
  allCardRows: FlatCardRow[],
  cardPath: string,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const { entry, depth, parentPath } = flatRow;
  const row = document.createElement("div");
  const isItemFocused = tab.focusedCardPath === cardPath && tab.focusedItemPath === entry.path;
  const isSelected = state.selectedPaths.has(entry.path);
  const isCut = state.clipboard?.mode === "cut" && state.clipboard.paths.includes(entry.path);
  const isExpanded = entry.isDir && state.expandedSubfolders.has(entry.path);
  const pinned = isItemPinned(state, parentPath, entry.path);
  const hl = state.highlights.get(entry.path);
  const bold = state.boldItems.has(entry.path);
  const isRenaming = state.renamingPath === entry.path;
  const isCarryRow = Boolean(
    state.carry &&
      state.carry.targetCardPath === cardPath &&
      state.carry.targetFolderPath === entry.path &&
      state.carry.targetFolderPath !== cardPath,
  );

  row.className =
    `wfb-row${entry.isDir ? " is-dir" : ""}${isItemFocused ? " is-focused" : ""}` +
    `${isSelected ? " is-selected" : ""}${isCut ? " is-cut" : ""}` +
    `${pinned ? " is-pinned" : ""}${depth > 0 ? " has-tree-guides" : ""}` +
    `${isCarryRow ? " is-carry-target" : ""}`;
  row.dataset.cardPath = cardPath;
  row.dataset.parentPath = parentPath;
  row.dataset.itemPath = entry.path;
  row.dataset.itemName = entry.name;
  row.dataset.isDir = entry.isDir ? "1" : "0";
  row.dataset.depth = String(depth);
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.title = entry.name;

  // [ID 4.1.4] 2단계 이상 하위 폴더 세로 계층선 -> 개별 border-left 1px 선으로 Windows 비정수 DPI 유령선·두께 편차 차단
  if (depth > 0) {
    const guides = document.createElement("span");
    guides.className = "wfb-row-guides";
    guides.setAttribute("aria-hidden", "true");
    for (let i = 0; i < depth; i++) {
      const line = document.createElement("span");
      line.className = "wfb-row-guide-line";
      line.style.left = `${i * 14}px`;
      guides.appendChild(line);
    }
    row.appendChild(guides);
  }

  // [ID 6.3] 개별 항목 우클릭 컨텍스트 메뉴
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    cb.onContextMenu(e, {
      kind: "row",
      tabId: tab.id,
      cardPath,
      parentPath,
      entry,
    });
  });

  row.addEventListener("mouseenter", () => cb.onInspectEntry(entry));
  row.addEventListener("mouseleave", () => cb.onInspectEntry(null));

  row.addEventListener("click", (e) => {
    if (isRenaming) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const shift = e.shiftKey;
    if (ctrl || shift) {
      e.preventDefault();
      cb.onSelectRowClick(tab.id, cardPath, entry, allCardRows, { ctrl, shift });
      return;
    }
    cb.onSelectRowClick(tab.id, cardPath, entry, allCardRows, { ctrl: false, shift: false });
    if (entry.isDir) {
      cb.onToggleSubfolder(entry.path);
    }
  });

  row.addEventListener("dblclick", () => {
    if (!isRenaming && !entry.isDir) {
      cb.onOpenFile(entry);
    }
  });

  if (entry.isDir) {
    row.appendChild(createIcon(isExpanded ? "chevron-down" : "chevron-right", 12, "wfb-row-chevron"));
  }

  row.appendChild(createIcon(getEntryIconName(entry.isDir, entry.extension), 14, "wfb-row-icon"));

  if (isRenaming) {
    row.appendChild(createInlineRenameInput(entry.path, entry.name, entry.isDir, cb));
  } else {
    const nameWrap = document.createElement("span");
    nameWrap.className = "wfb-row-name";

    const nameText = document.createElement("span");
    nameText.className = `wfb-name-text${hl ? ` hl-${hl}` : ""}${bold ? " is-bold" : ""}`;
    nameText.textContent = entry.name;
    nameWrap.appendChild(nameText);
    row.appendChild(nameWrap);
  }

  if (entry.isCloudPlaceholder) {
    const cloud = createIcon("cloud", 12, "wfb-cloud-badge");
    cloud.title = "클라우드 전용 파일";
    row.appendChild(cloud);
  }

  if (state.showCompactDate && entry.modifiedMs > 0) {
    const dateEl = document.createElement("span");
    dateEl.className = "wfb-row-date";
    dateEl.textContent = formatCompactDate(entry.modifiedMs);
    row.appendChild(dateEl);
  }

  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = `wfb-row-pin${pinned ? " is-pinned" : ""}`;
  pinBtn.title = pinned ? "상단 고정 해제 (P · 드래그로 고정 순서 변경)" : "상단 고정 (P)";
  pinBtn.appendChild(createIcon("pin", 11));
  pinBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    cb.onTogglePinItem(parentPath, entry.path);
  });
  row.appendChild(pinBtn);

  if (entry.isDir) {
    const enterBtn = document.createElement("button");
    enterBtn.type = "button";
    enterBtn.className = "wfb-row-enter";
    enterBtn.title = "이 폴더로 들어가기";
    enterBtn.appendChild(createIcon("arrow-right", 12));
    enterBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onEnterFolder(tab.id, entry.path, entry.name, e.ctrlKey || e.metaKey);
    });
    row.appendChild(enterBtn);
  }

  return row;
}
