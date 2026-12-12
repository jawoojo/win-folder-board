import { getNativeIconsBatch } from "../services/ipc";
import type { NativeIconRequest } from "../types";
import { createIcon, getEntryIconName } from "./icons";

// [ID 2.2] 파일마다 고유 아이콘을 갖는 확장자 목록 -> 로컬 파일에 한해 경로별 개별 아이콘 추출
const PER_FILE_ICON_EXTS = new Set(["exe", "lnk", "ico", "url", "msi", "cur", "ani", "appref-ms"]);

const iconUrlCache = new Map<string, string | null>();
const inFlightKeys = new Set<string>();
const pendingRequests = new Map<string, NativeIconRequest>();
let flushScheduled = false;

export function getNativeIconCacheKey(
  path: string,
  isDir: boolean,
  extension: string | null,
  isCloudPlaceholder: boolean,
): string {
  if (isDir) return "__dir__";
  const ext = extension ? extension.toLowerCase() : "";
  if (!isCloudPlaceholder && ext && PER_FILE_ICON_EXTS.has(ext)) {
    return `path:${path.toLowerCase()}`;
  }
  return `ext:${ext || "__none__"}`;
}

function buildNativeIconImg(url: string, size: number, className: string): HTMLImageElement {
  const img = document.createElement("img");
  img.src = url;
  img.width = size;
  img.height = size;
  img.alt = "";
  img.draggable = false;
  img.decoding = "async";
  img.setAttribute("aria-hidden", "true");
  img.className = className ? `wfb-native-icon ${className}` : "wfb-native-icon";
  return img;
}

function scheduleBatchFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;

  queueMicrotask(() => {
    flushScheduled = false;
    if (pendingRequests.size === 0) return;

    const batch = Array.from(pendingRequests.values());
    pendingRequests.clear();
    for (const req of batch) {
      inFlightKeys.add(req.cacheKey);
    }

    void getNativeIconsBatch(batch)
      .then((resolved) => {
        for (const req of batch) {
          inFlightKeys.delete(req.cacheKey);
          const url = resolved[req.cacheKey] ?? null;
          iconUrlCache.set(req.cacheKey, url);
          if (!url) continue;

          // [ID 2.2] 보드 전체 리렌더 없이 현재 DOM의 폴백 SVG 아이콘만 네이티브 <img>로 제자리 교체
          const placeholders = document.querySelectorAll<HTMLElement>(
            `[data-native-icon-key="${CSS.escape(req.cacheKey)}"]`,
          );
          placeholders.forEach((el) => {
            const size = Number(el.dataset.nativeIconSize) || 15;
            const extraClass = el.dataset.nativeIconClass ?? "";
            el.replaceWith(buildNativeIconImg(url, size, extraClass));
          });
        }
      })
      .catch(() => {
        for (const req of batch) {
          inFlightKeys.delete(req.cacheKey);
        }
      });
  });
}

export interface EntryIconOptions {
  path: string;
  isDir: boolean;
  extension: string | null;
  isCloudPlaceholder?: boolean;
  size?: number;
  className?: string;
}

// [ID 2.2] Windows SHGetFileInfoW 원본 셸 아이콘 생성기 (캐시 히트 시 0ms <img>, 미스 시 SVG 폴백 후 배치 교체)
export function createNativeEntryIcon(opts: EntryIconOptions): HTMLElement {
  const size = opts.size ?? 15;
  const className = opts.className ?? "";
  const isCloud = Boolean(opts.isCloudPlaceholder);
  const cacheKey = getNativeIconCacheKey(opts.path, opts.isDir, opts.extension, isCloud);

  if (iconUrlCache.has(cacheKey)) {
    const cached = iconUrlCache.get(cacheKey);
    if (cached) {
      return buildNativeIconImg(cached, size, className);
    }
    return createIcon(getEntryIconName(opts.isDir, opts.extension), size, className);
  }

  if (!inFlightKeys.has(cacheKey) && !pendingRequests.has(cacheKey)) {
    pendingRequests.set(cacheKey, {
      cacheKey,
      path: opts.path,
      isDir: opts.isDir,
      extension: opts.extension,
      isCloudPlaceholder: isCloud,
    });
    scheduleBatchFlush();
  }

  const fallback = createIcon(getEntryIconName(opts.isDir, opts.extension), size, className);
  fallback.dataset.nativeIconKey = cacheKey;
  fallback.dataset.nativeIconSize = String(size);
  if (className) {
    fallback.dataset.nativeIconClass = className;
  }
  return fallback;
}
