import type { AppState } from "../state/store";
import { getActiveTab } from "../state/store";
import { formatBytes, formatFullDate } from "./format";

// [ID 4.7] 하단 얇은 상태바 -> Flow 카드 한 줄을 늘리지 않고 수정일·크기·경로를 0ms 즉시 표시
export function renderStatusBar(container: HTMLElement, state: AppState): void {
  container.textContent = "";

  const left = document.createElement("div");
  left.className = "wfb-status-left";

  if (state.toastMessage) {
    left.classList.add("is-toast");
    left.textContent = state.toastMessage;
  } else if (state.inspectedEntry) {
    const entry = state.inspectedEntry;
    const metaParts = [
      entry.name,
      `수정: ${formatFullDate(entry.modifiedMs)}`,
      entry.isDir ? "폴더" : formatBytes(entry.size),
    ];
    if (entry.isCloudPlaceholder) {
      metaParts.push("☁ 클라우드 전용");
    }
    left.textContent = metaParts.join("  ·  ");
    left.title = entry.path;
  } else {
    const active = getActiveTab(state);
    if (active?.snapshot) {
      const totalItems = active.snapshot.cards.reduce((sum, c) => sum + c.totalCount, 0);
      left.textContent = `${active.snapshot.cards.length}개 카드  ·  ${totalItems}개 항목  ·  ${active.snapshot.rootPath}`;
    } else {
      left.textContent = "준비됨";
    }
  }

  const right = document.createElement("div");
  right.className = "wfb-status-right";
  const platformName = state.basecamp?.platform ?? "";
  right.textContent = `P 핀 · = 형광펜 · Ctrl+B 굵게 · Shift+←→ 순서 · Ctrl+Z 취소 · ${platformName}`;

  container.appendChild(left);
  container.appendChild(right);
}
