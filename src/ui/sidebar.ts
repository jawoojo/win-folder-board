import type { AppState } from "../state/store";
import { getActiveTab } from "../state/store";
import type { QuickPlace } from "../types";
import type { IconName } from "./icons";
import { createIcon } from "./icons";
import { createNativeEntryIcon } from "./native-icons";

export interface SidebarCallbacks {
  onNavigate: (path: string, label: string, openInNewTab: boolean) => void;
  onOpenFavoriteFile: (path: string, revealInNewTab: boolean) => void;
  onFavoriteContextMenu?: (e: MouseEvent, item: QuickPlace) => void;
  onOpenAddFavoriteMenu: (anchorEl: HTMLElement) => void;
  onRemoveFavorite: (path: string) => void;
  onOpenRecycleBin: () => void;
}

function extractFileExt(path: string): string | null {
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : null;
}

// [ID 4.2] 좌측 접이식 베이스캠프 사이드바 (1px Lucide SVG · 즐겨찾기 · 내 PC · 휴지통)
export function renderSidebar(container: HTMLElement, state: AppState, cb: SidebarCallbacks): void {
  container.classList.toggle("is-collapsed", !state.sidebarOpen);
  container.textContent = "";

  if (!state.sidebarOpen || !state.basecamp) {
    return;
  }

  const activePath = getActiveTab(state)?.rootPath ?? "";

  const favSection = document.createElement("div");
  favSection.className = "wfb-sidebar-section wfb-sidebar-favorites";
  // [ID 4.2] 보드 폴더 카드·하위폴더 드래그 -> 즐겨찾기 즉시 끼워 넣기 드롭 존
  favSection.dataset.dropZone = "favorites";

  const favHeading = document.createElement("div");
  favHeading.className = "wfb-sidebar-heading-row";
  const favTitle = document.createElement("span");
  favTitle.className = "wfb-sidebar-heading";
  favTitle.textContent = "즐겨찾기";
  favHeading.appendChild(favTitle);

  const addFavBtn = document.createElement("button");
  addFavBtn.type = "button";
  addFavBtn.className = "wfb-sidebar-add-btn";
  addFavBtn.title = "즐겨찾기 추가 (현재 폴더 또는 폴더·파일 경로 직접 입력)";
  addFavBtn.appendChild(createIcon("plus", 13));
  addFavBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    cb.onOpenAddFavoriteMenu(addFavBtn);
  });
  favHeading.appendChild(addFavBtn);
  favSection.appendChild(favHeading);

  state.favorites.forEach((item, idx) => {
    favSection.appendChild(createPlaceRow(item, "star", activePath, cb, true, idx));
  });
  container.appendChild(favSection);

  const driveSection = document.createElement("div");
  driveSection.className = "wfb-sidebar-section";

  const driveHeading = document.createElement("div");
  driveHeading.className = "wfb-sidebar-heading";
  driveHeading.textContent = "내 PC";
  driveSection.appendChild(driveHeading);

  for (const item of state.basecamp.drives) {
    driveSection.appendChild(createPlaceRow(item, "hard-drive", activePath, cb, false));
  }
  container.appendChild(driveSection);

  const systemSection = document.createElement("div");
  systemSection.className = "wfb-sidebar-section";

  const trashBtn = document.createElement("button");
  trashBtn.type = "button";
  trashBtn.className = "wfb-sidebar-item";
  trashBtn.appendChild(createIcon("trash-2", 14));
  const trashLabel = document.createElement("span");
  trashLabel.className = "wfb-sidebar-label";
  trashLabel.textContent = "휴지통";
  trashBtn.appendChild(trashLabel);
  trashBtn.addEventListener("click", cb.onOpenRecycleBin);
  systemSection.appendChild(trashBtn);

  container.appendChild(systemSection);
}

function createPlaceRow(
  item: QuickPlace,
  iconName: IconName,
  activePath: string,
  cb: SidebarCallbacks,
  removable: boolean,
  favIndex?: number,
): HTMLElement {
  const row = document.createElement("div");
  const isFile = Boolean(item.isFile);
  row.className = `wfb-sidebar-item${!isFile && activePath === item.path ? " is-active" : ""}`;
  const shortcutNum = removable && typeof favIndex === "number" && favIndex < 9 ? favIndex + 1 : null;
  if (isFile) {
    row.title = shortcutNum
      ? `${item.path} (클릭/${shortcutNum}: 바로 실행 · Ctrl+클릭/Shift+${shortcutNum}: 위치 열기 · 우클릭: 메뉴)`
      : `${item.path} (클릭: 바로 실행 · Ctrl+클릭: 위치 열기 · 우클릭: 메뉴)`;
  } else {
    row.title = shortcutNum
      ? `${item.path} (단축키 ${shortcutNum} · Shift+${shortcutNum} 새 탭 · Alt+${shortcutNum} 항목 이동)`
      : `${item.path} (Ctrl+클릭 또는 휠 클릭: 새 탭)`;
  }
  if (typeof favIndex === "number") {
    row.dataset.favIndex = String(favIndex);
    row.dataset.favPath = item.path;
  }

  // [ID 4.2] 파일 즐겨찾기는 Windows 원본 셸 아이콘으로 폴더(별)와 즉각 시각 구분
  if (isFile) {
    row.appendChild(
      createNativeEntryIcon({
        path: item.path,
        isDir: false,
        extension: extractFileExt(item.path),
        isCloudPlaceholder: false,
        size: 14,
        className: "wfb-sidebar-file-icon",
      }),
    );
  } else {
    row.appendChild(createIcon(iconName, 14));
  }

  const text = document.createElement("span");
  text.className = "wfb-sidebar-label";
  text.textContent = item.label;
  row.appendChild(text);

  row.addEventListener("click", (e) => {
    if (isFile) {
      cb.onOpenFavoriteFile(item.path, e.ctrlKey || e.metaKey);
    } else {
      cb.onNavigate(item.path, item.label, e.ctrlKey || e.metaKey);
    }
  });
  row.addEventListener("mousedown", (e) => {
    if (e.button === 1) {
      e.preventDefault();
      if (isFile) {
        cb.onOpenFavoriteFile(item.path, true);
      } else {
        cb.onNavigate(item.path, item.label, true);
      }
    }
  });
  if (removable && cb.onFavoriteContextMenu) {
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      cb.onFavoriteContextMenu?.(e, item);
    });
  }

  if (removable) {
    // [ID 4.2] 우측 슬롯에 1~9 단축키 번호와 호버 시 제거(×) 버튼을 겹쳐 배치 -> 호버 시 레이아웃 흔들림 방지
    const tail = document.createElement("span");
    tail.className = "wfb-sidebar-tail";

    if (shortcutNum !== null) {
      const badge = document.createElement("span");
      badge.className = "wfb-sidebar-shortcut";
      badge.textContent = String(shortcutNum);
      tail.appendChild(badge);
    }

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "wfb-sidebar-remove-btn";
    rmBtn.title = "즐겨찾기에서 제거";
    rmBtn.appendChild(createIcon("x", 12));
    rmBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onRemoveFavorite(item.path);
    });
    tail.appendChild(rmBtn);
    row.appendChild(tail);
  }

  return row;
}
