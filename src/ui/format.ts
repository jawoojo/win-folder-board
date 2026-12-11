// [ID 4.6] 3단계 메타데이터 표시용 날짜·용량 포맷 유틸

export function formatCompactDate(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");

  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  if (sameDay) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
  }
  return `${String(d.getFullYear()).slice(-2)}.${pad(d.getMonth() + 1)}`;
}

export function formatFullDate(ms: number): string {
  if (!ms) return "-";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

// [ID 2.2] Phase 1 네이티브 SHGetFileInfoW 아이콘 연동 전 깔끔한 확장자별 폴백 배지
export function getFallbackIcon(isDir: boolean, ext: string | null): { glyph: string; cls: string } {
  if (isDir) return { glyph: "📁", cls: "icon-folder" };
  switch (ext) {
    case "hwp":
    case "hwpx":
      return { glyph: "📘", cls: "icon-hwp" };
    case "doc":
    case "docx":
      return { glyph: "📄", cls: "icon-doc" };
    case "xls":
    case "xlsx":
    case "csv":
      return { glyph: "📗", cls: "icon-xls" };
    case "ppt":
    case "pptx":
      return { glyph: "📙", cls: "icon-ppt" };
    case "pdf":
      return { glyph: "📕", cls: "icon-pdf" };
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
      return { glyph: "🖼️", cls: "icon-img" };
    case "zip":
    case "7z":
    case "rar":
      return { glyph: "🗜️", cls: "icon-zip" };
    case "md":
    case "txt":
      return { glyph: "📝", cls: "icon-txt" };
    default:
      return { glyph: "📄", cls: "icon-file" };
  }
}
