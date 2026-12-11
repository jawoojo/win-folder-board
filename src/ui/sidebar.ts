import type { AppState } from "../state/store";
import { getActiveTab } from "../state/store";
import type { QuickPlace } from "../types";

export interface SidebarCallbacks {
  onNavigate: (path: string, label: string, openInNewTab: boolean) => void;
  onAddCurrentToFavorites: () => void;
  onRemoveFavorite: (path: string) => void;
  onOpenRecycleBin: () => void;
}

// [ID 4.2] 좌측 접이식 베이스캠프 사이드바 (즐겨찾기 · 내 PC · 휴지통)
// -> '내 PC'는 드라이브 루트만 표시하고 지연 로딩하여 성능 저하 0 보장
export function renderSidebar(container: HTMLElement, state: AppState, cb: SidebarCallbacks): void {
  container.classList.toggle("is-collapsed", !state.sidebarOpen);
  container.textContent = "";

  if (!state.sidebarOpen || !state.basecamp) {
    return;
  }

  const activePath = getActiveTab(state)?.rootPath ?? "";

  // ⭐ 즐겨찾기 섹션 (+ 현재 폴더 추가 & 개별 제거 지원)
  const favSection = document.createElement("div");
  favSection.className = "wfb-sidebar-section";

  const favHeading = document.createElement("div");
  favHeading.className = "wfb-sidebar-heading-row";
  const favTitle = document.createElement("span");
  favTitle.className = "wfb-sidebar-heading";
  favTitle.textContent = "즐겨찾기";
  favHeading.appendChild(favTitle);

  const addFavBtn = document.createElement("button");
  addFavBtn.type = "button";
  addFavBtn.className = "wfb-sidebar-add-btn";
  addFavBtn.textContent = "+";
  addFavBtn.title = "현재 열려 있는 폴더를 즐겨찾기에 추가";
  addFavBtn.addEventListener("click", cb.onAddCurrentToFavorites);
  favHeading.appendChild(addFavBtn);
  favSection.appendChild(favHeading);

  for (const item of state.favorites) {
    favSection.appendChild(createPlaceRow(item, "⭐", activePath, cb, true));
  }
  container.appendChild(favSection);

  // 💻 내 PC 섹션
  const driveSection = document.createElement("div");
  driveSection.className = "wfb-sidebar-section";

  const driveHeading = document.createElement("div");
  driveHeading.className = "wfb-sidebar-heading";
  driveHeading.textContent = "내 PC";
  driveSection.appendChild(driveHeading);

  for (const item of state.basecamp.drives) {
    driveSection.appendChild(createPlaceRow(item, "💻", activePath, cb, false));
  }
  container.appendChild(driveSection);

  // [ID 3.8] 휴지통 바로가기 섹션 (향후 드래그 드롭 삭제 타깃 연동 예정)
  const systemSection = document.createElement("div");
  systemSection.className = "wfb-sidebar-section";

  const trashBtn = document.createElement("button");
  trashBtn.type = "button";
  trashBtn.className = "wfb-sidebar-item";
  trashBtn.innerHTML = `<span class="wfb-sidebar-icon">🗑️</span><span class="wfb-sidebar-label">휴지통</span>`;
  trashBtn.addEventListener("click", cb.onOpenRecycleBin);
  systemSection.appendChild(trashBtn);

  container.appendChild(systemSection);
}

function createPlaceRow(
  item: QuickPlace,
  icon: string,
  activePath: string,
  cb: SidebarCallbacks,
  removable: boolean,
): HTMLElement {
  const row = document.createElement("div");
  row.className = `wfb-sidebar-item${activePath === item.path ? " is-active" : ""}`;
  row.title = `${item.path} (Ctrl+클릭 또는 휠 클릭: 새 탭)`;

  const ico = document.createElement("span");
  ico.className = "wfb-sidebar-icon";
  ico.textContent = icon;
  row.appendChild(ico);

  const text = document.createElement("span");
  text.className = "wfb-sidebar-label";
  text.textContent = item.label;
  row.appendChild(text);

  row.addEventListener("click", (e) => {
    cb.onNavigate(item.path, item.label, e.ctrlKey || e.metaKey);
  });
  row.addEventListener("mousedown", (e) => {
    if (e.button === 1) {
      e.preventDefault();
      cb.onNavigate(item.path, item.label, true);
    }
  });

  if (removable) {
    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "wfb-sidebar-remove-btn";
    rmBtn.textContent = "×";
    rmBtn.title = "즐겨찾기에서 제거";
    rmBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onRemoveFavorite(item.path);
    });
    row.appendChild(rmBtn);
  }

  return row;
}
