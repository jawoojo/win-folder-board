import type { AppState } from "../state/store";
import { isPointInRowEmptySpace } from "./flow-board";
import type { IconName } from "./icons";
import { createIcon } from "./icons";

const DRAG_THRESHOLD_PX = 5;
const SPRING_EXPAND_DELAY_MS = 580;
const EDGE_AUTOSCROLL_DELAY_MS = 150;

const DROP_SUB_CLASSES = [
  "is-drop-sub-single",
  "is-drop-sub-start",
  "is-drop-sub-mid",
  "is-drop-sub-end",
];

export interface PointerDragActions {
  boardPanesEl: HTMLElement;
  sidebarEl?: HTMLElement;
  onReorderFolderCard: (
    rootPath: string,
    fromOrderKey: string,
    toOrderKey: string,
    position: "before" | "after",
  ) => void;
  onReorderPinnedItem: (parentPath: string, fromItemPath: string, toItemPath: string) => void;
  onMoveItemsToFolder: (paths: string[], destDir: string) => void;
  onExpandSubfolder: (folderPath: string) => void;
  onScrollWindowedCard: (tabId: string, cardPath: string, deltaRows: number) => void;
  // [ID 6.6] 빈 공간 사각형 드래그 다중 선택(마퀴) 완료/갱신 알림
  onMarqueeSelectionUpdate?: (
    tabId: string,
    lastCardPath: string | null,
    lastItemPath: string | null,
  ) => void;
  // [ID 2.3] Windows 전용: 커서가 앱 창 경계를 벗어날 때 OLE DoDragDrop으로 즉시 핸드오프
  onStartExternalDrag?: (paths: string[]) => Promise<void> | void;
  // [ID 4.2] 폴더 카드·하위폴더·파일 -> 좌측 사이드바 즐겨찾기 영역 드래그로 지정 위치 즉시 끼워 넣기
  onAddFavoriteFolders?: (
    items: Array<{ path: string; label: string; isFile?: boolean }>,
    insertIndex: number,
  ) => void;
  // [ID 4.2] 즐겨찾기 목록 내부 드래그 순서 변경 -> 1~9 단축키 번호 자동 재정렬
  onReorderFavorite?: (fromIndex: number, insertIndex: number) => void;
}

type DragSource =
  | {
      kind: "card";
      rootPath: string;
      orderKey: string;
      cardPath: string;
      isRealFolder: boolean;
      label: string;
      sourceEl: HTMLElement;
    }
  | {
      kind: "file";
      paths: string[];
      favoriteItems: Array<{ path: string; label: string; isFile: boolean }>;
      singlePinnedParent: string | null;
      singlePinnedPath: string | null;
      label: string;
      isDir: boolean;
      sourceEl: HTMLElement;
    }
  | {
      kind: "favorite";
      fromIndex: number;
      path: string;
      label: string;
      sourceEl: HTMLElement;
    }
  | {
      kind: "marquee";
      paneEl: HTMLElement;
      tabId: string;
      additive: boolean;
      initialSelection: Set<string>;
      lastCardPath: string | null;
      lastItemPath: string | null;
    };

type PendingDrop =
  | {
      kind: "card";
      rootPath: string;
      fromOrderKey: string;
      toOrderKey: string;
      position: "before" | "after";
    }
  | {
      kind: "pin-reorder";
      parentPath: string;
      fromPath: string;
      toPath: string;
    }
  | {
      kind: "move";
      paths: string[];
      destDir: string;
    }
  | {
      kind: "favorite-add";
      folders: Array<{ path: string; label: string; isFile?: boolean }>;
      insertIndex: number;
    }
  | {
      kind: "favorite-reorder";
      fromIndex: number;
      insertIndex: number;
    };

function getParentDirOfPath(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : "";
}

function isValidFileDropDest(paths: string[], destDir: string): boolean {
  if (!destDir || paths.length === 0) return false;
  let anyMovable = false;
  for (const src of paths) {
    if (destDir === src || destDir.startsWith(`${src}/`) || destDir.startsWith(`${src}\\`)) {
      return false;
    }
    if (getParentDirOfPath(src) !== destDir) {
      anyMovable = true;
    }
  }
  return anyMovable;
}

function clearSubfolderDropHighlight(root: ParentNode = document): void {
  root
    .querySelectorAll<HTMLElement>(
      ".is-drop-sub-single, .is-drop-sub-start, .is-drop-sub-mid, .is-drop-sub-end",
    )
    .forEach((el) => el.classList.remove(...DROP_SUB_CLASSES));
}

function clearAllDropHighlights(root: ParentNode = document): void {
  root
    .querySelectorAll<HTMLElement>(
      ".is-drag-over, .is-reorder-before, .is-reorder-after, .is-drag-over-row, " +
        ".is-fav-drop-target, .is-fav-insert-before, .is-fav-insert-after",
    )
    .forEach((el) => {
      el.classList.remove(
        "is-drag-over",
        "is-reorder-before",
        "is-reorder-after",
        "is-drag-over-row",
        "is-fav-drop-target",
        "is-fav-insert-before",
        "is-fav-insert-after",
      );
    });
  clearSubfolderDropHighlight(root);
}

function normalizePathCompare(p: string): string {
  return p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
}

// [ID 6.7] 펼쳐진 하위 폴더(제목 + 자식 전체) 통합 둥근 블록 테두리 강조
function highlightSubfolderBlock(cardEl: HTMLElement, folderPath: string): void {
  const matched = Array.from(cardEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]")).filter(
    (row) => {
      const p = row.dataset.itemPath ?? "";
      return p === folderPath || p.startsWith(`${folderPath}/`) || p.startsWith(`${folderPath}\\`);
    },
  );
  if (matched.length === 0) return;
  if (matched.length === 1) {
    matched[0].classList.add("is-drop-sub-single");
    return;
  }
  matched[0].classList.add("is-drop-sub-start");
  for (let i = 1; i < matched.length - 1; i++) {
    matched[i].classList.add("is-drop-sub-mid");
  }
  matched[matched.length - 1].classList.add("is-drop-sub-end");
}

// [ID 6.7] Pointer Events 기반 커스텀 내부 드래그 엔진
// -> HTML5 draggable="true"를 제거해 macOS WKWebView 초록 '+' 복사 커서·드롭 유실을 100% 영구 해결하고,
// -> 추후 Windows PC에서 창 경계 이탈 시 OLE DoDragDrop(CF_HDROP)으로 매끄럽게 전환할 수 있는 구조 확보
export function bindPointerDrag(state: AppState, actions: PointerDragActions): { isDragging: () => boolean } {
  let source: DragSource | null = null;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let ghostEl: HTMLElement | null = null;
  let lastGhostKey = "";
  let marqueeEl: HTMLElement | null = null;
  let pendingDrop: PendingDrop | null = null;
  let suppressClickUntil = 0;
  let activePointerId: number | null = null;
  let captureEl: HTMLElement | null = null;
  let externalHandoffActive = false;

  let springTimer: number | null = null;
  let springTargetPath: string | null = null;

  let edgeTimer: number | null = null;
  let edgeInterval: number | null = null;
  let edgeMode: string | null = null;

  const clearSpring = () => {
    if (springTimer !== null) {
      window.clearTimeout(springTimer);
      springTimer = null;
    }
    springTargetPath = null;
  };

  const stopEdgeScroll = () => {
    if (edgeTimer !== null) {
      window.clearTimeout(edgeTimer);
      edgeTimer = null;
    }
    if (edgeInterval !== null) {
      window.clearInterval(edgeInterval);
      edgeInterval = null;
    }
    edgeMode = null;
  };

  const cleanup = () => {
    clearSpring();
    stopEdgeScroll();
    clearAllDropHighlights();
    if (activePointerId !== null && captureEl) {
      try {
        captureEl.releasePointerCapture(activePointerId);
      } catch {
        // 이미 해제된 포인터는 무시
      }
      activePointerId = null;
      captureEl = null;
    }
    if (ghostEl) {
      ghostEl.remove();
      ghostEl = null;
    }
    lastGhostKey = "";
    if (marqueeEl) {
      marqueeEl.remove();
      marqueeEl = null;
    }
    if (source) {
      if (source.kind !== "marquee") {
        source.sourceEl.classList.remove("is-dragging");
      }
      source = null;
    }
    dragging = false;
    pendingDrop = null;
    document.body.classList.remove("is-pointer-dragging", "is-marquee-selecting");
  };

  // [ID 2.3] 내부 포인터 캡처 해제 후 Windows OLE DoDragDrop으로 매끄럽게 제어권 이양
  const triggerExternalHandoff = (paths: string[]) => {
    if (externalHandoffActive || !actions.onStartExternalDrag || paths.length === 0) return;
    externalHandoffActive = true;
    suppressClickUntil = Date.now() + 180;
    const copiedPaths = [...paths];
    cleanup();
    void Promise.resolve(actions.onStartExternalDrag(copiedPaths)).finally(() => {
      externalHandoffActive = false;
    });
  };

  // 드래그 종료 직후 발생하는 후속 click 이벤트 차단 (폴더 헤더 접기/행 토글 오동작 방지)
  window.addEventListener(
    "click",
    (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );

  // [ID 6.7 / 4.9] 입력창·폴더 메모 본문 외 영역에서 Shift+클릭·드래그 시 네이티브 텍스트 선택 이중 차단
  window.addEventListener("selectstart", (e) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.closest(".wfb-memo-body-wrap"))) return;
    e.preventDefault();
  });

  // 드래그 중 Esc 누르면 즉시 취소 (마퀴 선택 중이면 드래그 전 선택 상태 복원)
  window.addEventListener(
    "keydown",
    (e) => {
      if (dragging && e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (source?.kind === "marquee") {
          const prevSel = source.initialSelection;
          const paneEl = source.paneEl;
          const tabId = source.tabId;
          state.selectedPaths.clear();
          prevSel.forEach((p) => state.selectedPaths.add(p));
          paneEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]").forEach((row) => {
            const p = row.dataset.itemPath ?? "";
            row.classList.toggle("is-selected", state.selectedPaths.has(p));
          });
          paneEl.querySelectorAll<HTMLElement>('.wfb-card-header[data-is-real-folder="1"]').forEach((hdr) => {
            const p = hdr.dataset.cardPath ?? "";
            const sel = state.selectedPaths.has(p);
            hdr.classList.toggle("is-selected", sel);
            hdr.closest<HTMLElement>(".wfb-card")?.classList.toggle("is-selected", sel);
          });
          cleanup();
          actions.onMarqueeSelectionUpdate?.(tabId, null, null);
          return;
        }
        cleanup();
      }
    },
    true,
  );

  window.addEventListener("blur", () => {
    if (source || dragging) cleanup();
  });

  // [ID 2.3] 포인터 캡처 미지원·급속 이탈 시 이중 안전망: 좌클릭 유지 채 창 이탈하면 즉시 OLE 핸드오프
  document.addEventListener("pointerleave", (e) => {
    if (dragging && source?.kind === "file" && (e.buttons & 1) !== 0 && actions.onStartExternalDrag) {
      triggerExternalHandoff(source.paths);
    }
  });

  const createGhost = (
    src: Exclude<DragSource, { kind: "marquee" }>,
    x: number,
    y: number,
  ): HTMLElement => {
    const el = document.createElement("div");
    el.className = "wfb-drag-ghost";
    const iconName: IconName =
      src.kind === "favorite" ? "star" : src.kind === "card" ? "folder" : src.isDir ? "folder" : "file-text";
    el.appendChild(createIcon(iconName, 13));
    const text = document.createElement("span");
    text.textContent = src.label;
    el.appendChild(text);
    el.style.transform = `translate3d(${Math.round(x + 12)}px, ${Math.round(y + 12)}px, 0)`;
    document.body.appendChild(el);
    lastGhostKey = `default|${iconName}|${src.label}`;
    return el;
  };

  // [ID 6.7 / 4.2] 드래그 의도(순서 변경 vs 실제 폴더 이동 vs 즐겨찾기 추가)를 고스트 배지에 실시간 표시 -> 오조작 방지
  const updateGhostAppearance = (
    mode: "default" | "reorder" | "move" | "favorite",
    iconName: IconName,
    label: string,
  ) => {
    if (!ghostEl) return;
    const key = `${mode}|${iconName}|${label}`;
    if (key === lastGhostKey) return;
    lastGhostKey = key;
    ghostEl.classList.toggle("is-mode-move", mode === "move");
    ghostEl.classList.toggle("is-mode-favorite", mode === "favorite");
    ghostEl.textContent = "";
    ghostEl.appendChild(createIcon(iconName, 13));
    const span = document.createElement("span");
    span.textContent = label;
    ghostEl.appendChild(span);
  };

  const resetGhostToSource = (src: Exclude<DragSource, { kind: "marquee" }>) => {
    const iconName: IconName =
      src.kind === "favorite" ? "star" : src.kind === "card" ? "folder" : src.isDir ? "folder" : "file-text";
    updateGhostAppearance("default", iconName, src.label);
  };

  const updateEdgeAutoScroll = (clientX: number, clientY: number, hit: Element | null) => {
    const pane = hit?.closest<HTMLElement>(".wfb-pane");
    if (!pane) {
      stopEdgeScroll();
      return;
    }

    const rect = pane.getBoundingClientRect();
    const edgeMargin = 46;
    let nextMode: string | null = null;
    let stepAction: (() => void) | null = null;

    if (clientX < rect.left + edgeMargin) {
      nextMode = "pane-left";
      stepAction = () => {
        pane.scrollLeft -= 18;
      };
    } else if (clientX > rect.right - edgeMargin) {
      nextMode = "pane-right";
      stepAction = () => {
        pane.scrollLeft += 18;
      };
    } else if (source?.kind === "file") {
      const winCard = hit?.closest<HTMLElement>('.wfb-card[data-windowed="true"]');
      const tabId = pane.dataset.tabId ?? "";
      if (winCard && tabId) {
        const cardPath = winCard.dataset.cardPath ?? "";
        const cardRect = winCard.getBoundingClientRect();
        if (clientY < cardRect.top + 38) {
          nextMode = `card-up:${cardPath}`;
          stepAction = () => actions.onScrollWindowedCard(tabId, cardPath, -1);
        } else if (clientY > cardRect.bottom - 30) {
          nextMode = `card-down:${cardPath}`;
          stepAction = () => actions.onScrollWindowedCard(tabId, cardPath, 1);
        }
      }
    }

    if (!nextMode || !stepAction) {
      stopEdgeScroll();
      return;
    }
    if (edgeMode === nextMode) return;
    stopEdgeScroll();
    edgeMode = nextMode;
    const action = stepAction;
    edgeTimer = window.setTimeout(() => {
      edgeTimer = null;
      const intervalMs = nextMode!.startsWith("pane-") ? 16 : 110;
      edgeInterval = window.setInterval(action, intervalMs);
    }, EDGE_AUTOSCROLL_DELAY_MS);
  };

  const updateHoverTarget = (clientX: number, clientY: number) => {
    if (!source || source.kind === "marquee") return;
    const activeSource = source;
    pendingDrop = null;
    clearAllDropHighlights();

    const hit = document.elementFromPoint(clientX, clientY);
    updateEdgeAutoScroll(clientX, clientY, hit);
    if (!hit) {
      clearSpring();
      resetGhostToSource(source);
      return;
    }

    // [ID 4.2] 즐겨찾기 항목 내부 드래그 순서 변경 -> 삽입선 + 목표 단축키 번호(1~9) 실시간 미리보기
    if (source.kind === "favorite") {
      clearSpring();
      const favZone = hit.closest<HTMLElement>('[data-drop-zone="favorites"]');
      if (!favZone || !actions.onReorderFavorite) {
        resetGhostToSource(source);
        return;
      }

      favZone.classList.add("is-fav-drop-target");
      const favRows = Array.from(favZone.querySelectorAll<HTMLElement>(".wfb-sidebar-item[data-fav-index]"));
      const favRow = hit.closest<HTMLElement>(".wfb-sidebar-item[data-fav-index]");
      let insertIndex = state.favorites.length;
      let markerRow: HTMLElement | null = null;
      let markerClass: "is-fav-insert-before" | "is-fav-insert-after" = "is-fav-insert-after";

      if (favRow) {
        const idx = Number(favRow.dataset.favIndex ?? "0");
        const rect = favRow.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          insertIndex = idx;
          markerRow = favRow;
          markerClass = "is-fav-insert-before";
        } else {
          insertIndex = idx + 1;
          markerRow = favRow;
          markerClass = "is-fav-insert-after";
        }
      } else if (hit.closest(".wfb-sidebar-heading-row")) {
        insertIndex = 0;
        markerRow = favRows[0] ?? null;
        markerClass = "is-fav-insert-before";
      } else {
        insertIndex = state.favorites.length;
        markerRow = favRows[favRows.length - 1] ?? null;
        markerClass = "is-fav-insert-after";
      }

      // 제자리(fromIndex 또는 fromIndex + 1)는 무변화이므로 삽입선 생략
      if (insertIndex === source.fromIndex || insertIndex === source.fromIndex + 1) {
        resetGhostToSource(source);
        return;
      }

      if (markerRow) markerRow.classList.add(markerClass);
      const destPos = insertIndex > source.fromIndex ? insertIndex - 1 : insertIndex;
      const hint = destPos < 9 ? `${source.label} (${destPos + 1}번으로 이동)` : `${source.label} (순서 변경)`;
      updateGhostAppearance("favorite", "star", hint);
      pendingDrop = {
        kind: "favorite-reorder",
        fromIndex: source.fromIndex,
        insertIndex,
      };
      return;
    }

    // [ID 4.2] 좌측 사이드바 즐겨찾기 드롭 존 -> 폴더 카드·하위폴더·파일을 원하는 위치에 바로 끼워 넣기
    const favZone = hit.closest<HTMLElement>('[data-drop-zone="favorites"]');
    if (favZone && actions.onAddFavoriteFolders) {
      const candidateItems: Array<{ path: string; label: string; isFile?: boolean }> =
        source.kind === "card"
          ? source.isRealFolder
            ? [{ path: source.cardPath, label: source.label, isFile: false }]
            : []
          : source.favoriteItems;

      clearSpring();
      if (candidateItems.length > 0) {
        favZone.classList.add("is-fav-drop-target");
        const favRows = Array.from(favZone.querySelectorAll<HTMLElement>(".wfb-sidebar-item[data-fav-index]"));
        const favRow = hit.closest<HTMLElement>(".wfb-sidebar-item[data-fav-index]");
        let insertIndex = state.favorites.length;

        if (favRow) {
          const idx = Number(favRow.dataset.favIndex ?? "0");
          const rect = favRow.getBoundingClientRect();
          if (clientY < rect.top + rect.height / 2) {
            favRow.classList.add("is-fav-insert-before");
            insertIndex = idx;
          } else {
            favRow.classList.add("is-fav-insert-after");
            insertIndex = idx + 1;
          }
        } else if (hit.closest(".wfb-sidebar-heading-row")) {
          insertIndex = 0;
          if (favRows[0]) favRows[0].classList.add("is-fav-insert-before");
        } else {
          insertIndex = state.favorites.length;
          const lastRow = favRows[favRows.length - 1];
          if (lastRow) lastRow.classList.add("is-fav-insert-after");
        }

        const existingSet = new Set(state.favorites.map((f) => normalizePathCompare(f.path)));
        const newCount = candidateItems.filter((f) => !existingSet.has(normalizePathCompare(f.path))).length;
        if (newCount === 0) {
          updateGhostAppearance("favorite", "star", "이미 즐겨찾기에 있음");
        } else {
          const ghostText =
            candidateItems.length === 1
              ? `즐겨찾기 추가: ${candidateItems[0].label}`
              : `즐겨찾기 ${newCount}개 추가`;
          updateGhostAppearance("favorite", "star", ghostText);
        }
        pendingDrop = {
          kind: "favorite-add",
          folders: candidateItems,
          insertIndex,
        };
      } else {
        resetGhostToSource(source);
      }
      return;
    }

    // [ID 6.7] 하위 폴더 블록 드롭 + Spring-loaded 0.58초 자동 펼침 공용 헬퍼 (파일·폴더 카드 드래그 공용)
    const tryMoveIntoCardOrSubfolder = (
      movePaths: string[],
      sourceLabel: string,
      cardEl: HTMLElement,
      rowEl: HTMLElement | null,
    ) => {
      const targetCardPath = cardEl.dataset.cardPath ?? "";
      const targetCardName = cardEl.dataset.cardName ?? "폴더";

      if (rowEl) {
        const rowPath = rowEl.dataset.itemPath ?? "";
        const rowName = rowEl.dataset.itemName ?? "폴더";
        const rowParent = rowEl.dataset.parentPath ?? targetCardPath;
        const rowIsDir = rowEl.dataset.isDir === "1";
        const rowDepth = Number(rowEl.dataset.depth ?? "0");

        const isDetailMode = cardEl.dataset.isDetail === "1";
        const isExpanded = rowIsDir && state.expandedSubfolders.has(rowPath);
        if (!isDetailMode && rowIsDir && !isExpanded && isValidFileDropDest(movePaths, rowPath)) {
          if (springTargetPath !== rowPath) {
            clearSpring();
            springTargetPath = rowPath;
            springTimer = window.setTimeout(() => {
              springTimer = null;
              springTargetPath = null;
              actions.onExpandSubfolder(rowPath);
            }, SPRING_EXPAND_DELAY_MS);
          }
        } else if (springTargetPath !== rowPath) {
          clearSpring();
        }

        const subDest = rowIsDir ? rowPath : rowDepth > 0 ? rowParent : null;
        if (subDest && subDest !== targetCardPath) {
          if (isValidFileDropDest(movePaths, subDest)) {
            highlightSubfolderBlock(cardEl, subDest);
            const subLabel =
              rowIsDir
                ? rowName
                : (cardEl.querySelector<HTMLElement>(
                    `.wfb-row[data-item-path="${CSS.escape(subDest)}"]`,
                  )?.dataset.itemName ?? targetCardName);
            updateGhostAppearance("move", "arrow-right", `${sourceLabel} → ${subLabel} 안으로 이동`);
            pendingDrop = { kind: "move", paths: movePaths, destDir: subDest };
          } else {
            resetGhostToSource(activeSource);
          }
          return;
        }
      } else {
        clearSpring();
      }

      if (isValidFileDropDest(movePaths, targetCardPath)) {
        cardEl.classList.add("is-drag-over");
        updateGhostAppearance("move", "arrow-right", `${sourceLabel} → ${targetCardName} 안으로 이동`);
        pendingDrop = { kind: "move", paths: movePaths, destDir: targetCardPath };
      } else {
        resetGhostToSource(activeSource);
      }
    };

    if (source.kind === "card") {
      const cardEl = hit.closest<HTMLElement>(".wfb-card");
      const paneEl = cardEl?.closest<HTMLElement>(".wfb-pane");
      if (!cardEl || !paneEl || paneEl.dataset.rootPath !== source.rootPath || !cardEl.dataset.orderKey) {
        clearSpring();
        resetGhostToSource(source);
        return;
      }
      if (cardEl.dataset.orderKey === source.orderKey) {
        clearSpring();
        resetGhostToSource(source);
        return;
      }

      const targetIsRealFolder = cardEl.dataset.isRootFiles !== "1" && cardEl.dataset.isMemo !== "1";
      const onHeader = hit.closest<HTMLElement>(".wfb-card-header");
      const onFooter = hit.closest<HTMLElement>(".wfb-card-footer");
      const isCollapsedTarget = cardEl.classList.contains("is-collapsed");

      // [ID 6.7] 실제 폴더 카드 드래그 -> DOM 영역 기반 구분 (헤더/푸터=순서 변경, 본문/하위폴더/접힌 중앙=실제 폴더 이동)
      if (source.isRealFolder && targetIsRealFolder) {
        if (isCollapsedTarget) {
          const headerRect = (onHeader ?? cardEl).getBoundingClientRect();
          const relY = (clientY - headerRect.top) / Math.max(1, headerRect.height);
          if (relY <= 0.28 || relY >= 0.72) {
            clearSpring();
            const position: "before" | "after" = relY <= 0.28 ? "before" : "after";
            cardEl.classList.add(position === "before" ? "is-reorder-before" : "is-reorder-after");
            updateGhostAppearance("reorder", "folder", `${source.label} (순서 변경)`);
            pendingDrop = {
              kind: "card",
              rootPath: source.rootPath,
              fromOrderKey: source.orderKey,
              toOrderKey: cardEl.dataset.orderKey,
              position,
            };
            return;
          }
          tryMoveIntoCardOrSubfolder([source.cardPath], source.label, cardEl, null);
          return;
        }

        if (onHeader) {
          clearSpring();
          cardEl.classList.add("is-reorder-before");
          updateGhostAppearance("reorder", "folder", `${source.label} (순서 변경)`);
          pendingDrop = {
            kind: "card",
            rootPath: source.rootPath,
            fromOrderKey: source.orderKey,
            toOrderKey: cardEl.dataset.orderKey,
            position: "before",
          };
          return;
        }

        if (onFooter) {
          clearSpring();
          cardEl.classList.add("is-reorder-after");
          updateGhostAppearance("reorder", "folder", `${source.label} (순서 변경)`);
          pendingDrop = {
            kind: "card",
            rootPath: source.rootPath,
            fromOrderKey: source.orderKey,
            toOrderKey: cardEl.dataset.orderKey,
            position: "after",
          };
          return;
        }

        const rowEl = hit.closest<HTMLElement>(".wfb-row[data-item-path]");
        tryMoveIntoCardOrSubfolder([source.cardPath], source.label, cardEl, rowEl);
        return;
      }

      // 가상 카드(직속 파일·폴더 메모) 드래그 또는 가상 카드 대상 -> 카드 순서 변경만 허용
      clearSpring();
      const position: "before" | "after" = onHeader
        ? "before"
        : onFooter
          ? "after"
          : (() => {
              const rect = cardEl.getBoundingClientRect();
              return clientY < rect.top + rect.height / 2 ? "before" : "after";
            })();
      cardEl.classList.add(position === "before" ? "is-reorder-before" : "is-reorder-after");
      updateGhostAppearance("reorder", "folder", `${source.label} (순서 변경)`);
      pendingDrop = {
        kind: "card",
        rootPath: source.rootPath,
        fromOrderKey: source.orderKey,
        toOrderKey: cardEl.dataset.orderKey,
        position,
      };
      return;
    }

    // source.kind === "file"
    const rowEl = hit.closest<HTMLElement>(".wfb-row[data-item-path]");
    const cardEl = hit.closest<HTMLElement>(".wfb-card[data-card-path]");
    // [ID 4.9] 폴더 메모 카드는 실제 폴더가 아니므로 파일 드롭 타겟에서 제외 (카드 순서 드래그는 위 card 분기에서 허용)
    if (!cardEl || cardEl.dataset.isMemo === "1") {
      clearSpring();
      resetGhostToSource(source);
      return;
    }
    const cardPath = cardEl.dataset.cardPath ?? "";

    if (rowEl) {
      const rowPath = rowEl.dataset.itemPath ?? "";
      const rowParent = rowEl.dataset.parentPath ?? cardPath;
      const rowIsDir = rowEl.dataset.isDir === "1";
      const rowPinned = rowEl.classList.contains("is-pinned");

      // 1) 같은 폴더 내 핀 고정 항목 순서 변경 (고정 하위폴더: 상·하 28% = 순서, 중앙 44% = 폴더 안 이동)
      const canPinReorder =
        rowPinned &&
        source.singlePinnedParent === rowParent &&
        source.singlePinnedPath &&
        source.singlePinnedPath !== rowPath;

      if (canPinReorder) {
        const rect = rowEl.getBoundingClientRect();
        const relY = (clientY - rect.top) / Math.max(1, rect.height);
        const inEdge = !rowIsDir || relY <= 0.28 || relY >= 0.72;
        if (inEdge) {
          clearSpring();
          rowEl.classList.add("is-drag-over-row");
          updateGhostAppearance("reorder", "pin", `${source.label} (핀 순서)`);
          pendingDrop = {
            kind: "pin-reorder",
            parentPath: rowParent,
            fromPath: source.singlePinnedPath!,
            toPath: rowPath,
          };
          return;
        }
      }
    }

    tryMoveIntoCardOrSubfolder(source.paths, source.label, cardEl, rowEl);
  };

  // [ID 4.2] 좌측 사이드바 즐겨찾기 항목 포인터 드래그 시작 -> 순서 변경 + 1~9 번호 자동 갱신
  actions.sidebarEl?.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !actions.onReorderFavorite) return;
    const target = e.target as HTMLElement | null;
    if (!target || target.closest("button")) return;
    const favRow = target.closest<HTMLElement>(".wfb-sidebar-item[data-fav-index]");
    if (!favRow) return;
    const favIndex = Number(favRow.dataset.favIndex ?? "-1");
    if (!Number.isInteger(favIndex) || favIndex < 0 || favIndex >= state.favorites.length) return;
    const favItem = state.favorites[favIndex];

    source = {
      kind: "favorite",
      fromIndex: favIndex,
      path: favItem.path,
      label: favItem.label,
      sourceEl: favRow,
    };
    startX = e.clientX;
    startY = e.clientY;
    dragging = false;
  });

  actions.boardPanesEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest(
        "input, textarea, button, .wfb-col-resizer, .wfb-card-footer, .wfb-memo-body-wrap, .wfb-detail-header",
      )
    ) {
      return;
    }

    const paneEl = target.closest<HTMLElement>(".wfb-pane");
    if (!paneEl) return;
    const tabId = paneEl.dataset.tabId ?? "";
    const cardEl = target.closest<HTMLElement>(".wfb-card");

    const rootGrip = target.closest<HTMLElement>(".wfb-root-hover-grip");
    const cardHeader = target.closest<HTMLElement>(".wfb-card-header");
    const rowEl = target.closest<HTMLElement>(".wfb-row[data-item-path]");

    if (cardEl && (rootGrip || cardHeader)) {
      const orderKey = cardEl.dataset.orderKey;
      const cardPath = cardEl.dataset.cardPath ?? "";
      const rootPath = paneEl.dataset.rootPath ?? "";
      if (!orderKey || !rootPath) return;
      const isRealFolder = cardEl.dataset.isRootFiles !== "1" && cardEl.dataset.isMemo !== "1";

      // [ID 6.6] 여러 폴더 카드가 다중 선택된 상태에서 헤더를 드래그 -> 일괄 이동 · 즐겨찾기 일괄 추가 · 외부 OLE 드래그
      if (isRealFolder && state.selectedPaths.size > 1 && state.selectedPaths.has(cardPath)) {
        const paths = Array.from(state.selectedPaths);
        const favoriteItems: Array<{ path: string; label: string; isFile: boolean }> = [];
        let allDirs = true;
        for (const p of paths) {
          const matchedCard = paneEl.querySelector<HTMLElement>(
            `.wfb-card[data-card-path="${CSS.escape(p)}"]`,
          );
          if (
            matchedCard &&
            matchedCard.dataset.isRootFiles !== "1" &&
            matchedCard.dataset.isMemo !== "1"
          ) {
            favoriteItems.push({ path: p, label: matchedCard.dataset.cardName ?? "폴더", isFile: false });
            continue;
          }
          const matchedRow = paneEl.querySelector<HTMLElement>(
            `.wfb-row[data-item-path="${CSS.escape(p)}"]`,
          );
          if (matchedRow) {
            const rowIsDir = matchedRow.dataset.isDir === "1";
            if (!rowIsDir) allDirs = false;
            favoriteItems.push({
              path: p,
              label: matchedRow.dataset.itemName ?? (rowIsDir ? "폴더" : "파일"),
              isFile: !rowIsDir,
            });
          } else {
            allDirs = false;
          }
        }
        source = {
          kind: "file",
          paths,
          favoriteItems,
          singlePinnedParent: null,
          singlePinnedPath: null,
          label: allDirs ? `${paths.length}개 폴더 이동` : `${paths.length}개 항목 이동`,
          isDir: allDirs,
          sourceEl: cardEl,
        };
      } else {
        source = {
          kind: "card",
          rootPath,
          orderKey,
          cardPath,
          isRealFolder,
          label: cardEl.dataset.cardName ?? "폴더",
          sourceEl: cardEl,
        };
      }
    } else if (cardEl && rowEl && !isPointInRowEmptySpace(rowEl, e.clientX)) {
      const itemPath = rowEl.dataset.itemPath ?? "";
      const itemName = rowEl.dataset.itemName ?? "";
      const parentPath = rowEl.dataset.parentPath ?? cardEl.dataset.cardPath ?? "";
      if (!itemPath) return;

      const paths =
        state.selectedPaths.size > 0 && state.selectedPaths.has(itemPath)
          ? Array.from(state.selectedPaths)
          : [itemPath];
      const pinned = rowEl.classList.contains("is-pinned");

      // [ID 4.2] 폴더·파일 모두 좌측 사이드바 즐겨찾기 드래그 등록 허용 (파일은 클릭/1~9 즉시 실행)
      const favoriteItems: Array<{ path: string; label: string; isFile: boolean }> = [];
      for (const p of paths) {
        const matchedRow = paneEl.querySelector<HTMLElement>(
          `.wfb-row[data-item-path="${CSS.escape(p)}"]`,
        );
        if (matchedRow) {
          const rowIsDir = matchedRow.dataset.isDir === "1";
          favoriteItems.push({
            path: p,
            label: matchedRow.dataset.itemName ?? itemName,
            isFile: !rowIsDir,
          });
        }
      }

      source = {
        kind: "file",
        paths,
        favoriteItems,
        singlePinnedParent: pinned && paths.length === 1 ? parentPath : null,
        singlePinnedPath: pinned && paths.length === 1 ? itemPath : null,
        label: paths.length > 1 ? `${paths.length}개 항목 이동` : itemName,
        isDir: rowEl.dataset.isDir === "1" && paths.length === 1,
        sourceEl: rowEl,
      };
    } else {
      // [ID 6.6] 카드 빈 여백 · 파일명 우측 빈 여백 · 스페이서 · 보드 빈 캔버스 -> 사각형 다중 선택(마퀴) 준비
      source = {
        kind: "marquee",
        paneEl,
        tabId,
        additive: e.ctrlKey || e.metaKey,
        initialSelection: new Set(state.selectedPaths),
        lastCardPath: null,
        lastItemPath: null,
      };
    }

    startX = e.clientX;
    startY = e.clientY;
    dragging = false;
  });

  window.addEventListener("pointermove", (e) => {
    if (!source) return;

    if (!dragging) {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      dragging = true;
      activePointerId = e.pointerId;
      captureEl = source.kind === "favorite" && actions.sidebarEl ? actions.sidebarEl : actions.boardPanesEl;
      try {
        captureEl.setPointerCapture(e.pointerId);
      } catch {
        // 합성 이벤트 등 캡처 불가 시 무시
      }
      window.getSelection()?.removeAllRanges();

      if (source.kind === "marquee") {
        document.body.classList.add("is-marquee-selecting");
        marqueeEl = document.createElement("div");
        marqueeEl.className = "wfb-marquee-box";
        document.body.appendChild(marqueeEl);
      } else {
        document.body.classList.add("is-pointer-dragging");
        source.sourceEl.classList.add("is-dragging");
        ghostEl = createGhost(source, e.clientX, e.clientY);
      }
    }

    if (source.kind === "marquee") {
      // [ID 6.6] 마퀴 사각형 갱신 및 교차 행 O(N) 실시간 다중 선택
      const left = Math.min(startX, e.clientX);
      const right = Math.max(startX, e.clientX);
      const top = Math.min(startY, e.clientY);
      const bottom = Math.max(startY, e.clientY);

      if (marqueeEl) {
        marqueeEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
        marqueeEl.style.width = `${Math.max(1, Math.round(right - left))}px`;
        marqueeEl.style.height = `${Math.max(1, Math.round(bottom - top))}px`;
      }

      const nextSelected = source.additive ? new Set(source.initialSelection) : new Set<string>();
      let lastCardPath: string | null = null;
      let lastItemPath: string | null = null;

      // [ID 6.6] 마키 계층 분리 규칙 -> 사각형에 실제 폴더 카드 헤더가 1개 이상 걸리면 폴더 카드만 선택,
      // 헤더가 안 걸리면 기존대로 카드 내부 파일·하위폴더 행만 선택 (부모 폴더 + 내부 파일 혼입 사고 원천 차단)
      const realFolderHeaders = Array.from(
        source.paneEl.querySelectorAll<HTMLElement>('.wfb-card-header[data-is-real-folder="1"]'),
      );
      const hitFolderPaths: string[] = [];
      for (const hdr of realFolderHeaders) {
        const p = hdr.dataset.cardPath;
        if (!p) continue;
        const r = hdr.getBoundingClientRect();
        const hit =
          r.width > 0 &&
          r.height > 0 &&
          r.left < right &&
          r.right > left &&
          r.top < bottom &&
          r.bottom > top;
        if (hit) hitFolderPaths.push(p);
      }

      if (hitFolderPaths.length > 0) {
        for (const p of hitFolderPaths) {
          nextSelected.add(p);
          lastCardPath = p;
          lastItemPath = null;
        }
      } else {
        source.paneEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]").forEach((row) => {
          const itemPath = row.dataset.itemPath;
          if (!itemPath) return;
          const r = row.getBoundingClientRect();
          const hit =
            r.width > 0 &&
            r.height > 0 &&
            r.left < right &&
            r.right > left &&
            r.top < bottom &&
            r.bottom > top;
          if (hit) {
            nextSelected.add(itemPath);
            lastCardPath = row.dataset.cardPath ?? null;
            lastItemPath = itemPath;
          }
        });
      }

      source.paneEl.querySelectorAll<HTMLElement>(".wfb-row[data-item-path]").forEach((row) => {
        const itemPath = row.dataset.itemPath ?? "";
        row.classList.toggle("is-selected", nextSelected.has(itemPath));
      });
      for (const hdr of realFolderHeaders) {
        const p = hdr.dataset.cardPath ?? "";
        const sel = nextSelected.has(p);
        hdr.classList.toggle("is-selected", sel);
        hdr.closest<HTMLElement>(".wfb-card")?.classList.toggle("is-selected", sel);
      }

      state.selectedPaths.clear();
      nextSelected.forEach((p) => state.selectedPaths.add(p));
      source.lastCardPath = lastCardPath;
      source.lastItemPath = lastItemPath;
      actions.onMarqueeSelectionUpdate?.(source.tabId, lastCardPath, lastItemPath);
      return;
    }

    // [ID 2.3 / 4.2] 파일·하위폴더 드래그 중 창 경계 이탈 시 OLE 전환 (단, 좌측 사이드바 즐겨찾기 드롭 중에는 보류)
    if (source.kind === "file" && actions.onStartExternalDrag && (e.buttons & 1) !== 0) {
      const margin = 2;
      const outside =
        e.clientX <= margin ||
        e.clientX >= window.innerWidth - margin ||
        e.clientY <= margin ||
        e.clientY >= window.innerHeight - margin;
      if (outside) {
        const nearSidebarFav =
          source.favoriteItems.length > 0 &&
          Boolean(document.elementFromPoint(Math.max(4, e.clientX), e.clientY)?.closest('[data-drop-zone="favorites"]'));
        if (!nearSidebarFav) {
          triggerExternalHandoff(source.paths);
          return;
        }
      }
    }

    if (ghostEl) {
      ghostEl.style.transform = `translate3d(${Math.round(e.clientX + 12)}px, ${Math.round(e.clientY + 12)}px, 0)`;
    }
    updateHoverTarget(e.clientX, e.clientY);
  });

  window.addEventListener("pointerup", () => {
    if (!source) return;

    if (!dragging) {
      source = null;
      return;
    }

    suppressClickUntil = Date.now() + 90;
    if (source.kind === "marquee") {
      const { tabId, lastCardPath, lastItemPath } = source;
      cleanup();
      actions.onMarqueeSelectionUpdate?.(tabId, lastCardPath, lastItemPath);
      return;
    }

    const drop = pendingDrop;
    cleanup();

    if (!drop) return;
    if (drop.kind === "card") {
      actions.onReorderFolderCard(drop.rootPath, drop.fromOrderKey, drop.toOrderKey, drop.position);
    } else if (drop.kind === "pin-reorder") {
      actions.onReorderPinnedItem(drop.parentPath, drop.fromPath, drop.toPath);
    } else if (drop.kind === "move") {
      actions.onMoveItemsToFolder(drop.paths, drop.destDir);
    } else if (drop.kind === "favorite-add") {
      actions.onAddFavoriteFolders?.(drop.folders, drop.insertIndex);
    } else if (drop.kind === "favorite-reorder") {
      actions.onReorderFavorite?.(drop.fromIndex, drop.insertIndex);
    }
  });

  return {
    isDragging: () => dragging,
  };
}
