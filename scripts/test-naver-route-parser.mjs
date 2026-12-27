import assert from 'node:assert/strict';
import { parseSharedRouteText } from '../dist/naver-route-parser.js';

// 1. One-line format with trailing Naver short URL
const oneLine = parseSharedRouteText(
  '부산 사하구 낙동대로 100 → 부산 서구 암남공원로 185 → 부산 해운대구 해운대해변로 264 https://naver.me/abc123'
);
assert.equal(oneLine.isSharedRoute, true);
assert.equal(oneLine.removedUrl, true);
assert.deepEqual(oneLine.stops, [
  '부산 사하구 낙동대로 100',
  '부산 서구 암남공원로 185',
  '부산 해운대구 해운대해변로 264'
]);

// 2. Multiline format with [네이버 지도] header and URL
const multiLine = parseSharedRouteText(
  '[네이버 지도]\n길찾기\n대구 수성구 팔현길 88-23\n→ 대구 동구 효동로6길 73\n➡ 경상북도 경산시 대학로 280\nhttps://map.naver.com/p/directions/12345'
);
assert.equal(multiLine.isSharedRoute, true);
assert.equal(multiLine.removedUrl, true);
assert.deepEqual(multiLine.stops, [
  '대구 수성구 팔현길 88-23',
  '대구 동구 효동로6길 73',
  '경상북도 경산시 대학로 280'
]);

// 3. Mixed -> / → without URL, plus deduplication
const mixed = parseSharedRouteText(
  '서울특별시 중구 세종대로 110 -> 서울역 → 서울특별시 중구 세종대로 110 -> 김포공항'
);
assert.equal(mixed.isSharedRoute, true);
assert.equal(mixed.removedUrl, false);
assert.deepEqual(mixed.stops, [
  '서울특별시 중구 세종대로 110',
  '서울역',
  '김포공항'
]);

// 4. Normal single address query preserves existing behavior
const single = parseSharedRouteText('대구광역시 수성구 팔현길 88-23');
assert.equal(single.isSharedRoute, false);
assert.equal(single.removedUrl, false);
assert.deepEqual(single.stops, ['대구광역시 수성구 팔현길 88-23']);

// 5. Empty / invalid inputs
assert.deepEqual(parseSharedRouteText(''), { isSharedRoute: false, stops: [], removedUrl: false });
assert.deepEqual(parseSharedRouteText(null), { isSharedRoute: false, stops: [], removedUrl: false });

console.log('PASS: parseSharedRouteText handles one-line, multiline, headers, URLs, mixed arrows, dedupe and single queries.');
