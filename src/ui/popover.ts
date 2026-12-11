import type { IconName } from "./icons";
import { createIcon } from "./icons";

export interface PopoverMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  separator?: boolean;
  onSelect: () => void;
}

let activeMenuEl: HTMLElement | null = null;
let activeAnchorEl: HTMLElement | null = null;

export function closePopoverMenu(): void {
  if (activeMenuEl) {
    activeMenuEl.remove();
    activeMenuEl = null;
  }
  activeAnchorEl = null;
}

window.addEventListener("mousedown", (e) => {
  if (!activeMenuEl) return;
  const target = e.target as Node;
  if (!activeMenuEl.contains(target) && (!activeAnchorEl || !activeAnchorEl.contains(target))) {
    closePopoverMenu();
  }
});

window.addEventListener("keydown", (e) => {
  if (activeMenuEl && e.code === "Escape") {
    e.preventDefault();
    closePopoverMenu();
  }
});

// [ID 4.4] 네이티브 <select> 대체용 옵시디언 스타일 커스텀 팝오버 드롭다운
export function togglePopoverMenu(anchorEl: HTMLElement, items: PopoverMenuItem[]): void {
  if (activeMenuEl && activeAnchorEl === anchorEl) {
    closePopoverMenu();
    return;
  }
  closePopoverMenu();

  const menu = document.createElement("div");
  menu.className = "wfb-popover-menu";

  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement("div");
      sep.className = "wfb-popover-sep";
      menu.appendChild(sep);
      continue;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "wfb-popover-item";
    if (item.icon) {
      btn.appendChild(createIcon(item.icon, 13));
    }
    const label = document.createElement("span");
    label.textContent = item.label;
    btn.appendChild(label);

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closePopoverMenu();
      item.onSelect();
    });
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  activeMenuEl = menu;
  activeAnchorEl = anchorEl;

  const anchorRect = anchorEl.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  let left = anchorRect.right - menuRect.width;
  if (left < 10) left = Math.max(10, anchorRect.left);
  let top = anchorRect.bottom + 4;
  if (top + menuRect.height > window.innerHeight - 16) {
    top = Math.max(10, anchorRect.top - menuRect.height - 4);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}
