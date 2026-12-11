import type { AppState } from "../state/store";

export interface TabBarCallbacks {
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onTogglePinTab: (tabId: string) => void;
  onNewTab: () => void;
  onToggleSplit: () => void;
}

// [ID 4.3] 상단 브라우저형 탭 바 렌더링 (고정 탭 · 휠 클릭 닫기 · 2분할 토글)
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
      // [ID 4.3] 브라우저 표준 근육 기억: 마우스 휠 클릭으로 비고정 탭 즉시 닫기
      if (e.button === 1 && !tab.pinned) {
        e.preventDefault();
        cb.onCloseTab(tab.id);
      }
    });

    el.addEventListener("click", () => cb.onSelectTab(tab.id));

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = `wfb-tab-pin${tab.pinned ? " is-pinned" : ""}`;
    pinBtn.textContent = "📌";
    pinBtn.title = tab.pinned ? "고정 해제" : "루트 허브 탭으로 고정";
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cb.onTogglePinTab(tab.id);
    });
    el.appendChild(pinBtn);

    const label = document.createElement("span");
    label.className = "wfb-tab-title";
    label.textContent = tab.title;
    el.appendChild(label);

    if (!tab.pinned && state.tabs.length > 1) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "wfb-tab-close";
      closeBtn.textContent = "×";
      closeBtn.title = "탭 닫기 (Ctrl+W)";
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
  addBtn.textContent = "+";
  addBtn.title = "새 탭 (Ctrl+T)";
  addBtn.addEventListener("click", cb.onNewTab);
  list.appendChild(addBtn);

  container.appendChild(list);

  // [ID 4.4] 우측 2개 탭 나란히 보기(Dual Split) 토글 버튼
  const actions = document.createElement("div");
  actions.className = "wfb-tab-actions";

  const splitBtn = document.createElement("button");
  splitBtn.type = "button";
  splitBtn.className = `wfb-icon-btn${state.splitEnabled ? " is-active" : ""}`;
  splitBtn.textContent = "◫ 2분할";
  splitBtn.title = "2개 탭 나란히 보기 토글";
  splitBtn.addEventListener("click", cb.onToggleSplit);
  actions.appendChild(splitBtn);

  container.appendChild(actions);
}
