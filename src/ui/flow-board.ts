import type { AppState, FlatCardRow } from "../state/store";
import {
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_FLOW_COLS,
  FLOW_SPLIT_MIN_COL_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  MIN_FLOW_COLS,
  ROW_HEIGHT_PX,
  cardWindowKey,
  flattenCardRows,
  getActiveTab,
  getCardOrderKey,
  getCardSizeConfig,
  getCardStateKey,
  getCardStyleKey,
  getOrderedCards,
  isItemPinned,
  resolveFolderSortMode,
  resolveFolderViewMode,
} from "../state/store";
import type {
  CardSizeConfig,
  CardSizePreset,
  ColumnLayoutItem,
  DetailSortKey,
  FolderCard,
  FsEntry,
  TabState,
} from "../types";
import { renderDetailPane } from "./detail-view";
import { formatCompactDate } from "./format";
import { createIcon } from "./icons";
import { createNativeEntryIcon } from "./native-icons";

const FLOW_COLUMN_GAP = 12;
const PANE_PADDING_LEFT = 14;
// [ID 4.1.2] Flow 열 가용 높이 및 카드 고정 외곽 치수 (상단·하단 분리 계산)
// -> .wfb-flow 높이를 1열 카드 정확 높이(64 + N×25)로 양자화해 이어지는 열 하단선과 마무리 카드 하단선을 일직선 정렬
const PANE_VERTICAL_OVERHEAD_PX = 32; // .wfb-pane 상하 패딩(12+8) + 하단 가로 스크롤바(12)
const CARD_TOP_CHROME_PX = 34; // border-top(1) + pad-top(4) + header(27) + body-margin-top(2)
const CARD_BOTTOM_CHROME_PX = 30; // footer-margin-top(2) + footer(21) + pad-bottom(4) + border-bottom(1) + DPI여유(2)
const CARD_TOTAL_CHROME_PX = CARD_TOP_CHROME_PX + CARD_BOTTOM_CHROME_PX; // 64px
const CARD_GAP_PX = 8; // .wfb-card margin-bottom
const MIN_CUSTOM_COL_RATIO = 0.15;
const MAX_CUSTOM_COL_RATIO = 8.0;
// [ID 4.1.3] 가상 윈도우 휠 누적 임계치(px) & 1회 이벤트 최대 이동 행 상한
const CARD_WHEEL_STEP_PX = 50;
const CARD_WHEEL_MAX_ROWS_PER_EVENT = 2;
const CARD_WHEEL_RESET_MS = 180;

const cardWheelAccum = new Map<string, number>();
const cardWheelTimers = new Map<string, number>();

// [ID 4.1.8] 페인별 초슬림 2.5px 미니 세로 스크롤바 상태 (원본 fb-flow-vscroll-indicator 계승)
interface PaneVScrollState {
  activeCardPath: string | null;
  lastColX: number | null;
  hoveredCardPath: string | null;
  fadeTimer: number | null;
}

const paneVScrollStates = new WeakMap<HTMLElement, PaneVScrollState>();

function getPaneVScrollState(pane: HTMLElement): PaneVScrollState {
  let st = paneVScrollStates.get(pane);
  if (!st) {
    st = { activeCardPath: null, lastColX: null, hoveredCardPath: null, fadeTimer: null };
    paneVScrollStates.set(pane, st);
  }
  return st;
}

function hideFlowVertIndicator(pane: HTMLElement): void {
  const st = getPaneVScrollState(pane);
  if (st.fadeTimer !== null) {
    window.clearTimeout(st.fadeTimer);
    st.fadeTimer = null;
  }
  st.activeCardPath = null;
  st.lastColX = null;
  const el = pane.querySelector<HTMLElement>(".wfb-vscroll-indicator");
  el?.classList.remove("is-visible", "is-active");
}

function showFlowVertIndicator(
  pane: HTMLElement,
  cardEl: HTMLElement,
  card: FolderCard,
  tab: TabState,
  paneHeight: number,
  state: AppState,
  isActiveScroll: boolean,
): void {
  const indicator = pane.querySelector<HTMLElement>(".wfb-vscroll-indicator");
  if (!indicator) return;

  const flatRows = flattenCardRows(state, card);
  const limit = computeCardRowLimit(getCardSizeConfig(state, card), paneHeight);
  if (!Number.isFinite(limit) || flatRows.length <= limit) {
    const st = getPaneVScrollState(pane);
    if (st.activeCardPath === card.path) hideFlowVertIndicator(pane);
    return;
  }

  const rows = Array.from(cardEl.querySelectorAll<HTMLElement>(".wfb-row"));
  if (rows.length === 0) return;

  const paneRect = pane.getBoundingClientRect();
  const scrollL = pane.scrollLeft;
  const scrollT = pane.scrollTop;

  // 다단(column-fill: auto)으로 갈라진 행들을 열 단위 세그먼트로 묶어 열을 넘나드는 트랙 계산
  const segments: Array<{ left: number; right: number; top: number; bottom: number; height: number }> = [];
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const prev = segments[segments.length - 1];
    if (prev && Math.abs(r.left - prev.left) <= 18) {
      prev.top = Math.min(prev.top, r.top);
      prev.bottom = Math.max(prev.bottom, r.bottom);
      prev.right = Math.max(prev.right, r.right);
      prev.height = prev.bottom - prev.top;
    } else {
      segments.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height });
    }
  }
  if (segments.length === 0) return;

  const totalTrackLen = segments.reduce((sum, s) => sum + s.height, 0);
  const winKey = cardWindowKey(tab.id, card.path);
  const maxOffset = Math.max(1, flatRows.length - limit);
  const offset = Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(winKey) ?? 0));
  const ratio = offset / maxOffset;

  const thumbH = Math.min(30, Math.max(18, Math.round(totalTrackLen * 0.16)));
  let remaining = ratio * totalTrackLen;
  let targetSeg = segments[segments.length - 1];
  for (const seg of segments) {
    if (remaining <= seg.height || seg === targetSeg) {
      targetSeg = seg;
      break;
    }
    remaining -= seg.height;
  }

  const localT = targetSeg.height > 0 ? Math.max(0, Math.min(1, remaining / targetSeg.height)) : 0;
  const clampedThumbH = Math.min(thumbH, Math.max(12, Math.round(targetSeg.height - 2)));
  const x = Math.round(targetSeg.right - paneRect.left + scrollL + 2);
  const y = Math.round(
    targetSeg.top - paneRect.top + scrollT + localT * Math.max(0, targetSeg.height - clampedThumbH),
  );

  const st = getPaneVScrollState(pane);
  const wasVisible = indicator.classList.contains("is-visible");
  const jumpedColumn =
    !wasVisible ||
    st.activeCardPath !== card.path ||
    st.lastColX === null ||
    Math.abs(x - st.lastColX) > 20;

  st.activeCardPath = card.path;
  st.lastColX = x;
  indicator.style.height = `${clampedThumbH}px`;

  if (jumpedColumn) {
    indicator.style.transition = "none";
    indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    void indicator.offsetHeight;
    indicator.style.transition = "";
  } else {
    indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }

  indicator.classList.add("is-visible");
  indicator.classList.toggle("is-active", isActiveScroll);

  if (st.fadeTimer !== null) {
    window.clearTimeout(st.fadeTimer);
    st.fadeTimer = null;
  }
  if (isActiveScroll) {
    st.fadeTimer = window.setTimeout(() => {
      st.fadeTimer = null;
      indicator.classList.remove("is-active");
      if (st.hoveredCardPath !== card.path) {
        hideFlowVertIndicator(pane);
      }
    }, 850);
  }
}

export interface ContextMenuTarget {
  kind: "row" | "card" | "card-empty" | "empty";
  tabId: string;
  cardPath: string;
  parentPath: string;
  entry?: FsEntry;
  card?: FolderCard;
}

// [ID 6.3 / 6.6] 행 내 파일명 텍스트 우측 빈 여백 판별 공용 헬퍼
// -> flow-board(좌클릭·더블클릭·우클릭)와 pointer-drag(러버밴드 다중 선택 시작)가 동일한 경계를 공유
export function isPointInRowEmptySpace(rowEl: HTMLElement, clientX: number): boolean {
  // [ID 4.10] 1열 자세히 보기 행은 전체 너비가 컬럼 셀이므로 빈 여백으로 오인하지 않음
  if (rowEl.classList.contains("wfb-detail-row")) return false;
  if (rowEl.querySelector(".wfb-inline-rename")) return false;
  const enterBtn = rowEl.querySelector<HTMLElement>(".wfb-row-enter");
  if (enterBtn) {
    const er = enterBtn.getBoundingClientRect();
    if (er.width > 0 && clientX >= er.left && clientX <= er.right) return false;
  }
  const nameText = rowEl.querySelector<HTMLElement>(".wfb-name-text");
  if (!nameText) return false;
  let contentRight = nameText.getBoundingClientRect().right + 12;
  const pinEl = rowEl.querySelector<HTMLElement>(".wfb-pin-icon");
  if (pinEl) {
    const pr = pinEl.getBoundingClientRect();
    if (pr.width > 0) contentRight = Math.max(contentRight, pr.right + 8);
  }
  return clientX > contentRight;
}

export interface FlowBoardCallbacks {
  onEnterFolder: (tabId: string, folderPath: string, folderName: string, forceNewTab: boolean) => void;
  onOpenFile: (entry: FsEntry) => void;
  onToggleCardCollapse: (cardPath: string) => void;
  onToggleSubfolder: (folderPath: string) => void;
  onInspectEntry: (entry: FsEntry | null) => void;
  onFocusCardItem: (tabId: string, cardPath: string, itemPath: string | null) => void;
  onSelectFolderCardClick: (
    tabId: string,
    card: FolderCard,
    modifiers: { ctrl: boolean; shift: boolean },
  ) => void;
  onSelectRowClick: (
    tabId: string,
    cardPath: string,
    entry: FsEntry,
    flatRows: FlatCardRow[],
    modifiers: { ctrl: boolean; shift: boolean },
  ) => void;
  onUpdateCardSize: (cardPath: string, config: CardSizeConfig) => void;
  onToggleCardSortMode: (cardPath: string, resetToDefault: boolean) => void;
  onColumnWidthChange: (width: number) => void;
  onFlowColsChange: (cols: number) => void;
  onTogglePinItem: (parentPath: string, itemPath: string) => void;
  onCommitInlineRename: (oldPath: string, newName: string) => void;
  onCancelInlineRename: () => void;
  onEmptyAreaClick: (tabId: string, cardPath: string | null) => void;
  onContextMenu: (e: MouseEvent, target: ContextMenuTarget) => void;
  onStartEditMemo: (tabId: string, card: FolderCard) => void;
  onMemoDraftChange: (tabId: string, card: FolderCard, value: string) => void;
  onCommitEditMemo: (tabId: string, card: FolderCard, value: string) => void;
  onChangeDetailSort: (key: DetailSortKey) => void;
  onUpdateDetailColumns: (columns: Array<ColumnLayoutItem<DetailSortKey>>) => void;
}

interface FlowColumnMetrics {
  flowH: number;
  fullColRows: number;
  firstColRows: number;
  midColRows: number;
  lastColRows: number;
}

// [ID 4.1.2] 컨테이너 높이 -> 1열 카드에 정확히 떨어지는 양자화 .wfb-flow 높이 및 열별 행 수용량 계산
function computeFlowColumnMetrics(containerHeight: number): FlowColumnMetrics {
  const availH = Math.max(200, containerHeight - PANE_VERTICAL_OVERHEAD_PX);
  const fullColRows = Math.max(6, Math.floor((availH - CARD_TOTAL_CHROME_PX) / ROW_HEIGHT_PX));
  const flowH = CARD_TOTAL_CHROME_PX + fullColRows * ROW_HEIGHT_PX;
  const firstColRows = Math.max(1, Math.floor((flowH - CARD_TOP_CHROME_PX) / ROW_HEIGHT_PX));
  const midColRows = Math.max(1, Math.floor(flowH / ROW_HEIGHT_PX));
  const lastColRows = Math.max(1, Math.floor((flowH - CARD_BOTTOM_CHROME_PX) / ROW_HEIGHT_PX));
  return { flowH, fullColRows, firstColRows, midColRows, lastColRows };
}

// [ID 4.1.2] 푸터만 단독으로 다음 열 상단에 삐져나가는 고아 푸터(orphan footer) 행 수 자동 회피
function avoidOrphanFooterRows(rows: number, metrics: FlowColumnMetrics, preferDown = false): number {
  const clamped = Math.max(2, Math.min(200, Math.round(rows)));
  if (clamped <= metrics.fullColRows) return clamped;

  // 1열에 행은 다 들어가지만 푸터(30px)만 2열로 밀리는 경계 회피
  if (clamped <= metrics.firstColRows) {
    return preferDown ? Math.min(200, metrics.firstColRows + 1) : metrics.fullColRows;
  }

  let rem = clamped - metrics.firstColRows;
  let fullExtra = 0;
  while (rem > metrics.midColRows) {
    rem -= metrics.midColRows;
    fullExtra += 1;
  }
  // 마지막 열에 행은 다 들어가지만 푸터 공간이 부족해 다음 열 꼭대기로 푸터만 단독 밀리는 구간 회피
  if (rem > metrics.lastColRows) {
    const fitInCurrentCol = metrics.firstColRows + fullExtra * metrics.midColRows + metrics.lastColRows;
    const startNextColWithRow = metrics.firstColRows + (fullExtra + 1) * metrics.midColRows + 1;
    return preferDown ? Math.min(200, startNextColWithRow) : fitInCurrentCol;
  }
  return clamped;
}

function colRatioToRows(colRatio: number, metrics: FlowColumnMetrics): number {
  const ratio = Math.max(MIN_CUSTOM_COL_RATIO, Math.min(MAX_CUSTOM_COL_RATIO, colRatio));
  if (ratio <= 1.0) {
    if (ratio >= 0.985) return metrics.fullColRows;
    const targetH = metrics.flowH * ratio;
    const rows = Math.round((targetH - CARD_TOTAL_CHROME_PX) / ROW_HEIGHT_PX);
    return Math.max(2, Math.min(metrics.fullColRows, rows));
  }

  const fullCols = Math.floor(ratio);
  const frac = ratio - fullCols;
  if (frac < 0.02) {
    const exactMulti =
      metrics.firstColRows + Math.max(0, fullCols - 2) * metrics.midColRows + metrics.lastColRows;
    return Math.max(2, Math.min(200, exactMulti));
  }

  const baseRows = metrics.firstColRows + Math.max(0, fullCols - 1) * metrics.midColRows;
  const partialH = metrics.flowH * frac;
  const partialRows = Math.max(
    1,
    Math.min(metrics.lastColRows, Math.round((partialH - CARD_BOTTOM_CHROME_PX) / ROW_HEIGHT_PX)),
  );
  return avoidOrphanFooterRows(baseRows + partialRows, metrics, false);
}

function rowsToColRatio(rows: number, metrics: FlowColumnMetrics): number {
  const safeRows = avoidOrphanFooterRows(rows, metrics, false);
  if (safeRows <= metrics.fullColRows) {
    if (safeRows === metrics.fullColRows) return 1.0;
    const raw = (safeRows * ROW_HEIGHT_PX + CARD_TOTAL_CHROME_PX) / metrics.flowH;
    return Math.max(MIN_CUSTOM_COL_RATIO, Math.min(0.98, Math.round(raw * 1000) / 1000));
  }

  let rem = safeRows - metrics.firstColRows;
  let colIdx = 1;
  while (rem > metrics.lastColRows) {
    rem -= metrics.midColRows;
    colIdx += 1;
  }

  if (rem >= metrics.lastColRows) {
    return Math.min(MAX_CUSTOM_COL_RATIO, colIdx + 1);
  }
  const frac = Math.max(
    0.05,
    Math.min(0.98, (rem * ROW_HEIGHT_PX + CARD_BOTTOM_CHROME_PX) / metrics.flowH),
  );
  return Math.min(MAX_CUSTOM_COL_RATIO, Math.round((colIdx + frac) * 1000) / 1000);
}

// [ID 4.1.2] 2열·3열 등 정수 다열 마감 카드의 마지막 열 남는 여백을 푸터 상단에 보정
// -> 이어지는 열 바닥선(flowH)과 마무리 열 하단 테두리가 시각적으로 일직선 정렬
function computeMultiColFooterPadPx(renderedRows: number, metrics: FlowColumnMetrics): number {
  if (!Number.isFinite(renderedRows) || renderedRows <= metrics.fullColRows) return 0;
  let rem = renderedRows - metrics.firstColRows;
  while (rem > metrics.lastColRows) {
    rem -= metrics.midColRows;
  }
  if (rem !== metrics.lastColRows) return 0;
  const actualColH = rem * ROW_HEIGHT_PX + 28; // 실제 하단 크롬: margin-top(2)+footer(21)+pad(4)+border(1)
  const targetColH = metrics.flowH - 2; // 1열 카드 실제 높이(62 + 25*N)와 동일
  return Math.max(0, targetColH - actualColH);
}

// [ID 4.1.2] Chromium 다단(column-fill: auto) 드래그 중 행 변경 시 뒤쪽 열 텍스트 겹침(fragment 캐시 버그) 방지
function forceCleanFlowReflow(cardEl: HTMLElement): void {
  const paneEl = cardEl.closest<HTMLElement>(".wfb-pane");
  const flowEl = cardEl.closest<HTMLElement>(".wfb-flow");
  if (!paneEl || !flowEl) return;
  const savedScrollLeft = paneEl.scrollLeft;
  flowEl.style.display = "none";
  void flowEl.offsetHeight;
  flowEl.style.display = "";
  void flowEl.offsetHeight;
  paneEl.scrollLeft = savedScrollLeft;
}

function formatColRatio(ratio: number): string {
  const rounded = Math.round(ratio * 10) / 10;
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)}열`;
}

// [ID 4.1.2] 창 높이 기준 상대 프리셋별 표시 행 한도 계산 (s=1/3열, m=1/2열, l=1열, custom=상대비율, inf=무제한)
// -> 양자화 열 높이 기준으로 계산해 1/3·1/2·1열·수동 다열 모두 푸터 삐져나감 0 및 하단선 정렬 유지
export function computeCardRowLimit(cfg: CardSizeConfig, containerHeight: number): number {
  const metrics = computeFlowColumnMetrics(containerHeight);
  switch (cfg.preset) {
    case "s": {
      const slotH = (metrics.flowH - CARD_GAP_PX * 2) / 3;
      return Math.max(2, Math.floor((slotH - CARD_TOTAL_CHROME_PX) / ROW_HEIGHT_PX));
    }
    case "m": {
      const slotH = (metrics.flowH - CARD_GAP_PX) / 2;
      return Math.max(3, Math.floor((slotH - CARD_TOTAL_CHROME_PX) / ROW_HEIGHT_PX));
    }
    case "l": {
      return metrics.fullColRows;
    }
    case "custom": {
      if (typeof cfg.colRatio === "number" && Number.isFinite(cfg.colRatio) && cfg.colRatio > 0) {
        return colRatioToRows(cfg.colRatio, metrics);
      }
      return avoidOrphanFooterRows(cfg.rows ?? 15, metrics, false);
    }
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

let paneResizeObserver: ResizeObserver | null = null;
const paneObservedWidths = new WeakMap<HTMLElement, number>();
let resizeBadgeEl: HTMLElement | null = null;

function showResizeBadge(text: string, clientX: number, clientY: number): void {
  if (!resizeBadgeEl) {
    resizeBadgeEl = document.createElement("div");
    resizeBadgeEl.className = "wfb-resize-badge";
    document.body.appendChild(resizeBadgeEl);
  }
  resizeBadgeEl.textContent = text;
  const x = Math.min(window.innerWidth - 84, Math.max(8, clientX + 14));
  const y = Math.min(window.innerHeight - 36, Math.max(8, clientY - 14));
  resizeBadgeEl.style.left = `${x}px`;
  resizeBadgeEl.style.top = `${y}px`;
}

function hideResizeBadge(): void {
  if (resizeBadgeEl) {
    resizeBadgeEl.remove();
    resizeBadgeEl = null;
  }
}

// [ID 4.1.7] Flow 열 N분할 스냅 계산 (원본 플러그인 [ID 6.5.108] 계승: Math.floor로 우측 끝 열 밀림 방지)
export function getPaneAvailWidth(pane: HTMLElement): number {
  return Math.max(FLOW_SPLIT_MIN_COL_WIDTH, pane.clientWidth - PANE_PADDING_LEFT * 2);
}

export function getFlowSplitMaxCols(availW: number): number {
  return Math.max(
    MIN_FLOW_COLS,
    Math.floor((availW + FLOW_COLUMN_GAP) / (FLOW_SPLIT_MIN_COL_WIDTH + FLOW_COLUMN_GAP)),
  );
}

export function getEffectiveFlowCols(state: AppState, availW: number): number {
  const pref = Math.max(MIN_FLOW_COLS, Math.round(state.flowCols || DEFAULT_FLOW_COLS));
  return Math.max(MIN_FLOW_COLS, Math.min(pref, getFlowSplitMaxCols(availW)));
}

export function getEffectiveFlowColWidth(state: AppState, pane: HTMLElement): number {
  if (!state.flowSplitMode) {
    return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(state.columnWidth)));
  }
  const availW = getPaneAvailWidth(pane);
  const cols = getEffectiveFlowCols(state, availW);
  return Math.max(
    FLOW_SPLIT_MIN_COL_WIDTH,
    Math.floor((availW - (cols - 1) * FLOW_COLUMN_GAP) / cols),
  );
}

function applyPaneColumnWidth(pane: HTMLElement, state: AppState): number {
  const colW = getEffectiveFlowColWidth(state, pane);
  pane.style.setProperty("--flow-col-width", `${colW}px`);
  return colW;
}

// [ID 4.1] Flow 단일 2D 보드 렌더러 (순수 좌우 가로 스크롤 + 다단 연속 이어짐 + 가상 윈도우 스크롤)
export function renderBoardPanes(container: HTMLElement, state: AppState, cb: FlowBoardCallbacks): void {
  const prevPaneState = new Map<string, { scrollLeft: number; scrollTop: number; rootPath: string }>();
  container.querySelectorAll<HTMLElement>(".wfb-pane[data-tab-id]").forEach((el) => {
    const id = el.dataset.tabId;
    if (id) {
      prevPaneState.set(id, {
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
        rootPath: el.dataset.rootPath ?? "",
      });
    }
  });

  if (paneResizeObserver) {
    paneResizeObserver.disconnect();
    paneResizeObserver = null;
  }

  const paneHeight = container.clientHeight || window.innerHeight - 100;

  container.textContent = "";
  container.style.setProperty("--flow-col-width", `${state.columnWidth}px`);

  const renderedPanes: HTMLElement[] = [];

  const primary = getActiveTab(state);
  if (primary) {
    // [ID 4.10] 실제 그려질 snapshot 경로 기준으로 뷰 모드 판정 -> 이동 중 이전 폴더와 새 모드가 섞이는 현상 이중 차단
    if (resolveFolderViewMode(state, primary.snapshot?.rootPath ?? primary.rootPath) === "detail") {
      const detailPane = renderDetailPane(primary, state, cb);
      container.appendChild(detailPane);
      const prev = prevPaneState.get(primary.id);
      if (prev && prev.rootPath === primary.rootPath) {
        detailPane.scrollTop = prev.scrollTop;
      }
      return;
    }

    const pane = renderSinglePane(primary, paneHeight, state, cb);
    container.appendChild(pane);
    applyPaneColumnWidth(pane, state);
    paneObservedWidths.set(pane, Math.round(pane.clientWidth));
    const prev = prevPaneState.get(primary.id);
    if (prev) {
      restoreScrollWithTrailingSlack(pane, prev.scrollLeft, prev.rootPath === primary.rootPath);
    }
    renderedPanes.push(pane);
    requestAnimationFrame(() => rebuildColumnResizers(pane, container, state, cb));
  }

  // [ID 4.1.7] 창 크기·사이드바 폭 변화 시 페인의 N분할 열 폭 및 리사이저 즉시 재동기화
  if (renderedPanes.length > 0 && typeof ResizeObserver !== "undefined") {
    paneResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const pane = entry.target as HTMLElement;
        const nextW = Math.round(pane.clientWidth);
        if (nextW <= 0 || paneObservedWidths.get(pane) === nextW) continue;
        paneObservedWidths.set(pane, nextW);
        applyPaneColumnWidth(pane, state);
        rebuildColumnResizers(pane, container, state, cb);
      }
    });
    for (const pane of renderedPanes) {
      paneResizeObserver.observe(pane);
    }
  }
}

function renderSinglePane(
  tab: TabState,
  paneHeight: number,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const pane = document.createElement("section");
  pane.className = "wfb-pane is-active-pane";
  pane.dataset.tabId = tab.id;
  pane.dataset.rootPath = tab.rootPath;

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

  // [ID 6.6] 보드 빈 캔버스 좌클릭 -> 다중 선택 해제
  pane.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest(".wfb-card, .wfb-col-resizer")) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    cb.onEmptyAreaClick(tab.id, null);
  });

  // [ID 4.1.3] Flow 휠 라우팅 -> 포커스된 스크롤 카드 위에서만 세로 스크롤, 그 외 보드 전체(비포커스 카드·빈 공간)는 가로 스크롤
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
      const hitCard = target?.closest<HTMLElement>(".wfb-card");

      // [ID 4.9] 포커스/편집 중인 폴더 메모 카드가 세로 스크롤 가능할 때만 내부 세로 휠 허용, 그 외엔 보드 가로 휠
      if (hitCard && hitCard.dataset.isMemo === "1" && e.deltaY !== 0) {
        const isFocusedMemo =
          hitCard.classList.contains("is-focused") ||
          tab.focusedCardPath === hitCard.dataset.cardPath ||
          Boolean(target?.closest(".wfb-memo-editor"));
        const scrollBox = hitCard.querySelector<HTMLElement>(".wfb-memo-editor, .wfb-memo-viewer");
        if (isFocusedMemo && scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 1) {
          return;
        }
      }

      const isFocusedWindowedCard = Boolean(
        hitCard &&
          hitCard.dataset.windowed === "true" &&
          (hitCard.classList.contains("is-focused") || tab.focusedCardPath === hitCard.dataset.cardPath),
      );

      if (isFocusedWindowedCard && hitCard && e.deltaY !== 0) {
        const cardPath = hitCard.dataset.cardPath;
        if (cardPath && tab.snapshot) {
          const card = tab.snapshot.cards.find((c) => c.path === cardPath);
          if (card) {
            e.preventDefault();
            const activeContainerHeight = pane.parentElement?.clientHeight || paneHeight;
            let normDelta = e.deltaY;
            if (e.deltaMode === 1) normDelta *= ROW_HEIGHT_PX;
            else if (e.deltaMode === 2) normDelta *= activeContainerHeight;

            const winKey = cardWindowKey(tab.id, card.path);
            const flatRows = flattenCardRows(state, card);
            const limit = computeCardRowLimit(getCardSizeConfig(state, card), activeContainerHeight);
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
            scrollCardWindowInPlace(hitCard, card, tab, activeContainerHeight, clampedSteps, state, cb);
            return;
          }
        }
      }

      // 포커스되지 않은 카드·스크롤 불필요 카드·빈 영역에서의 일반 휠 -> 한 손 보드 가로 스크롤
      if (e.deltaY !== 0) {
        let horizDelta = e.deltaY;
        if (e.deltaMode === 1) horizDelta *= ROW_HEIGHT_PX;
        else if (e.deltaMode === 2) horizDelta *= pane.clientWidth || 320;
        pane.scrollLeft += horizDelta;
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
  // [ID 4.1.2] 1열 카드 정확 높이로 .wfb-flow 양자화 -> 이어지는 열 바닥선과 마무리 1열 카드 바닥선 일직선 정렬
  const metrics = computeFlowColumnMetrics(paneHeight);
  flow.style.height = `${metrics.flowH}px`;

  const orderedCards = getOrderedCards(state, snapshot.rootPath, snapshot.cards);
  orderedCards.forEach((card, index) => {
    flow.appendChild(renderCard(card, index, paneHeight, tab, state, cb));
  });

  pane.appendChild(flow);

  const resizersOverlay = document.createElement("div");
  resizersOverlay.className = "wfb-col-resizers";
  pane.appendChild(resizersOverlay);

  const vscrollIndicator = document.createElement("div");
  vscrollIndicator.className = "wfb-vscroll-indicator";
  vscrollIndicator.setAttribute("aria-hidden", "true");
  pane.appendChild(vscrollIndicator);

  return pane;
}

// [ID 4.1.1 / 4.1.7] 열 경계선 투명 리사이즈 바 오버레이 (N분할 스냅 & 자유 너비 양방향 지원)
function rebuildColumnResizers(
  pane: HTMLElement,
  panesContainer: HTMLElement,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  const overlay = pane.querySelector<HTMLElement>(".wfb-col-resizers");
  if (!overlay) return;
  overlay.textContent = "";

  const colW = applyPaneColumnWidth(pane, state);
  const pitch = colW + FLOW_COLUMN_GAP;
  const totalWidth = measureActualCardsRightEdge(pane);
  const colCount = Math.max(1, Math.min(40, Math.ceil((totalWidth - PANE_PADDING_LEFT) / pitch)));

  const syncAllPanesWidth = () => {
    panesContainer.querySelectorAll<HTMLElement>(".wfb-pane").forEach((p) => {
      applyPaneColumnWidth(p, state);
    });
  };

  for (let col = 0; col < colCount; col++) {
    const bar = document.createElement("div");
    bar.className = "wfb-col-resizer";
    bar.style.left = `${Math.round(PANE_PADDING_LEFT + col * pitch + colW)}px`;
    bar.title = state.flowSplitMode
      ? "좌우 드래그로 열 분할 수 조절 (더블클릭 4분할 초기화)"
      : "좌우 드래그로 열 너비 조절 (더블클릭 260px 초기화)";

    bar.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (state.flowSplitMode) {
        state.flowCols = DEFAULT_FLOW_COLS;
        syncAllPanesWidth();
        cb.onFlowColsChange(DEFAULT_FLOW_COLS);
      } else {
        state.columnWidth = DEFAULT_COLUMN_WIDTH;
        panesContainer.style.setProperty("--flow-col-width", `${DEFAULT_COLUMN_WIDTH}px`);
        syncAllPanesWidth();
        cb.onColumnWidthChange(DEFAULT_COLUMN_WIDTH);
      }
      requestAnimationFrame(() => {
        panesContainer.querySelectorAll<HTMLElement>(".wfb-pane").forEach((p) => {
          rebuildColumnResizers(p, panesContainer, state, cb);
        });
      });
    });

    bar.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      document.body.classList.add("is-col-resizing");

      if (state.flowSplitMode) {
        // [ID 4.1.7] N분할 스냅 드래그 (원본 [ID 6.5.108] visualK 보정 + 플로팅 배지)
        const startAvailW = getPaneAvailWidth(pane);
        const maxCols = getFlowSplitMaxCols(startAvailW);
        const startCols = getEffectiveFlowCols(state, startAvailW);
        const startColW = getEffectiveFlowColWidth(state, pane);
        const handleLeft = PANE_PADDING_LEFT + (col + 1) * startColW + col * FLOW_COLUMN_GAP;
        const visualK = Math.max(
          1,
          Math.min(startCols, Math.round((handleLeft - pane.scrollLeft) / (startColW + FLOW_COLUMN_GAP))),
        );

        let latestCols = startCols;
        showResizeBadge(`${latestCols}분할`, e.clientX, e.clientY);

        const onMove = (moveEvent: MouseEvent) => {
          const dx = moveEvent.clientX - startX;
          const desiredW = Math.max(FLOW_SPLIT_MIN_COL_WIDTH, startColW + dx / visualK);
          const nextCols = Math.max(
            MIN_FLOW_COLS,
            Math.min(maxCols, Math.round((startAvailW + FLOW_COLUMN_GAP) / (desiredW + FLOW_COLUMN_GAP))),
          );
          if (nextCols !== latestCols) {
            latestCols = nextCols;
            state.flowCols = latestCols;
            syncAllPanesWidth();
            const nextColW = getEffectiveFlowColWidth(state, pane);
            overlay.querySelectorAll<HTMLElement>(".wfb-col-resizer").forEach((b, idx) => {
              b.style.left = `${Math.round(PANE_PADDING_LEFT + idx * (nextColW + FLOW_COLUMN_GAP) + nextColW)}px`;
            });
          }
          showResizeBadge(`${latestCols}분할`, moveEvent.clientX, moveEvent.clientY);
        };

        const onUp = () => {
          document.body.classList.remove("is-col-resizing");
          hideResizeBadge();
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          state.flowCols = latestCols;
          cb.onFlowColsChange(latestCols);
          requestAnimationFrame(() => {
            panesContainer.querySelectorAll<HTMLElement>(".wfb-pane").forEach((p) => {
              rebuildColumnResizers(p, panesContainer, state, cb);
            });
          });
        };

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return;
      }

      const startWidth = state.columnWidth;
      const divisor = Math.max(1, col + 1);
      showResizeBadge(`${startWidth}px`, e.clientX, e.clientY);

      const onMove = (moveEvent: MouseEvent) => {
        const deltaPerCol = (moveEvent.clientX - startX) / divisor;
        const next = Math.max(
          MIN_COLUMN_WIDTH,
          Math.min(MAX_COLUMN_WIDTH, Math.round(startWidth + deltaPerCol)),
        );
        state.columnWidth = next;
        panesContainer.style.setProperty("--flow-col-width", `${next}px`);
        syncAllPanesWidth();
        overlay.querySelectorAll<HTMLElement>(".wfb-col-resizer").forEach((b, idx) => {
          b.style.left = `${Math.round(PANE_PADDING_LEFT + idx * (next + FLOW_COLUMN_GAP) + next)}px`;
        });
        showResizeBadge(`${next}px`, moveEvent.clientX, moveEvent.clientY);
      };

      const onUp = () => {
        document.body.classList.remove("is-col-resizing");
        hideResizeBadge();
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        cb.onColumnWidthChange(state.columnWidth);
        requestAnimationFrame(() => {
          panesContainer.querySelectorAll<HTMLElement>(".wfb-pane").forEach((p) => {
            rebuildColumnResizers(p, panesContainer, state, cb);
          });
        });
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
  const sizeCfg = getCardSizeConfig(state, card);
  const limit = computeCardRowLimit(sizeCfg, paneHeight);
  if (flatRows.length <= limit || !Number.isFinite(limit)) return false;

  const key = cardWindowKey(tab.id, card.path);
  const maxOffset = Math.max(0, flatRows.length - limit);
  const curOffset = Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(key) ?? 0));
  const nextOffset = Math.max(0, Math.min(maxOffset, curOffset + deltaRows));
  if (nextOffset === curOffset) return false;

  state.cardWindowOffsets.set(key, nextOffset);
  cardEl.dataset.hasMore = nextOffset + limit < flatRows.length ? "true" : "false";
  const bodyEl = cardEl.querySelector<HTMLElement>(".wfb-card-body");
  if (bodyEl) {
    populateCardBody(bodyEl, flatRows, nextOffset, limit, sizeCfg, card.path, tab, state, cb);
  }
  const pane = cardEl.closest<HTMLElement>(".wfb-pane");
  if (pane) {
    showFlowVertIndicator(pane, cardEl, card, tab, paneHeight, state, true);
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
  // [ID 6.1.1 / 4.9] 직속 파일·폴더 메모 카드는 전용 상태 키 사용 + 0번 위치 직속 카드(헤더 없음)는 절대 접힘 불가
  const cardStateKey = getCardStateKey(card);
  const cardStyleKey = getCardStyleKey(card);
  const isRootMoved = card.isRootFiles && cardIndex > 0;
  const isCollapsed = card.isRootFiles && !isRootMoved ? false : state.collapsedCards.has(cardStateKey);
  const sizeCfg = getCardSizeConfig(state, cardStateKey);
  const cardHl = state.highlights.get(cardStyleKey);
  const cardBold = state.boldItems.has(cardStyleKey);
  const orderKey = getCardOrderKey(card);
  const isMemoEditing = Boolean(
    card.isMemo &&
      state.memoEditor &&
      state.memoEditor.tabId === tab.id &&
      state.memoEditor.filePath === card.path,
  );
  const isCarryTarget = Boolean(
    !card.isMemo &&
      state.carry &&
      state.carry.targetCardPath === card.path &&
      state.carry.targetFolderPath === card.path,
  );

  const flatRows = isCollapsed || card.isMemo ? [] : flattenCardRows(state, card);
  const limit = computeCardRowLimit(sizeCfg, paneHeight);
  const isWindowed = !isCollapsed && !card.isMemo && Number.isFinite(limit) && flatRows.length > limit;
  const winKey = cardWindowKey(tab.id, card.path);
  const maxOffset = isWindowed ? Math.max(0, flatRows.length - limit) : 0;
  const offset = isWindowed ? Math.max(0, Math.min(maxOffset, state.cardWindowOffsets.get(winKey) ?? 0)) : 0;
  if (isWindowed) {
    state.cardWindowOffsets.set(winKey, offset);
  }

  const hasMoreBelow = isWindowed && offset + limit < flatRows.length;

  const isRealFolder = !card.isRootFiles && !card.isMemo;
  const isCardSelected = isRealFolder && state.selectedPaths.has(card.path);
  const isCardCut =
    isRealFolder && state.clipboard?.mode === "cut" && state.clipboard.paths.includes(card.path);

  const section = document.createElement("article");
  section.className =
    `wfb-card${isFocused ? " is-focused" : ""}${isCardSelected ? " is-selected" : ""}${isCardCut ? " is-cut" : ""}` +
    `${card.isRootFiles ? " is-root-card" : ""}` +
    `${card.isMemo ? " is-memo-card" : ""}${isMemoEditing ? " is-memo-editing" : ""}` +
    `${isRootMoved ? " is-root-moved" : ""}${isCollapsed ? " is-collapsed" : ""}` +
    `${sizeCfg.locked ? " is-height-locked" : ""}${isCarryTarget ? " is-carry-target" : ""}`;
  section.dataset.cardPath = card.path;
  section.dataset.orderKey = orderKey;
  section.dataset.cardName = card.name;
  section.dataset.cardIndex = String(cardIndex);
  section.dataset.isRootFiles = card.isRootFiles ? "1" : "0";
  section.dataset.isMemo = card.isMemo ? "1" : "0";
  section.dataset.windowed = isWindowed ? "true" : "false";
  section.dataset.hasMore = hasMoreBelow ? "true" : "false";

  // [ID 4.1.8] 가상 윈도우 카드 호버 시 초슬림 2.5px 미니 세로 스크롤바 표시
  if (isWindowed) {
    section.addEventListener("mouseenter", () => {
      const pane = section.closest<HTMLElement>(".wfb-pane");
      if (!pane) return;
      getPaneVScrollState(pane).hoveredCardPath = card.path;
      showFlowVertIndicator(
        pane,
        section,
        card,
        tab,
        pane.parentElement?.clientHeight || paneHeight,
        state,
        false,
      );
    });
    section.addEventListener("mouseleave", () => {
      const pane = section.closest<HTMLElement>(".wfb-pane");
      if (!pane) return;
      const st = getPaneVScrollState(pane);
      if (st.hoveredCardPath === card.path) st.hoveredCardPath = null;
      if (st.activeCardPath === card.path && st.fadeTimer === null) {
        hideFlowVertIndicator(pane);
      }
    });
  }

  // [ID 6.3] 카드 헤더 vs 카드 내부 빈 영역(스페이서·여백·비어 있음) 우클릭 구분
  section.addEventListener("contextmenu", (e) => {
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest(".wfb-row")) return;
    e.preventDefault();
    e.stopPropagation();
    const onHeader = Boolean(targetEl?.closest(".wfb-card-header"));
    // [ID 6.6] 이미 다중 선택된 폴더 카드 헤더를 우클릭할 때는 다중 선택을 유지해 일괄 복사·삭제·이동 허용
    if (!(onHeader && state.selectedPaths.has(card.path))) {
      cb.onFocusCardItem(tab.id, card.path, null);
    }
    cb.onContextMenu(e, {
      kind: onHeader ? "card" : "card-empty",
      tabId: tab.id,
      cardPath: card.path,
      parentPath: card.path,
      card,
    });
  });

  // [ID 6.6] 카드 빈 공간(스페이서·여백·비어 있음) 좌클릭 -> 다중 선택 해제
  section.addEventListener("click", (e) => {
    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl?.closest(
        ".wfb-row, .wfb-card-header, button, input, textarea, .wfb-root-hover-zone, .wfb-memo-body-wrap",
      )
    ) {
      return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    cb.onEmptyAreaClick(tab.id, card.path);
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
    header.addEventListener("click", (e) => {
      // [ID 4.1] 좌측 화살표 클릭은 항상 1클릭 토글, 헤더 영역은 1클릭 선택 -> 이미 선택된 상태에서 2클릭 토글
      const clickedChevron = Boolean((e.target as HTMLElement | null)?.closest(".wfb-chevron"));
      const wasHeaderFocused =
        tab.focusedCardPath === card.path &&
        tab.focusedItemPath === null &&
        state.selectedPaths.size === 0;
      cb.onFocusCardItem(tab.id, card.path, null);
      if (clickedChevron || wasHeaderFocused) {
        cb.onToggleCardCollapse(cardStateKey);
      }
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

    const count = document.createElement("span");
    count.className = "wfb-card-count";
    count.textContent = String(card.totalCount);
    if (isWindowed) count.title = "포커스 후 휠로 카드 내부 스크롤 (기본 휠: 보드 가로 스크롤)";
    header.appendChild(count);

    section.appendChild(header);
  } else if (card.isMemo) {
    // [ID 4.9] 폴더 메모 전용 헤더 -> 형광펜·굵게·접기·잠금 배지 지원, 폴더 진입 버튼 생략
    const header = document.createElement("div");
    header.className = `wfb-card-header is-memo-header${isHeaderFocused ? " is-focused" : ""}`;
    header.dataset.cardPath = card.path;
    header.addEventListener("click", (e) => {
      const clickedChevron = Boolean((e.target as HTMLElement | null)?.closest(".wfb-chevron"));
      const wasHeaderFocused =
        tab.focusedCardPath === card.path &&
        tab.focusedItemPath === null &&
        state.selectedPaths.size === 0;
      cb.onFocusCardItem(tab.id, card.path, null);
      if (clickedChevron || wasHeaderFocused) {
        cb.onToggleCardCollapse(cardStateKey);
      }
    });

    header.appendChild(createIcon(isCollapsed ? "chevron-right" : "chevron-down", 13, "wfb-chevron"));
    header.appendChild(createIcon("file-text", 14, "wfb-card-memo-icon"));

    const titleWrap = document.createElement("span");
    titleWrap.className = "wfb-card-title is-memo-title";
    titleWrap.title = `${card.path}\n(클릭: 접기/펼치기 · 본문 클릭 또는 Enter: 편집)`;

    const titleText = document.createElement("span");
    titleText.className = `wfb-name-text${cardHl ? ` hl-${cardHl}` : ""}${cardBold ? " is-bold" : ""}`;
    titleText.textContent = card.name;
    titleWrap.appendChild(titleText);
    header.appendChild(titleWrap);

    if (sizeCfg.locked) {
      const lockBadge = createIcon("lock", 11, "wfb-card-lock-badge");
      lockBadge.title = "높이 강제 고정 활성 (L 키로 토글)";
      header.appendChild(lockBadge);
    }

    const statusBadge = document.createElement("span");
    statusBadge.className = `wfb-card-count wfb-memo-status${isMemoEditing ? " is-editing" : ""}`;
    if (isMemoEditing && state.memoEditor) {
      const statusMap: Record<typeof state.memoEditor.status, string> = {
        editing: "편집 중",
        saving: "저장 중",
        saved: "저장됨",
        error: "저장 실패",
      };
      statusBadge.textContent = statusMap[state.memoEditor.status];
    } else if (card.memoReadOnlyReason === "cloud-placeholder") {
      statusBadge.textContent = "클라우드";
    } else if (card.memoReadOnlyReason === "too-large") {
      statusBadge.textContent = "대용량";
    } else {
      statusBadge.textContent = card.totalCount > 0 ? `${card.totalCount}줄` : "비어 있음";
    }
    header.appendChild(statusBadge);

    section.appendChild(header);
  } else {
    const header = document.createElement("div");
    header.className = `wfb-card-header${isHeaderFocused ? " is-focused" : ""}${isCardSelected ? " is-selected" : ""}`;
    header.dataset.cardPath = card.path;
    header.dataset.cardName = card.name;
    header.dataset.isRealFolder = "1";
    const isRenamingCard = state.renamingPath === card.path;
    header.addEventListener("click", (e) => {
      if (isRenamingCard) return;
      // [ID 6.6] 실제 폴더 카드 헤더 Ctrl/Shift+클릭 -> 폴더 다중 선택 (접기/펼치기 방지)
      const ctrl = e.ctrlKey || e.metaKey;
      const shift = e.shiftKey;
      if (ctrl || shift) {
        e.preventDefault();
        cb.onSelectFolderCardClick(tab.id, card, { ctrl, shift });
        return;
      }
      // [ID 4.1] 좌측 화살표 클릭은 항상 1클릭 토글, 헤더 제목/바 영역은 1클릭 선택 · 2클릭 접기/펼치기
      const clickedChevron = Boolean((e.target as HTMLElement | null)?.closest(".wfb-chevron"));
      const wasHeaderFocused =
        tab.focusedCardPath === card.path &&
        tab.focusedItemPath === null &&
        state.selectedPaths.size === 0;
      cb.onFocusCardItem(tab.id, card.path, null);
      if (clickedChevron || wasHeaderFocused) {
        cb.onToggleCardCollapse(cardStateKey);
      }
    });

    header.appendChild(createIcon(isCollapsed ? "chevron-right" : "chevron-down", 13, "wfb-chevron"));
    header.appendChild(
      createNativeEntryIcon({
        path: card.path,
        isDir: true,
        extension: null,
        size: 15,
        className: "wfb-card-folder-icon",
      }),
    );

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

    const count = document.createElement("span");
    count.className = "wfb-card-count";
    count.textContent = String(card.totalCount);
    if (isWindowed) count.title = "포커스 후 휠로 카드 내부 스크롤 (기본 휠: 보드 가로 스크롤)";
    header.appendChild(count);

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
    body.className = card.isMemo ? "wfb-card-body wfb-memo-body-wrap" : "wfb-card-body";
    if (card.isMemo) {
      populateMemoBody(body, section, card, limit, paneHeight, sizeCfg, tab, state, cb);
    } else {
      populateCardBody(body, flatRows, offset, limit, sizeCfg, card.path, tab, state, cb);
    }

    section.appendChild(body);
    section.appendChild(
      renderCardFooter(card, flatRows, offset, limit, paneHeight, sizeCfg, body, section, tab, state, cb),
    );
  }

  return section;
}

// [ID 4.9] 폴더 메모 카드 본문 렌더러 (보기 모드 <-> 제자리 textarea 편집 모드 + 프리셋/고정 높이 매핑)
function populateMemoBody(
  bodyEl: HTMLElement,
  cardEl: HTMLElement,
  card: FolderCard,
  limit: number,
  paneHeight: number,
  sizeCfg: CardSizeConfig,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): void {
  bodyEl.textContent = "";
  cardEl.dataset.hasMore = "false";

  if (card.memoReadOnlyReason) {
    const notice = document.createElement("div");
    notice.className = "wfb-memo-readonly";
    const msg = document.createElement("div");
    msg.className = "wfb-memo-readonly-msg";
    msg.textContent =
      card.memoReadOnlyReason === "cloud-placeholder"
        ? "클라우드 온라인 전용 파일이라 자동 읽기를 건너뛰었습니다."
        : "256KB를 초과하는 대용량 메모는 기본 앱에서 열어 주세요.";
    notice.appendChild(msg);

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "wfb-memo-open-btn";
    openBtn.textContent = "메모장으로 열기";
    openBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onOpenFile({
        name: "folder_memo.txt",
        path: card.path,
        isDir: false,
        extension: "txt",
        size: 0,
        modifiedMs: 0,
        createdMs: 0,
        isCloudPlaceholder: card.memoReadOnlyReason === "cloud-placeholder",
      });
    });
    notice.appendChild(openBtn);
    bodyEl.appendChild(notice);
    return;
  }

  const isEditing = Boolean(
    state.memoEditor &&
      state.memoEditor.tabId === tab.id &&
      state.memoEditor.filePath === card.path,
  );
  const text = isEditing ? state.memoEditor!.draft : (card.memoContent ?? "");
  const metrics = computeFlowColumnMetrics(paneHeight);
  const maxSingleColH = metrics.fullColRows * ROW_HEIGHT_PX;
  const targetHeightPx = Number.isFinite(limit) ? limit * ROW_HEIGHT_PX : null;

  if (isEditing) {
    const textarea = document.createElement("textarea");
    textarea.className = "wfb-memo-editor";
    textarea.spellcheck = false;
    textarea.placeholder = "이 폴더에 남겨둘 메모를 입력하세요... (Esc 또는 밖 클릭 시 저장)";
    textarea.value = text;

    // [ID 4.9] textarea는 브라우저 구조상 다단 분할 불가 -> 편집 중 높이를 최대 1열 높이로 캡핑해 레이아웃 깨짐 차단
    const computeEditorHeight = (val: string): number => {
      if (targetHeightPx !== null) {
        return Math.min(maxSingleColH, Math.max(ROW_HEIGHT_PX * 2, targetHeightPx));
      }
      const lineCnt = Math.max(4, val.split("\n").length + 1);
      return Math.min(maxSingleColH, Math.max(ROW_HEIGHT_PX * 4, lineCnt * 20 + 14));
    };
    textarea.style.height = `${computeEditorHeight(text)}px`;

    let settled = false;
    const finishEdit = () => {
      if (settled) return;
      settled = true;
      cb.onCommitEditMemo(tab.id, card, textarea.value);
    };

    textarea.addEventListener("input", () => {
      cb.onMemoDraftChange(tab.id, card, textarea.value);
      if (targetHeightPx === null) {
        textarea.style.height = `${computeEditorHeight(textarea.value)}px`;
      }
    });

    textarea.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        finishEdit();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        finishEdit();
        return;
      }
      if (e.code === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText("  ", start, end, "end");
        cb.onMemoDraftChange(tab.id, card, textarea.value);
      }
    });

    textarea.addEventListener("blur", finishEdit);
    textarea.addEventListener("click", (e) => e.stopPropagation());
    textarea.addEventListener("mousedown", (e) => e.stopPropagation());
    textarea.addEventListener("pointerdown", (e) => e.stopPropagation());

    bodyEl.appendChild(textarea);

    requestAnimationFrame(() => {
      if (document.activeElement !== textarea) {
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      }
    });
    return;
  }

  // 보기 모드: ∞ 프리셋은 줄 단위 블록으로 렌더해 CSS multi-column 다단 이어짐(break-inside: auto) 지원
  const handleEnterEditClick = (e: MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    const selText = window.getSelection()?.toString() ?? "";
    if (selText.length > 0) return;
    e.stopPropagation();
    cb.onFocusCardItem(tab.id, card.path, null);
    cb.onStartEditMemo(tab.id, card);
  };

  if (targetHeightPx === null) {
    const flowText = document.createElement("div");
    flowText.className = "wfb-memo-flow-lines";
    flowText.addEventListener("click", handleEnterEditClick);

    if (!text) {
      const ph = document.createElement("div");
      ph.className = "wfb-memo-placeholder";
      ph.textContent = "클릭하여 폴더 메모 작성...";
      flowText.appendChild(ph);
    } else {
      for (const line of text.split("\n")) {
        const lineEl = document.createElement("div");
        lineEl.className = "wfb-memo-line";
        lineEl.textContent = line.length > 0 ? line : "\u00A0";
        flowText.appendChild(lineEl);
      }
    }
    bodyEl.appendChild(flowText);
    return;
  }

  // 고정/상한 프리셋(1/3 · 1/2 · 1열 · 수동 비율): 높이 정렬 + 넘칠 때 내부 스크롤 & 푸터 ··· 인디케이터
  const viewer = document.createElement("div");
  viewer.className = "wfb-memo-viewer";
  const clampedH = Math.min(maxSingleColH, Math.max(ROW_HEIGHT_PX * 2, targetHeightPx));
  if (sizeCfg.locked) {
    viewer.style.height = `${clampedH}px`;
  } else {
    viewer.style.maxHeight = `${clampedH}px`;
  }
  viewer.addEventListener("click", handleEnterEditClick);

  if (!text) {
    const ph = document.createElement("div");
    ph.className = "wfb-memo-placeholder";
    ph.textContent = "클릭하여 폴더 메모 작성...";
    viewer.appendChild(ph);
  } else {
    viewer.textContent = text;
  }

  bodyEl.appendChild(viewer);

  requestAnimationFrame(() => {
    if (viewer.isConnected) {
      cardEl.dataset.hasMore = viewer.scrollHeight > viewer.clientHeight + 2 ? "true" : "false";
    }
  });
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
  const focusedParentPath =
    tab.focusedCardPath === cardPath && tab.focusedItemPath !== null
      ? (flatRows.find((r) => r.entry.path === tab.focusedItemPath)?.parentPath ?? null)
      : null;

  if (visibleRows.length === 0) {
    const emptyRow = document.createElement("div");
    emptyRow.className = "wfb-card-empty";
    emptyRow.textContent = "비어 있음";
    bodyEl.appendChild(emptyRow);
  } else {
    let parentRowEl: HTMLElement | null = null;
    const scopeRowEls: HTMLElement[] = [];
    const hasSubfolderParentScope = Boolean(focusedParentPath && focusedParentPath !== cardPath);
    for (const item of visibleRows) {
      const rowEl = createEntryRow(item, flatRows, cardPath, focusedParentPath, tab, state, cb);
      bodyEl.appendChild(rowEl);
      if (hasSubfolderParentScope && focusedParentPath) {
        if (item.entry.path === focusedParentPath) {
          parentRowEl = rowEl;
        } else if (
          item.entry.path.startsWith(`${focusedParentPath}/`) ||
          item.entry.path.startsWith(`${focusedParentPath}\\`)
        ) {
          scopeRowEls.push(rowEl);
        }
      }
    }
    // [ID 4.1] 직속 부모 제목 줄과 소속 자식 행을 왼쪽 끝선이 일치하는 하나의 둥근 직사각형 덩어리로 마킹
    if (scopeRowEls.length > 0) {
      const parentDepth = Number(parentRowEl?.dataset.depth ?? "0");
      const parentMargin = parentRowEl && parentDepth > 0 ? parentDepth * 14 + 2 : 0;
      if (parentRowEl) {
        parentRowEl.classList.add("is-parent-scope-start");
      }
      for (let i = 0; i < scopeRowEls.length; i++) {
        const r = scopeRowEls[i];
        const rowDepth = Number(r.dataset.depth ?? "0");
        const rowMargin = rowDepth > 0 ? rowDepth * 14 + 2 : 0;
        r.style.setProperty("--parent-scope-inset", `${Math.max(0, rowMargin - parentMargin)}px`);
        r.classList.add("is-parent-scope");
        if (i === scopeRowEls.length - 1) {
          r.classList.add("is-parent-scope-end");
        }
      }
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
  paneHeight: number,
  sizeCfg: CardSizeConfig,
  bodyEl: HTMLElement,
  cardEl: HTMLElement,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const footer = document.createElement("div");
  footer.className = "wfb-card-footer";

  const footerMetrics = computeFlowColumnMetrics(paneHeight);
  const renderedRowsForPad =
    sizeCfg.locked && Number.isFinite(currentLimit)
      ? currentLimit
      : Math.max(1, Math.min(flatRows.length, currentLimit));
  const initialFooterPad = computeMultiColFooterPadPx(renderedRowsForPad, footerMetrics);
  if (initialFooterPad > 0) {
    footer.style.marginTop = `${2 + initialFooterPad}px`;
  }

  // [ID 4.1.8] 아래에 스크롤할 항목이 남아 있을 때만 평소 표시되는 무간섭 가로 점 3개(···)
  const moreDots = document.createElement("span");
  moreDots.className = "wfb-more-dots";
  moreDots.setAttribute("aria-hidden", "true");
  moreDots.appendChild(document.createElement("span"));
  moreDots.appendChild(document.createElement("span"));
  moreDots.appendChild(document.createElement("span"));
  footer.appendChild(moreDots);

  // [ID 4.1.2] 창 높이 연동 상대 비율 프리셋 (1/3열 · 1/2열 · 1열 · ∞)
  const presets: Array<{ id: CardSizePreset; label: string; title: string }> = [
    { id: "s", label: "1/3", title: "1/3열 (1열에 카드 3개 맞춤)" },
    { id: "m", label: "1/2", title: "1/2열 (기본 · 1열에 카드 2개 맞춤)" },
    { id: "l", label: "1열", title: "1열 꽉참 (창 높이에 자동 맞춤)" },
    { id: "inf", label: "∞", title: "전체 자동 확장" },
  ];

  const group = document.createElement("div");
  group.className = "wfb-preset-group";

  const cardStateKey = getCardStateKey(card);
  for (const preset of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wfb-preset-btn${sizeCfg.preset === preset.id ? " is-active" : ""}`;
    btn.textContent = preset.label;
    btn.title = preset.title;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const locked = preset.id === "inf" ? false : Boolean(sizeCfg.locked);
      cb.onUpdateCardSize(cardStateKey, { preset: preset.id, locked });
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
    cb.onUpdateCardSize(cardStateKey, {
      preset: nextPreset,
      colRatio: sizeCfg.colRatio,
      rows: sizeCfg.rows,
      locked: nextLocked,
    });
  });
  group.appendChild(lockBtn);

  footer.appendChild(group);

  // [ID 6.1] 우측 푸터 그룹: 폴더별 개별 정렬 아이콘(최신순↔이름순) + 높이 ↕ 드래그 핸들
  const rightGroup = document.createElement("div");
  rightGroup.className = "wfb-footer-right";

  if (!card.isMemo) {
    const hasSortOverride = state.folderSortModes.has(card.path);
    const effectiveSort = resolveFolderSortMode(state, card.path);
    const sortLabel = effectiveSort === "modified" ? "최근 수정순" : "이름순";

    const sortBtn = document.createElement("button");
    sortBtn.type = "button";
    sortBtn.className = `wfb-preset-btn wfb-card-sort-btn${hasSortOverride ? " is-active" : ""}`;
    sortBtn.appendChild(createIcon(effectiveSort === "modified" ? "clock" : "arrow-down-az", 12));
    sortBtn.title = hasSortOverride
      ? `이 폴더 개별 정렬: ${sortLabel} (클릭 전환 · 우클릭/Shift+클릭 기본값 복귀)`
      : `정렬: ${sortLabel} (전역 기본값 · 클릭해 이 폴더만 개별 지정)`;
    sortBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onToggleCardSortMode(card.path, e.shiftKey);
    });
    sortBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      cb.onToggleCardSortMode(card.path, true);
    });
    rightGroup.appendChild(sortBtn);
  }

  const dragHandle = document.createElement("button");
  dragHandle.type = "button";
  dragHandle.className = "wfb-height-drag";
  const renderDragLabel = (labelText?: string) => {
    dragHandle.textContent = "";
    dragHandle.appendChild(createIcon("chevrons-up-down", 11));
    if (labelText) {
      const s = document.createElement("span");
      s.textContent = labelText;
      dragHandle.appendChild(s);
    }
  };
  if (sizeCfg.preset === "custom") {
    if (typeof sizeCfg.colRatio === "number" && Number.isFinite(sizeCfg.colRatio)) {
      renderDragLabel(formatColRatio(sizeCfg.colRatio));
      dragHandle.title = `수동 상대 높이: ${formatColRatio(sizeCfg.colRatio)} (현재 ${currentLimit}줄) · 상하 드래그로 조절`;
    } else {
      const fallbackRows = sizeCfg.rows ?? 15;
      renderDragLabel(`${fallbackRows}줄`);
      dragHandle.title = `수동 높이: ${fallbackRows}줄 · 상하 드래그로 상대 비율 조절`;
    }
  } else {
    renderDragLabel(undefined);
    dragHandle.title = "상하 드래그로 카드 상대 높이(열 비율) 조절";
  }

  dragHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    // [ID 4.1.2] 렌더러와 완전히 동일한 컨테이너 높이 기준 사용 -> 드래그 종료 시 줄 수 늘어남(불일치) 원천 제거
    const liveContainerHeight =
      cardEl.closest<HTMLElement>(".wfb-pane")?.parentElement?.clientHeight || paneHeight;
    const metrics = computeFlowColumnMetrics(liveContainerHeight);
    const initialRows = avoidOrphanFooterRows(
      Number.isFinite(currentLimit) ? currentLimit : Math.max(4, Math.min(40, flatRows.length)),
      metrics,
      false,
    );
    let currentRows = initialRows;
    let currentRatio = rowsToColRatio(currentRows, metrics);
    cardEl.classList.add("is-height-dragging");
    document.body.classList.add("is-row-resizing");

    const onMove = (moveEvent: MouseEvent) => {
      const deltaRows = Math.round((moveEvent.clientY - startY) / ROW_HEIGHT_PX);
      const rawNext = Math.max(2, Math.min(200, initialRows + deltaRows));
      // 고아 푸터 경계(예: 2열 끝자락 푸터만 3열로 밀리는 1줄)를 드래그 방향에 맞춰 매끄럽게 건너뜀
      const nextRows = avoidOrphanFooterRows(rawNext, metrics, rawNext > currentRows);
      if (nextRows === currentRows) return;
      currentRows = nextRows;
      currentRatio = rowsToColRatio(currentRows, metrics);
      const liveCfg: CardSizeConfig = {
        preset: "custom",
        colRatio: currentRatio,
        rows: currentRows,
        locked: true,
      };
      if (card.isMemo) {
        populateMemoBody(bodyEl, cardEl, card, currentRows, liveContainerHeight, liveCfg, tab, state, cb);
      } else {
        populateCardBody(bodyEl, flatRows, offset, currentRows, liveCfg, card.path, tab, state, cb);
      }
      const livePad = computeMultiColFooterPadPx(currentRows, metrics);
      footer.style.marginTop = livePad > 0 ? `${2 + livePad}px` : "";
      renderDragLabel(`${formatColRatio(currentRatio)}(${currentRows})`);
      forceCleanFlowReflow(cardEl);
    };

    const onUp = () => {
      cardEl.classList.remove("is-height-dragging");
      document.body.classList.remove("is-row-resizing");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cb.onUpdateCardSize(cardStateKey, {
        preset: "custom",
        colRatio: currentRatio,
        rows: currentRows,
        locked: true,
      });
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
  rightGroup.appendChild(dragHandle);
  footer.appendChild(rightGroup);

  return footer;
}

function createEntryRow(
  flatRow: FlatCardRow,
  allCardRows: FlatCardRow[],
  cardPath: string,
  focusedParentPath: string | null,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const { entry, depth, parentPath } = flatRow;
  const row = document.createElement("div");
  const isItemFocused = tab.focusedCardPath === cardPath && tab.focusedItemPath === entry.path;
  const isParentFocused = Boolean(focusedParentPath && entry.isDir && entry.path === focusedParentPath);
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
    `${isParentFocused ? " is-parent-focused" : ""}` +
    `${isSelected ? " is-selected" : ""}${isCut ? " is-cut" : ""}` +
    `${pinned ? " is-pinned" : ""}${depth > 0 ? " has-tree-guides" : ""}` +
    `${isCarryRow ? " is-carry-target" : ""}`;
  row.dataset.cardPath = cardPath;
  row.dataset.parentPath = parentPath;
  row.dataset.itemPath = entry.path;
  row.dataset.itemName = entry.name;
  row.dataset.isDir = entry.isDir ? "1" : "0";
  row.dataset.depth = String(depth);
  // [ID 4.1.4] 하위 폴더 내부 항목은 세로 계층선 오른쪽(marginLeft)부터 행 박스를 시작해 선택 테두리·음영이 계층선을 가리지 않게 정렬
  if (depth > 0) {
    const rowMarginLeft = depth * 14 + 2;
    row.style.marginLeft = `${rowMarginLeft}px`;
    row.style.paddingLeft = "6px";
  } else {
    row.style.paddingLeft = "8px";
  }
  row.title = entry.name;

  // [ID 4.1.4] 2단계 이상 하위 폴더 세로 계층선 -> 개별 border-left 1px 선으로 Windows 비정수 DPI 유령선·두께 편차 차단
  if (depth > 0) {
    const rowMarginLeft = depth * 14 + 2;
    const guides = document.createElement("span");
    guides.className = "wfb-row-guides";
    guides.style.left = `${13 - rowMarginLeft}px`;
    guides.setAttribute("aria-hidden", "true");
    for (let i = 0; i < depth; i++) {
      const line = document.createElement("span");
      line.className = "wfb-row-guide-line";
      line.style.left = `${i * 14}px`;
      guides.appendChild(line);
    }
    row.appendChild(guides);
  }

  // [ID 6.3] 개별 항목 우클릭 vs 파일명 우측 빈 여백 우클릭 구분
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (isPointInRowEmptySpace(row, e.clientX)) {
      const cardObj = tab.snapshot?.cards.find((c) => c.path === cardPath);
      cb.onContextMenu(e, {
        kind: "card-empty",
        tabId: tab.id,
        cardPath,
        parentPath,
        card: cardObj,
      });
      return;
    }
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
    if (isPointInRowEmptySpace(row, e.clientX)) {
      if (!ctrl && !shift) {
        cb.onEmptyAreaClick(tab.id, cardPath);
      }
      return;
    }
    if (ctrl || shift) {
      e.preventDefault();
      cb.onSelectRowClick(tab.id, cardPath, entry, allCardRows, { ctrl, shift });
      return;
    }
    // [ID 4.1] 하위 폴더 행: 좌측 화살표 클릭은 1클릭 즉시 토글, 행 본문은 1클릭 선택 -> 이미 선택된 상태에서 2클릭 펼침/접기
    const clickedChevron = Boolean((e.target as HTMLElement | null)?.closest(".wfb-row-chevron"));
    const wasRowFocused =
      tab.focusedCardPath === cardPath &&
      tab.focusedItemPath === entry.path &&
      state.selectedPaths.size === 0;
    cb.onSelectRowClick(tab.id, cardPath, entry, allCardRows, { ctrl: false, shift: false });
    if (entry.isDir && (clickedChevron || wasRowFocused)) {
      cb.onToggleSubfolder(entry.path);
    }
  });

  row.addEventListener("dblclick", (e) => {
    if (isPointInRowEmptySpace(row, e.clientX)) return;
    if (!isRenaming && !entry.isDir) {
      cb.onOpenFile(entry);
    }
  });

  if (entry.isDir) {
    row.appendChild(createIcon(isExpanded ? "chevron-down" : "chevron-right", 12, "wfb-row-chevron"));
  }

  row.appendChild(
    createNativeEntryIcon({
      path: entry.path,
      isDir: entry.isDir,
      extension: entry.extension,
      isCloudPlaceholder: entry.isCloudPlaceholder,
      size: 15,
      className: "wfb-row-icon",
    }),
  );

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
