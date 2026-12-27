const URL_PATTERN = /https?:\/\/\S+/gi;
const ARROW_SPLIT_PATTERN = /\s*(?:→|->|➡|➔|▶)\s*/;
const LEADING_HEADER_PATTERN = /^(?:\[\s*네이버\s*지도\s*\]|네이버\s*지도|자동차\s*길찾기|길찾기|경로\s*안내)(?:\s*[:：\-·]|\s+|\n+|$)/;
const STOP_LABEL_PATTERN = /^(?:출발|경유\d*|목적지|도착)\s*[:：]\s*/;

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripLeadingHeaders(text) {
  let out = text.trimStart();
  for (let i = 0; i < 6; i++) {
    const next = out.replace(LEADING_HEADER_PATTERN, '').trimStart();
    if (next === out) break;
    out = next;
  }
  return out;
}

export function parseSharedRouteText(rawText) {
  if (typeof rawText !== 'string') {
    return { isSharedRoute: false, stops: [], removedUrl: false };
  }
  const normalized = rawText.replace(/\r\n?/g, '\n');
  let removedUrl = false;
  const withoutUrls = normalized.replace(URL_PATTERN, () => {
    removedUrl = true;
    return ' ';
  });
  const withoutHeaders = stripLeadingHeaders(withoutUrls);
  const cleanedSingle = collapseWhitespace(withoutHeaders);
  if (!cleanedSingle) {
    return { isSharedRoute: false, stops: [], removedUrl };
  }
  if (!/(?:→|->|➡|➔|▶)/.test(withoutHeaders)) {
    return { isSharedRoute: false, stops: [cleanedSingle], removedUrl };
  }

  const seen = new Set();
  const stops = [];
  for (const part of withoutHeaders.split(ARROW_SPLIT_PATTERN)) {
    const collapsed = collapseWhitespace(part).replace(STOP_LABEL_PATTERN, '').trim();
    if (!collapsed) continue;
    const dedupeKey = collapsed.replace(/\s+/g, '');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    stops.push(collapsed);
  }

  if (stops.length >= 2) {
    return { isSharedRoute: true, stops, removedUrl };
  }
  return { isSharedRoute: false, stops: stops.length ? stops : [cleanedSingle], removedUrl };
}
