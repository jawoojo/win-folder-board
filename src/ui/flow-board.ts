import type { AppState } from "../state/store";
import { getActiveTab, getSecondaryTab } from "../state/store";
import type { FolderCard, FsEntry, TabState } from "../types";
import { formatCompactDate, getFallbackIcon } from "./format";

export interface FlowBoardCallbacks {
  onFocusPane: (tabId: string) => void;
  onEnterFolder: (tabId: string, folderPath: string, folderName: string, forceNewTab: boolean) => void;
  onOpenFile: (entry: FsEntry) => void;
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onInspectEntry: (entry: FsEntry | null) => void;
  onFocusCardItem: (tabId: string, cardPath: string, itemPath: string | null) => void;
}

// [ID 4.1] Flow 단일 2D 보드 렌더러 (단일 뷰 및 2분할 동시 지원)
export function renderBoardPanes(container: HTMLElement, state: AppState, cb: FlowBoardCallbacks): void {
  container.textContent = "";
  container.classList.toggle("is-split", state.splitEnabled);

  const primary = getActiveTab(state);
  if (primary) {
    container.appendChild(renderSinglePane(primary, true, state, cb));
  }

  const secondary = getSecondaryTab(state);
  if (state.splitEnabled && secondary) {
    container.appendChild(renderSinglePane(secondary, false, state, cb));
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
  pane.addEventListener("mousedown", () => {
    if (!isPrimary) cb.onFocusPane(tab.id);
  });

  if (tab.loading) {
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

  for (const card of snapshot.cards) {
    flow.appendChild(renderCard(card, tab, state, cb));
  }

  pane.appendChild(flow);
  return pane;
}

function renderCard(
  card: FolderCard,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const isFocused = tab.focusedCardPath === card.path;
  const isCollapsed = state.collapsedCards.has(card.path);

  const section = document.createElement("article");
  section.className = `wfb-card${isFocused ? " is-focused" : ""}${card.isRootFiles ? " is-root-card" : ""}${isCollapsed ? " is-collapsed" : ""}`;
  section.dataset.cardPath = card.path;

  if (!card.isRootFiles) {
    const header = document.createElement("div");
    header.className = "wfb-card-header";
    header.addEventListener("click", () => {
      cb.onFocusCardItem(tab.id, card.path, null);
      cb.onToggleCardCollapse(card.path);
    });

    const chevron = document.createElement("span");
    chevron.className = "wfb-chevron";
    // [ID 4.1] OS 표준 꺽쇠 통일: 접힘 '>' · 펼침 'v'
    chevron.textContent = isCollapsed ? "▸" : "▾";
    header.appendChild(chevron);

    const title = document.createElement("span");
    title.className = "wfb-card-title";
    title.textContent = card.name;
    title.title = card.path;
    header.appendChild(title);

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

    if (card.items.length === 0) {
      const emptyRow = document.createElement("div");
      emptyRow.className = "wfb-card-empty";
      emptyRow.textContent = "비어 있음";
      body.appendChild(emptyRow);
    } else {
      for (const item of card.items) {
        appendEntryRow(body, item, 0, card.path, tab, state, cb);
      }
    }

    section.appendChild(body);
  }

  return section;
}

function appendEntryRow(
  container: HTMLElement,
  entry: FsEntry,
  depth: number,
  cardPath: string,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  const row = document.createElement("div");
  const isItemFocused = tab.focusedItemPath === entry.path;
  const isExpanded = entry.isDir && state.expandedSubfolders.has(entry.path);
  row.className = `wfb-row${entry.isDir ? " is-dir" : ""}${isItemFocused ? " is-focused" : ""}`;
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.title = entry.name;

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

  const name = document.createElement("span");
  name.className = "wfb-row-name";
  name.textContent = entry.name;
  row.appendChild(name);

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
    const children = state.expandedSubfolders.get(entry.path) ?? [];
    for (const child of children) {
      appendEntryRow(container, child, depth + 1, cardPath, tab, state, cb);
    }
  }
}
