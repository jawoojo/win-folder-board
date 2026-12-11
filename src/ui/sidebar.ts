import type { AppState } from "../state/store";
import { getActiveTab } from "../state/store";
import type { QuickPlace } from "../types";

export interface SidebarCallbacks {
  onNavigate: (path: string, label: string, openInNewTab: boolean) => void;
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

  const buildSection = (title: string, items: QuickPlace[], icon: string) => {
    const section = document.createElement("div");
    section.className = "wfb-sidebar-section";

    const heading = document.createElement("div");
    heading.className = "wfb-sidebar-heading";
    heading.textContent = title;
    section.appendChild(heading);

    for (const item of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `wfb-sidebar-item${activePath === item.path ? " is-active" : ""}`;
      btn.title = `${item.path} (Ctrl+클릭 또는 휠 클릭: 새 탭)`;

      const ico = document.createElement("span");
      ico.className = "wfb-sidebar-icon";
      ico.textContent = icon;
      btn.appendChild(ico);

      const text = document.createElement("span");
      text.className = "wfb-sidebar-label";
      text.textContent = item.label;
      btn.appendChild(text);

      btn.addEventListener("click", (e) => {
        cb.onNavigate(item.path, item.label, e.ctrlKey || e.metaKey);
      });
      btn.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          cb.onNavigate(item.path, item.label, true);
        }
      });

      section.appendChild(btn);
    }

    container.appendChild(section);
  };

  buildSection("즐겨찾기", state.basecamp.favorites, "⭐");
  buildSection("내 PC", state.basecamp.drives, "💻");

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
