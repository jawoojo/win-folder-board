import type { AppState } from "../state/store";
import { createIcon } from "./icons";

export interface TabBarCallbacks {
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onTogglePinTab: (tabId: string) => void;
  onNewTab: () => void;
  onToggleSplit: () => void;
}

// [ID 4.3] 상단 브라우저형 탭 바 렌더링 (1px 선형 SVG · 고정 탭 · 휠 클릭 닫기 · 2분할 토글)
export function renderTabBar(container: HTMLElement, state: AppState, cb: TabBarCallbacks): void {
  container.textContent = "";

  const list = document.createElement("div");
  list.className = "wfb-tab-list";

  for (const tab of state.tabs) {
    const el = document.createElement("div");
    const isActive = tab.id === state.activeTabId;
    const isSecondary = state.splitEnabled && tab.id === state.secondaryTabId;
    el.className = `wfb-tab${isActive ? " is-active" : ""}${isSecondary ? " is-secondary" : ""}${tab.pinned ? " is-pinned" : ""}`;
    el.title = tab.rootPath;

    el.addEventListener("mousedown", (e) => {
      if (e.button === 1 && !tab.pinned) {
        e.preventDefault();
        cb.onCloseTab(tab.id);
      }
    });

    el.addEventListener("click", () => cb.onSelectTab(tab.id));

    el.appendChild(createIcon("layout-grid", 13, "wfb-tab-icon"));

    const label = document.createElement("span");
    label.className = "wfb-tab-title";
    label.textContent = tab.title;
    el.appendChild(label);

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = `wfb-tab-pin${tab.pinned ? " is-pinned" : ""}`;
    pinBtn.title = tab.pinned ? "루트 허브 고정 해제" : "루트 허브 탭으로 고정";
    pinBtn.appendChild(createIcon("pin", 12));
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onTogglePinTab(tab.id);
    });
    el.appendChild(pinBtn);

    if (!tab.pinned && state.tabs.length > 1) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "wfb-tab-close";
      closeBtn.title = "탭 닫기 (Ctrl+W)";
      closeBtn.appendChild(createIcon("x", 12));
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        cb.onCloseTab(tab.id);
      });
      el.appendChild(closeBtn);
    }

    list.appendChild(el);
  }

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "wfb-tab-add";
  addBtn.title = "새 탭 (Ctrl+T)";
  addBtn.appendChild(createIcon("plus", 14));
  addBtn.addEventListener("click", cb.onNewTab);
  list.appendChild(addBtn);

  container.appendChild(list);

  // [ID 4.4] 우측 2개 탭 나란히 보기(Dual Split) 아이콘 토글
  const actions = document.createElement("div");
  actions.className = "wfb-tab-actions";

  const splitBtn = document.createElement("button");
  splitBtn.type = "button";
  splitBtn.className = `wfb-tool-btn${state.splitEnabled ? " is-active" : ""}`;
  splitBtn.title = "2개 탭 나란히 보기 토글";
  splitBtn.appendChild(createIcon("columns-2", 14));
  splitBtn.addEventListener("click", cb.onToggleSplit);
  actions.appendChild(splitBtn);

  container.appendChild(actions);
}
