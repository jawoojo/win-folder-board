import { HIGHLIGHT_PALETTE } from "../state/store";
import type { HighlightColor } from "../types";

export interface PaletteController {
  isOpen: () => boolean;
  open: (
    anchorEl: HTMLElement | null,
    targetPath: string,
    currentColor: HighlightColor | null,
    lastColor?: HighlightColor,
  ) => void;
  close: () => void;
  handleKey: (e: KeyboardEvent) => boolean;
}

export interface PaletteCallbacks {
  onApplyColor: (targetPath: string, color: HighlightColor | null) => void;
  onQuickToggleLast: (targetPath: string) => void;
}

// [ID 6.2] 7색 파스텔 형광펜 플로팅 팔레트 (원본 플러그인 obsidian-plugin-styles.css [ID 6.7.23] 픽셀 동일 이식)
// -> 26x26px 라운드 사각 타일(1~7 + 0 해제), ←/→ + Enter, 1~7, 0/⌫, = 연타 최근 색 토글, 하단 힌트
export function createHighlightPalette(cb: PaletteCallbacks): PaletteController {
  let el: HTMLElement | null = null;
  let activeTargetPath: string | null = null;
  let buttons: HTMLButtonElement[] = [];
  let options: Array<HighlightColor | null> = [];
  let cursorIdx = 0;

  const close = () => {
    if (el) {
      el.remove();
      el = null;
    }
    activeTargetPath = null;
    buttons = [];
    options = [];
  };

  const syncCursor = () => {
    buttons.forEach((btn, idx) => {
      btn.classList.toggle("is-cursor", idx === cursorIdx);
    });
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
    lastColor?: HighlightColor,
  ) => {
    close();
    activeTargetPath = targetPath;

    const palette = document.createElement("div");
    palette.className = "wfb-hl-palette";

    const row = document.createElement("div");
    row.className = "wfb-hl-palette-row";

    options = [...HIGHLIGHT_PALETTE.map((h) => h.id), null];
    const initialColor = currentColor ?? lastColor ?? "yellow";
    cursorIdx = Math.max(0, options.indexOf(initialColor));

    options.forEach((opt, idx) => {
      const isClear = opt === null;
      const meta = isClear ? null : HIGHLIGHT_PALETTE[idx];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "wfb-hl-swatch " +
        (isClear ? "is-clear" : `is-${opt}`) +
        (!isClear && currentColor === opt ? " is-current" : "");
      btn.textContent = isClear ? "0" : String(idx + 1);
      btn.title = isClear ? "형광펜 해제 (0 / Backspace)" : `${meta?.label ?? opt} (${idx + 1})`;

      btn.addEventListener("mouseenter", () => {
        cursorIdx = idx;
        syncCursor();
      });

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const path = activeTargetPath;
        close();
        if (path) cb.onApplyColor(path, opt);
      });

      buttons.push(btn);
      row.appendChild(btn);
    });

    palette.appendChild(row);

    const hint = document.createElement("div");
    hint.className = "wfb-hl-palette-hint";
    hint.textContent = "1-7 색 · = 최근 색 토글 · 0/⌫ 해제 · Esc 닫기";
    palette.appendChild(hint);

    document.body.appendChild(palette);
    el = palette;
    syncCursor();

    const palRect = palette.getBoundingClientRect();
    const margin = 8;
    let left = Math.max(margin, (window.innerWidth - palRect.width) / 2);
    let top = 84;
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      left = Math.max(margin, Math.min(r.left + 12, window.innerWidth - palRect.width - margin));
      const spaceBelow = window.innerHeight - r.bottom;
      top =
        spaceBelow >= palRect.height + 10
          ? r.bottom + 4
          : Math.max(margin, r.top - palRect.height - 4);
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

    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Equal") {
      e.preventDefault();
      close();
      cb.onQuickToggleLast(path);
      return true;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === "Digit0" || e.code === "Backspace")) {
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

    if (e.code === "ArrowLeft" || e.code === "ArrowRight") {
      e.preventDefault();
      const delta = e.code === "ArrowRight" ? 1 : -1;
      cursorIdx = (cursorIdx + delta + options.length) % options.length;
      syncCursor();
      return true;
    }

    if (e.code === "Enter" || e.code === "Space") {
      e.preventDefault();
      const chosen = options[cursorIdx] ?? null;
      close();
      cb.onApplyColor(path, chosen);
      return true;
    }

    return true;
  };

  return {
    isOpen: () => el !== null,
    open,
    close,
    handleKey,
  };
}
