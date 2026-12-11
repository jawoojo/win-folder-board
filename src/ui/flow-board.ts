import type { AppState } from "../state/store";
import {
  DEFAULT_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  ROW_HEIGHT_PX,
  getActiveTab,
  getCardSizeConfig,
  getOrderedCards,
  getOrderedEntries,
  getSecondaryTab,
  isItemPinned,
} from "../state/store";
import type { CardSizeConfig, CardSizePreset, FolderCard, FsEntry, TabState } from "../types";
import { formatCompactDate, getFallbackIcon } from "./format";

export interface FlowBoardCallbacks {
  onFocusPane: (tabId: string) => void;
  onEnterFolder: (tabId: string, folderPath: string, folderName: string, forceNewTab: boolean) => void;
  onOpenFile: (entry: FsEntry) => void;
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onInspectEntry: (entry: FsEntry | null) => void;
  onFocusCardItem: (tabId: string, cardPath: string, itemPath: string | null) => void;
  onUpdateCardSize: (cardPath: string, config: CardSizeConfig) => void;
  onColumnWidthChange: (width: number) => void;
  onReorderFolderCard: (rootPath: string, fromCardPath: string, toCardPath: string) => void;
  onTogglePinItem: (parentPath: string, itemPath: string) => void;
  onReorderPinnedItem: (parentPath: string, fromItemPath: string, toItemPath: string) => void;
}

// [ID 6.1] 내부 드래그 종류 식별용 인메모리 페이로드 (HTML5 dataTransfer 보안 제약 회피)
let activeCardDrag: { rootPath: string; cardPath: string } | null = null;
let activePinnedDrag: { parentPath: string; itemPath: string } | null = null;

// [ID 4.1.2] 프리셋별 CSS 높이 문자열 계산
function computeBodyHeightCss(cfg: CardSizeConfig): string | null {
  switch (cfg.preset) {
    case "s":
      return `${4 * ROW_HEIGHT_PX}px`;
    case "m":
      return `${15 * ROW_HEIGHT_PX}px`;
    case "l":
      return "max(260px, calc(100vh - 172px))";
    case "custom": {
      const rows = Math.max(2, Math.min(200, cfg.rows ?? 15));
      return `${rows * ROW_HEIGHT_PX}px`;
    }
    case "inf":
      return null;
  }
}

// [ID 4.1.2] 카드 본문에 최대 높이 또는 강제 고정 높이 적용
// -> locked=true일 때 height를 강제하여 파일이 0~3개뿐이어도 격자 크기를 그대로 유지
export function applyCardBodySize(bodyEl: HTMLElement, cfg: CardSizeConfig): void {
  const heightCss = computeBodyHeightCss(cfg);
  if (!heightCss) {
    bodyEl.style.height = "";
    bodyEl.style.minHeight = "";
    bodyEl.style.maxHeight = "none";
    bodyEl.style.overflowY = "visible";
    return;
  }

  if (cfg.locked) {
    bodyEl.style.height = heightCss;
    bodyEl.style.minHeight = heightCss;
    bodyEl.style.maxHeight = heightCss;
    bodyEl.style.overflowY = "auto";
  } else {
    bodyEl.style.height = "";
    bodyEl.style.minHeight = "";
    bodyEl.style.maxHeight = heightCss;
    bodyEl.style.overflowY = "auto";
  }
}

// [ID 4.1] Flow 단일 2D 보드 렌더러 (단일 뷰 및 2분할 동시 지원)
export function renderBoardPanes(container: HTMLElement, state: AppState, cb: FlowBoardCallbacks): void {
  // [ID 4.1.1] 리렌더 시 기존 패인 스크롤 위치 보존 -> 실시간 감시 갱신 때 화면 튐 방지
  const prevScrolls = new Map<string, { top: number; left: number }>();
  container.querySelectorAll<HTMLElement>(".wfb-pane[data-tab-id]").forEach((el) => {
    const id = el.dataset.tabId;
    if (id) {
      prevScrolls.set(id, { top: el.scrollTop, left: el.scrollLeft });
    }
  });

  container.textContent = "";
  container.classList.toggle("is-split", state.splitEnabled);
  container.style.setProperty("--flow-col-width", `${state.columnWidth}px`);

  const primary = getActiveTab(state);
  if (primary) {
    const pane = renderSinglePane(primary, true, state, cb);
    container.appendChild(pane);
    const saved = prevScrolls.get(primary.id);
    if (saved) {
      pane.scrollTop = saved.top;
      pane.scrollLeft = saved.left;
    }
  }

  const secondary = getSecondaryTab(state);
  if (state.splitEnabled && secondary) {
    const pane = renderSinglePane(secondary, false, state, cb);
    container.appendChild(pane);
    const saved = prevScrolls.get(secondary.id);
    if (saved) {
      pane.scrollTop = saved.top;
      pane.scrollLeft = saved.left;
    }
  }
}

function renderSinglePane(
  tab: TabState,
  isPrimary: boolean,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const pane = document.createElement("section");
  pane.className = `wfb-pane${isPrimary ? " is-active-pane" : ""}`;
  pane.dataset.tabId = tab.id;
  pane.addEventListener("mousedown", () => {
    if (!isPrimary) cb.onFocusPane(tab.id);
  });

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
    flow.appendChild(renderCard(card, index, snapshot.rootPath, tab, state, cb));
  });

  pane.appendChild(flow);
  return pane;
}

function renderCard(
  card: FolderCard,
  cardIndex: number,
  rootPath: string,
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

  const section = document.createElement("article");
  section.className =
    `wfb-card${isFocused ? " is-focused" : ""}${card.isRootFiles ? " is-root-card" : ""}` +
    `${isCollapsed ? " is-collapsed" : ""}${sizeCfg.locked ? " is-height-locked" : ""}`;
  section.dataset.cardPath = card.path;
  section.dataset.cardName = card.name;
  section.dataset.cardIndex = String(cardIndex);
  section.dataset.isRootFiles = card.isRootFiles ? "1" : "0";

  if (!card.isRootFiles) {
    // [ID 6.1] 폴더 카드 자유 순서 드래그 앤 드롭 (헤더 드래그 -> 다른 카드 위 드롭)
    section.addEventListener("dragover", (e) => {
      if (!activeCardDrag || activeCardDrag.rootPath !== rootPath || activeCardDrag.cardPath === card.path) {
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      section.classList.add("is-drag-over-card");
    });
    section.addEventListener("dragleave", () => {
      section.classList.remove("is-drag-over-card");
    });
    section.addEventListener("drop", (e) => {
      section.classList.remove("is-drag-over-card");
      if (!activeCardDrag || activeCardDrag.rootPath !== rootPath || activeCardDrag.cardPath === card.path) {
        return;
      }
      e.preventDefault();
      const fromPath = activeCardDrag.cardPath;
      activeCardDrag = null;
      cb.onReorderFolderCard(rootPath, fromPath, card.path);
    });

    const header = document.createElement("div");
    header.className = `wfb-card-header${isHeaderFocused ? " is-focused" : ""}`;
    header.draggable = true;
    header.addEventListener("dragstart", (e) => {
      activeCardDrag = { rootPath, cardPath: card.path };
      section.classList.add("is-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", card.path);
      }
    });
    header.addEventListener("dragend", () => {
      activeCardDrag = null;
      section.classList.remove("is-dragging");
    });
    header.addEventListener("click", () => {
      cb.onFocusCardItem(tab.id, card.path, null);
      cb.onToggleCardCollapse(card.path);
    });

    const chevron = document.createElement("span");
    chevron.className = "wfb-chevron";
    // [ID 4.1] OS 표준 꺽쇠 통일: 접힘 '>' · 펼침 'v'
    chevron.textContent = isCollapsed ? "▸" : "▾";
    header.appendChild(chevron);

    const titleWrap = document.createElement("span");
    titleWrap.className = "wfb-card-title";
    titleWrap.title = card.path;

    const titleText = document.createElement("span");
    titleText.className = `wfb-name-text${cardHl ? ` hl-${cardHl}` : ""}${cardBold ? " is-bold" : ""}`;
    titleText.textContent = card.name;
    titleWrap.appendChild(titleText);
    header.appendChild(titleWrap);

    if (sizeCfg.locked) {
      const lockBadge = document.createElement("span");
      lockBadge.className = "wfb-card-lock-badge";
      lockBadge.textContent = "🔒";
      lockBadge.title = "높이 강제 고정 활성 (L 키로 토글)";
      header.appendChild(lockBadge);
    }

    const count = document.createElement("span");
    count.className = "wfb-card-count";
    count.textContent = String(card.totalCount);
    header.appendChild(count);

    // [ID 4.3] 실수 더블클릭 진입 차단 -> 명시적 '→' 버튼으로만 폴더 레벨 진입 (Ctrl/휠 클릭 새 탭)
    const enterBtn = document.createElement("button");
    enterBtn.type = "button";
    enterBtn.className = "wfb-card-enter";
    enterBtn.textContent = "→";
    enterBtn.title = "이 폴더로 들어가기 (Ctrl+클릭: 새 탭)";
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
    applyCardBodySize(body, sizeCfg);

    const orderedItems = getOrderedEntries(state, card.path, card.items);
    if (orderedItems.length === 0) {
      const emptyRow = document.createElement("div");
      emptyRow.className = "wfb-card-empty";
      emptyRow.textContent = "비어 있음";
      body.appendChild(emptyRow);
    } else {
      for (const item of orderedItems) {
        appendEntryRow(body, item, 0, card.path, card.path, tab, state, cb);
      }
    }

    section.appendChild(body);
    section.appendChild(renderCardFooter(card.path, sizeCfg, body, section, cb));
  }

  // [ID 4.1.1] 열 사이 우측 가장자리 드래그 핸들 -> CSS 변수만 갱신해 0ms 부드러운 열 너비 조절
  const colResizer = document.createElement("div");
  colResizer.className = "wfb-col-resizer";
  colResizer.title = "좌우 드래그로 열 너비 조절 (더블클릭 초기화)";
  colResizer.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    cb.onColumnWidthChange(DEFAULT_COLUMN_WIDTH);
  });
  colResizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = state.columnWidth;
    const panesEl = section.closest<HTMLElement>(".wfb-panes");
    document.body.classList.add("is-col-resizing");

    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.max(
        MIN_COLUMN_WIDTH,
        Math.min(MAX_COLUMN_WIDTH, Math.round(startWidth + (moveEvent.clientX - startX))),
      );
      state.columnWidth = next;
      panesEl?.style.setProperty("--flow-col-width", `${next}px`);
    };

    const onUp = () => {
      document.body.classList.remove("is-col-resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cb.onColumnWidthChange(state.columnWidth);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
  section.appendChild(colResizer);

  return section;
}

// [ID 4.1.2] 평소 숨겨진 하단 호버 존 -> 0개 빈 폴더에서도 프리셋(소/중/대/∞), 높이 강제 고정(🔒), ↕ 드래그 조절 제공
function renderCardFooter(
  cardPath: string,
  sizeCfg: CardSizeConfig,
  bodyEl: HTMLElement,
  cardEl: HTMLElement,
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
      cb.onUpdateCardSize(cardPath, { preset: preset.id, locked });
    });
    group.appendChild(btn);
  }

  // [ID 4.1.2] 높이 강제 고정(Lock) 토글 -> 파일이 0~3개여도 지정 높이 유지
  const lockBtn = document.createElement("button");
  lockBtn.type = "button";
  lockBtn.className = `wfb-preset-btn wfb-lock-btn${sizeCfg.locked ? " is-active" : ""}`;
  lockBtn.textContent = sizeCfg.locked ? "🔒 고정됨" : "🔓 고정";
  lockBtn.title = "카드 높이 강제 고정 (파일이 적어도 지정 높이를 유지)";
  lockBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const nextLocked = !sizeCfg.locked;
    const nextPreset: CardSizePreset = nextLocked && sizeCfg.preset === "inf" ? "l" : sizeCfg.preset;
    cb.onUpdateCardSize(cardPath, {
      preset: nextPreset,
      rows: sizeCfg.rows,
      locked: nextLocked,
    });
  });
  group.appendChild(lockBtn);

  footer.appendChild(group);

  // [ID 4.1.2] ↕ 상하 드래그 높이 조절 핸들 (최소 2줄 ~ 최대 200줄)
  const dragHandle = document.createElement("button");
  dragHandle.type = "button";
  dragHandle.className = "wfb-height-drag";
  dragHandle.textContent = sizeCfg.preset === "custom" ? `↕ ${sizeCfg.rows ?? 15}줄` : "↕";
  dragHandle.title = "상하 드래그로 카드 높이 조절 (자동으로 높이 고정)";
  dragHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startHeight = bodyEl.getBoundingClientRect().height;
    let currentRows = Math.max(2, Math.round(startHeight / ROW_HEIGHT_PX));
    cardEl.classList.add("is-height-dragging");
    document.body.classList.add("is-row-resizing");

    const onMove = (moveEvent: MouseEvent) => {
      const nextHeight = Math.max(2 * ROW_HEIGHT_PX, startHeight + (moveEvent.clientY - startY));
      currentRows = Math.max(2, Math.min(200, Math.round(nextHeight / ROW_HEIGHT_PX)));
      const liveCfg: CardSizeConfig = { preset: "custom", rows: currentRows, locked: true };
      applyCardBodySize(bodyEl, liveCfg);
      dragHandle.textContent = `↕ ${currentRows}줄`;
    };

    const onUp = () => {
      cardEl.classList.remove("is-height-dragging");
      document.body.classList.remove("is-row-resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cb.onUpdateCardSize(cardPath, { preset: "custom", rows: currentRows, locked: true });
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
  footer.appendChild(dragHandle);

  return footer;
}

function appendEntryRow(
  container: HTMLElement,
  entry: FsEntry,
  depth: number,
  cardPath: string,
  parentPath: string,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  const row = document.createElement("div");
  const isItemFocused = tab.focusedCardPath === cardPath && tab.focusedItemPath === entry.path;
  const isExpanded = entry.isDir && state.expandedSubfolders.has(entry.path);
  const pinned = isItemPinned(state, parentPath, entry.path);
  const hl = state.highlights.get(entry.path);
  const bold = state.boldItems.has(entry.path);

  row.className = `wfb-row${entry.isDir ? " is-dir" : ""}${isItemFocused ? " is-focused" : ""}${pinned ? " is-pinned" : ""}`;
  row.dataset.cardPath = cardPath;
  row.dataset.parentPath = parentPath;
  row.dataset.itemPath = entry.path;
  row.dataset.itemName = entry.name;
  row.dataset.isDir = entry.isDir ? "1" : "0";
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.title = entry.name;

  // [ID 6.2] 같은 폴더 내 상단 고정 항목끼리 드래그로 순서 자유 변경
  if (pinned) {
    row.draggable = true;
    row.addEventListener("dragstart", (e) => {
      e.stopPropagation();
      activePinnedDrag = { parentPath, itemPath: entry.path };
      row.classList.add("is-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", entry.path);
      }
    });
    row.addEventListener("dragend", () => {
      activePinnedDrag = null;
      row.classList.remove("is-dragging");
    });
    row.addEventListener("dragover", (e) => {
      if (!activePinnedDrag || activePinnedDrag.parentPath !== parentPath || activePinnedDrag.itemPath === entry.path) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      row.classList.add("is-drag-over-row");
    });
    row.addEventListener("dragleave", () => {
      row.classList.remove("is-drag-over-row");
    });
    row.addEventListener("drop", (e) => {
      row.classList.remove("is-drag-over-row");
      if (!activePinnedDrag || activePinnedDrag.parentPath !== parentPath || activePinnedDrag.itemPath === entry.path) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const fromPath = activePinnedDrag.itemPath;
      activePinnedDrag = null;
      cb.onReorderPinnedItem(parentPath, fromPath, entry.path);
    });
  }

  // [ID 4.7] 0ms 상태바 갱신 -> 전체 보드 재렌더링 없이 하단 상태바만 O(1) 업데이트
  row.addEventListener("mouseenter", () => cb.onInspectEntry(entry));
  row.addEventListener("mouseleave", () => cb.onInspectEntry(null));

  row.addEventListener("click", () => {
    cb.onFocusCardItem(tab.id, cardPath, entry.path);
    if (entry.isDir) {
      cb.onToggleSubfolder(entry.path);
    }
  });

  row.addEventListener("dblclick", () => {
    if (!entry.isDir) {
      // [ID 3.6] 탐색기 일치 동작: 파일 더블클릭 시 Windows 기본 앱 즉시 실행
      cb.onOpenFile(entry);
    }
  });

  if (entry.isDir) {
    const chev = document.createElement("span");
    chev.className = "wfb-row-chevron";
    chev.textContent = isExpanded ? "▾" : "▸";
    row.appendChild(chev);
  }

  const iconInfo = getFallbackIcon(entry.isDir, entry.extension);
  const ico = document.createElement("span");
  ico.className = `wfb-row-icon ${iconInfo.cls}`;
  ico.textContent = iconInfo.glyph;
  row.appendChild(ico);

  const nameWrap = document.createElement("span");
  nameWrap.className = "wfb-row-name";

  const nameText = document.createElement("span");
  nameText.className = `wfb-name-text${hl ? ` hl-${hl}` : ""}${bold ? " is-bold" : ""}`;
  nameText.textContent = entry.name;
  nameWrap.appendChild(nameText);
  row.appendChild(nameWrap);

  if (entry.isCloudPlaceholder) {
    const cloud = document.createElement("span");
    cloud.className = "wfb-cloud-badge";
    cloud.textContent = "☁";
    cloud.title = "클라우드 전용 파일";
    row.appendChild(cloud);
  }

  // [ID 4.6] 옵션: 5글자 압축 날짜 우측 정렬 (긴 파일명은 말줄임 처리로 열 깨짐 방지)
  if (state.showCompactDate && entry.modifiedMs > 0) {
    const dateEl = document.createElement("span");
    dateEl.className = "wfb-row-date";
    dateEl.textContent = formatCompactDate(entry.modifiedMs);
    row.appendChild(dateEl);
  }

  // [ID 6.2] 미니멀 압정 아이콘 -> 고정 항목은 항상 작게 표시(클릭 해제), 미고정 항목은 호버 시 노출
  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = `wfb-row-pin${pinned ? " is-pinned" : ""}`;
  pinBtn.textContent = "📌";
  pinBtn.title = pinned ? "상단 고정 해제 (P · 드래그로 고정 순서 변경)" : "상단 고정 (P)";
  pinBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    cb.onTogglePinItem(parentPath, entry.path);
  });
  row.appendChild(pinBtn);

  if (entry.isDir) {
    const enterBtn = document.createElement("button");
    enterBtn.type = "button";
    enterBtn.className = "wfb-row-enter";
    enterBtn.textContent = "→";
    enterBtn.title = "이 폴더로 들어가기";
    enterBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onEnterFolder(tab.id, entry.path, entry.name, e.ctrlKey || e.metaKey);
    });
    row.appendChild(enterBtn);
  }

  container.appendChild(row);

  if (isExpanded) {
    const rawChildren = state.expandedSubfolders.get(entry.path) ?? [];
    const orderedChildren = getOrderedEntries(state, entry.path, rawChildren);
    for (const child of orderedChildren) {
      appendEntryRow(container, child, depth + 1, cardPath, entry.path, tab, state, cb);
    }
  }
}
