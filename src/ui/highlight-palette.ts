import { HIGHLIGHT_PALETTE } from "../state/store";
import type { HighlightColor } from "../types";

export interface PaletteController {
  isOpen: () => boolean;
  open: (anchorEl: HTMLElement | null, targetPath: string, currentColor: HighlightColor | null) => void;
  close: () => void;
  handleKey: (e: KeyboardEvent) => boolean;
}

export interface PaletteCallbacks {
  onApplyColor: (targetPath: string, color: HighlightColor | null) => void;
  onQuickToggleLast: (targetPath: string) => void;
}

// [ID 6.2] 7색 파스텔 형광펜 플로팅 팔레트 (= 오픈, 1~7 선택, = 연타 최근 색 토글, 0 지우기)
export function createHighlightPalette(cb: PaletteCallbacks): PaletteController {
  let el: HTMLElement | null = null;
  let activeTargetPath: string | null = null;

  const close = () => {
    if (el) {
      el.remove();
      el = null;
    }
    activeTargetPath = null;
  };

  window.addEventListener("mousedown", (e) => {
    if (el && !el.contains(e.target as Node)) {
      close();
    }
  });

  const open = (
    anchorEl: HTMLElement | null,
    targetPath: string,
    currentColor: HighlightColor | null,
  ) => {
    close();
    activeTargetPath = targetPath;

    const palette = document.createElement("div");
    palette.className = "wfb-hl-palette";

    for (const item of HIGHLIGHT_PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `wfb-hl-swatch${currentColor === item.id ? " is-selected" : ""}`;
      btn.title = `${item.label} (${item.key})`;

      const dot = document.createElement("span");
      dot.className = "wfb-hl-dot";
      dot.style.background = item.swatch;
      btn.appendChild(dot);

      const key = document.createElement("span");
      key.className = "wfb-hl-key";
      key.textContent = item.key;
      btn.appendChild(key);

      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const path = activeTargetPath;
        close();
        if (path) cb.onApplyColor(path, item.id);
      });

      palette.appendChild(btn);
    }

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "wfb-hl-clear";
    clearBtn.textContent = "0 지움";
    clearBtn.title = "형광펜 제거 (0)";
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const path = activeTargetPath;
      close();
      if (path) cb.onApplyColor(path, null);
    });
    palette.appendChild(clearBtn);

    document.body.appendChild(palette);
    el = palette;

    // 포커스 요소 근처에 겹치지 않게 배치 (화면 경계 클램프)
    const popRect = palette.getBoundingClientRect();
    let left = Math.max(12, (window.innerWidth - popRect.width) / 2);
    let top = 84;
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      left = Math.min(Math.max(12, r.left), window.innerWidth - popRect.width - 12);
      top = r.bottom + 6;
      if (top + popRect.height > window.innerHeight - 30) {
        top = Math.max(40, r.top - popRect.height - 6);
      }
    }
    palette.style.left = `${Math.round(left)}px`;
    palette.style.top = `${Math.round(top)}px`;
  };

  const handleKey = (e: KeyboardEvent): boolean => {
    if (!el || !activeTargetPath) return false;
    const path = activeTargetPath;

    if (e.code === "Escape") {
      e.preventDefault();
      close();
      return true;
    }

    // = 키 연타 시 최근 사용 색 즉시 토글
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Equal") {
      e.preventDefault();
      close();
      cb.onQuickToggleLast(path);
      return true;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Digit0") {
      e.preventDefault();
      close();
      cb.onApplyColor(path, null);
      return true;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && /^Digit[1-7]$/.test(e.code)) {
      e.preventDefault();
      const idx = Number(e.code.slice(5)) - 1;
      const chosen = HIGHLIGHT_PALETTE[idx];
      close();
      if (chosen) cb.onApplyColor(path, chosen.id);
      return true;
    }

    return false;
  };

  return {
    isOpen: () => el !== null,
    open,
    close,
    handleKey,
  };
}
