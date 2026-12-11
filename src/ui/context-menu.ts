import type { IconName } from "./icons";
import { createIcon } from "./icons";

export interface ContextMenuItem {
  label?: string;
  shortcut?: string;
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

let activeMenu: HTMLElement | null = null;

export function closeContextMenu(): void {
  if (activeMenu) {
    activeMenu.remove();
    activeMenu = null;
  }
}

export function isContextMenuOpen(): boolean {
  return activeMenu !== null;
}

window.addEventListener("mousedown", (e) => {
  if (activeMenu && !activeMenu.contains(e.target as Node)) {
    closeContextMenu();
  }
});

window.addEventListener("keydown", (e) => {
  if (activeMenu && e.code === "Escape") {
    e.preventDefault();
    closeContextMenu();
  }
});

// [ID 6.3] 0ms 하이브리드 우클릭 컨텍스트 메뉴 (단축키 병기 + Windows 원본 메뉴 슬롯 포함)
export function openContextMenu(clientX: number, clientY: number, items: ContextMenuItem[]): void {
  closeContextMenu();

  const menu = document.createElement("div");
  menu.className = "wfb-context-menu";

  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement("div");
      sep.className = "wfb-popover-sep";
      menu.appendChild(sep);
      continue;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `wfb-ctx-item${item.danger ? " is-danger" : ""}`;
    btn.disabled = Boolean(item.disabled);

    if (item.icon) {
      btn.appendChild(createIcon(item.icon, 13));
    }

    const label = document.createElement("span");
    label.className = "wfb-ctx-label";
    label.textContent = item.label ?? "";
    btn.appendChild(label);

    if (item.shortcut) {
      const sc = document.createElement("span");
      sc.className = "wfb-ctx-shortcut";
      sc.textContent = item.shortcut;
      btn.appendChild(sc);
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeContextMenu();
      item.onSelect?.();
    });

    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  activeMenu = menu;

  const rect = menu.getBoundingClientRect();
  const left = Math.min(clientX, window.innerWidth - rect.width - 8);
  const top = Math.min(clientY, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(8, Math.round(left))}px`;
  menu.style.top = `${Math.max(8, Math.round(top))}px`;
}
