import type { AppState, FlatCardRow } from "../state/store";
import { getDetailOrderedEntries, isItemPinned } from "../state/store";
import type { DetailSortKey, FolderCard, FsEntry, TabState } from "../types";
import type { FlowBoardCallbacks } from "./flow-board";
import { formatBytes, formatFullDate } from "./format";
import { createIcon } from "./icons";
import { createNativeEntryIcon } from "./native-icons";
import type { ColumnDef } from "./table-columns";
import { renderInteractiveColumnHeader } from "./table-columns";

const DETAIL_COLUMN_DEFS: Record<DetailSortKey, ColumnDef<DetailSortKey>> = {
  name: { key: "name", label: "이름", defaultTrack: "minmax(220px, 1fr)", minWidth: 100, maxWidth: 720 },
  modified: { key: "modified", label: "수정된 날짜", defaultTrack: "142px", minWidth: 96, maxWidth: 260 },
  type: { key: "type", label: "유형", defaultTrack: "104px", minWidth: 64, maxWidth: 240 },
  size: { key: "size", label: "크기", defaultTrack: "88px", minWidth: 58, maxWidth: 180, alignRight: true },
};

function formatEntryType(entry: FsEntry): string {
  if (entry.isDir) return "파일 폴더";
  if (entry.extension) return `${entry.extension.toUpperCase()} 파일`;
  return "파일";
}

function createDetailRenameInput(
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

// [ID 4.10] 자세히 보기 상단 폴더 메모 컴팩트 배너 (folder_memo.txt 존재 시에만 노출, 클릭해 제자리 편집)
function renderDetailMemoBanner(
  memoCard: FolderCard,
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const isEditing = Boolean(
    state.memoEditor &&
      state.memoEditor.tabId === tab.id &&
      state.memoEditor.filePath === memoCard.path,
  );
  const text = isEditing ? state.memoEditor!.draft : (memoCard.memoContent ?? "");

  const wrap = document.createElement("div");
  wrap.className = `wfb-detail-memo-bar${isEditing ? " is-editing" : ""}`;
  wrap.addEventListener("pointerdown", (e) => e.stopPropagation());

  const header = document.createElement("div");
  header.className = "wfb-detail-memo-head";
  header.appendChild(createIcon("file-text", 13, "wfb-detail-memo-icon"));

  const title = document.createElement("span");
  title.className = "wfb-detail-memo-title";
  title.textContent = "폴더 메모";
  header.appendChild(title);

  if (!isEditing) {
    const preview = document.createElement("span");
    preview.className = "wfb-detail-memo-preview";
    if (memoCard.memoReadOnlyReason === "cloud-placeholder") {
      preview.textContent = "클라우드 온라인 전용 파일";
    } else if (memoCard.memoReadOnlyReason === "too-large") {
      preview.textContent = "256KB 초과 대용량 메모";
    } else {
      const firstLine = text
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      preview.textContent = firstLine ?? "클릭하여 폴더 메모 작성...";
    }
    header.appendChild(preview);

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "wfb-detail-memo-btn";
    editBtn.textContent = memoCard.memoReadOnlyReason ? "열기" : "편집";
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (memoCard.memoReadOnlyReason) {
        cb.onOpenFile({
          name: "folder_memo.txt",
          path: memoCard.path,
          isDir: false,
          extension: "txt",
          size: 0,
          modifiedMs: 0,
          createdMs: 0,
          isCloudPlaceholder: memoCard.memoReadOnlyReason === "cloud-placeholder",
        });
      } else {
        cb.onStartEditMemo(tab.id, memoCard);
      }
    });
    header.appendChild(editBtn);

    header.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!memoCard.memoReadOnlyReason) {
        cb.onStartEditMemo(tab.id, memoCard);
      }
    });
  } else if (state.memoEditor) {
    const statusMap: Record<typeof state.memoEditor.status, string> = {
      editing: "편집 중 · Esc 또는 밖 클릭 시 저장",
      saving: "저장 중...",
      saved: "저장됨",
      error: "저장 실패",
    };
    const badge = document.createElement("span");
    badge.className = "wfb-detail-memo-status";
    badge.textContent = statusMap[state.memoEditor.status];
    header.appendChild(badge);
  }

  wrap.appendChild(header);

  if (isEditing) {
    const textarea = document.createElement("textarea");
    textarea.className = "wfb-memo-editor wfb-detail-memo-editor";
    textarea.spellcheck = false;
    textarea.value = text;
    textarea.placeholder = "이 폴더에 남겨둘 메모를 입력하세요...";

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      cb.onCommitEditMemo(tab.id, memoCard, textarea.value);
    };

    textarea.addEventListener("input", () => {
      cb.onMemoDraftChange(tab.id, memoCard, textarea.value);
    });
    textarea.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        finish();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        finish();
        return;
      }
      if (e.code === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText("  ", start, end, "end");
        cb.onMemoDraftChange(tab.id, memoCard, textarea.value);
      }
    });
    textarea.addEventListener("blur", finish);
    textarea.addEventListener("click", (e) => e.stopPropagation());
    textarea.addEventListener("mousedown", (e) => e.stopPropagation());
    wrap.appendChild(textarea);

    requestAnimationFrame(() => {
      if (document.activeElement !== textarea) {
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      }
    });
  }

  return wrap;
}

// [ID 4.10] 1열 자세히 보기(Detail View) 패인 렌더러
// -> 기존 .wfb-card / .wfb-row DOM 계약을 유지해 키보드 탐색·다중 선택·드래그·형광펜·핀·우클릭을 100% 재활용
export function renderDetailPane(
  tab: TabState,
  state: AppState,
  cb: FlowBoardCallbacks,
): HTMLElement {
  const pane = document.createElement("section");
  pane.className = "wfb-pane is-active-pane is-detail-pane";
  pane.dataset.tabId = tab.id;
  pane.dataset.rootPath = tab.rootPath;
  pane.dataset.viewMode = "detail";

  pane.addEventListener("contextmenu", (e) => {
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest(".wfb-row, .wfb-detail-memo-bar")) return;
    e.preventDefault();
    cb.onContextMenu(e, {
      kind: "empty",
      tabId: tab.id,
      cardPath: tab.rootPath,
      parentPath: tab.rootPath,
    });
  });

  pane.addEventListener("click", (e) => {
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest(".wfb-row, .wfb-detail-header, .wfb-detail-memo-bar, button, input, textarea")) {
      return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    cb.onEmptyAreaClick(tab.id, null);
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
  if (!snapshot) {
    const empty = document.createElement("div");
    empty.className = "wfb-empty";
    empty.textContent = "표시할 파일이나 폴더가 없습니다.";
    pane.appendChild(empty);
    return pane;
  }

  const memoCard = snapshot.cards.find((c) => c.isMemo);
  if (memoCard) {
    pane.appendChild(renderDetailMemoBanner(memoCard, tab, state, cb));
  }

  const entries = getDetailOrderedEntries(state, snapshot);
  const flatRows: FlatCardRow[] = entries.map((entry) => ({
    entry,
    depth: 0,
    parentPath: snapshot.rootPath,
  }));

  const cardWrap = document.createElement("article");
  cardWrap.className = "wfb-card wfb-detail-card";
  cardWrap.dataset.cardPath = snapshot.rootPath;
  cardWrap.dataset.cardName = snapshot.rootName;
  cardWrap.dataset.isRootFiles = "1";
  cardWrap.dataset.isDetail = "1";
  cardWrap.dataset.windowed = "false";

  const header = document.createElement("div");
  header.className = "wfb-detail-header";

  renderInteractiveColumnHeader<DetailSortKey>({
    headerEl: header,
    gridOwnerEl: cardWrap,
    columns: state.detailColumns,
    defs: DETAIL_COLUMN_DEFS,
    activeSort: state.detailSort,
    onSortClick: (key) => cb.onChangeDetailSort(key),
    onReorder: (next) => cb.onUpdateDetailColumns(next),
    onResizeCommit: (next) => cb.onUpdateDetailColumns(next),
  });
  cardWrap.appendChild(header);

  const list = document.createElement("div");
  list.className = "wfb-detail-list";

  if (entries.length === 0) {
    const emptyRow = document.createElement("div");
    emptyRow.className = "wfb-detail-empty";
    emptyRow.textContent = "이 폴더가 비어 있습니다.";
    list.appendChild(emptyRow);
  } else {
    for (const entry of entries) {
      const row = document.createElement("div");
      const isItemFocused = tab.focusedItemPath === entry.path;
      const isSelected = state.selectedPaths.has(entry.path);
      const isCut = state.clipboard?.mode === "cut" && state.clipboard.paths.includes(entry.path);
      const pinned = isItemPinned(state, snapshot.rootPath, entry.path);
      const hl = state.highlights.get(entry.path);
      const bold = state.boldItems.has(entry.path);
      const isRenaming = state.renamingPath === entry.path;

      row.className =
        `wfb-row wfb-detail-row${entry.isDir ? " is-dir" : ""}${isItemFocused ? " is-focused" : ""}` +
        `${isSelected ? " is-selected" : ""}${isCut ? " is-cut" : ""}${pinned ? " is-pinned" : ""}`;
      row.dataset.cardPath = snapshot.rootPath;
      row.dataset.parentPath = snapshot.rootPath;
      row.dataset.itemPath = entry.path;
      row.dataset.itemName = entry.name;
      row.dataset.isDir = entry.isDir ? "1" : "0";
      row.dataset.depth = "0";
      row.title = entry.name;

      row.addEventListener("mouseenter", () => cb.onInspectEntry(entry));
      row.addEventListener("mouseleave", () => cb.onInspectEntry(null));

      row.addEventListener("click", (e) => {
        if (isRenaming) return;
        const ctrl = e.ctrlKey || e.metaKey;
        const shift = e.shiftKey;
        if (ctrl || shift) {
          e.preventDefault();
        }
        cb.onSelectRowClick(tab.id, snapshot.rootPath, entry, flatRows, { ctrl, shift });
      });

      row.addEventListener("dblclick", (e) => {
        if (isRenaming) return;
        e.stopPropagation();
        if (entry.isDir) {
          cb.onEnterFolder(tab.id, entry.path, entry.name, e.ctrlKey || e.metaKey);
        } else {
          cb.onOpenFile(entry);
        }
      });

      row.addEventListener("mousedown", (e) => {
        if (e.button === 1 && entry.isDir) {
          e.preventDefault();
          e.stopPropagation();
          cb.onEnterFolder(tab.id, entry.path, entry.name, true);
        }
      });

      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        cb.onContextMenu(e, {
          kind: "row",
          tabId: tab.id,
          cardPath: snapshot.rootPath,
          parentPath: snapshot.rootPath,
          entry,
        });
      });

      // [ID 4.10] 사용자 지정 컬럼 순서(detailColumns)에 맞춰 셀 동적 렌더링
      for (const col of state.detailColumns) {
        if (col.key === "name") {
          const nameCell = document.createElement("div");
          nameCell.className = "wfb-detail-cell wfb-detail-cell-name";

          nameCell.appendChild(
            createNativeEntryIcon({
              path: entry.path,
              isDir: entry.isDir,
              extension: entry.extension,
              isCloudPlaceholder: entry.isCloudPlaceholder,
              size: 15,
              className: "wfb-entry-icon",
            }),
          );

          if (isRenaming) {
            nameCell.appendChild(createDetailRenameInput(entry.path, entry.name, entry.isDir, cb));
          } else {
            const nameWrap = document.createElement("span");
            nameWrap.className = "wfb-row-name";
            const nameText = document.createElement("span");
            nameText.className = `wfb-name-text${hl ? ` hl-${hl}` : ""}${bold ? " is-bold" : ""}`;
            nameText.textContent = entry.name;
            nameWrap.appendChild(nameText);
            nameCell.appendChild(nameWrap);
          }

          // [ID 6.2 / 4.10] 보드 뷰와 동일한 투명 선형 압정 아이콘(wfb-row-pin) -> 사각형 기본 버튼 테두리 제거 + 호버 즉시 핀 토글
          const pinBtn = document.createElement("button");
          pinBtn.type = "button";
          pinBtn.className = `wfb-row-pin${pinned ? " is-pinned" : ""}`;
          pinBtn.title = pinned ? "상단 고정 해제 (P · 드래그로 고정 순서 변경)" : "상단 고정 (P)";
          pinBtn.appendChild(createIcon("pin", 11));
          pinBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            cb.onTogglePinItem(snapshot.rootPath, entry.path);
          });
          nameCell.appendChild(pinBtn);

          if (entry.isCloudPlaceholder) {
            const cloud = createIcon("cloud", 12, "wfb-cloud-badge");
            cloud.title = "클라우드 온라인 전용 파일 (실행 전까지 다운로드하지 않음)";
            nameCell.appendChild(cloud);
          }

          row.appendChild(nameCell);
        } else if (col.key === "modified") {
          const dateCell = document.createElement("div");
          dateCell.className = "wfb-detail-cell wfb-detail-cell-date";
          dateCell.textContent = formatFullDate(entry.modifiedMs);
          row.appendChild(dateCell);
        } else if (col.key === "type") {
          const typeCell = document.createElement("div");
          typeCell.className = "wfb-detail-cell wfb-detail-cell-type";
          typeCell.textContent = formatEntryType(entry);
          row.appendChild(typeCell);
        } else if (col.key === "size") {
          const sizeCell = document.createElement("div");
          sizeCell.className = "wfb-detail-cell wfb-detail-cell-size";
          sizeCell.textContent = entry.isDir ? "" : formatBytes(entry.size);
          row.appendChild(sizeCell);
        }
      }

      list.appendChild(row);
    }
  }

  cardWrap.appendChild(list);
  pane.appendChild(cardWrap);
  return pane;
}
