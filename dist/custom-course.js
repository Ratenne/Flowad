import { searchNaverAddress } from './naver-map.js';

const safe = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));

export function initCustomCourseModal({
  dialog,
  getOrigin,
  getConditions,
  openLocationPicker,
  onCourseCreated,
  toast = () => {}
}) {
  if (!dialog) return { open() {} };
  const $ = s => dialog.querySelector(s);
  const form = $('#customPlaceForm');
  const queryInput = $('#customPlaceQuery');
  const statusEl = $('#customPlaceStatus');
  const resultsEl = $('#customPlaceResults');
  const stopsListEl = $('#customStopsList');
  const stopsCountEl = $('#customStopsCount');
  const roundTripEl = $('#customRoundTrip');
  const originStatusEl = $('#customOriginStatus');
  const setOriginBtn = $('#customSetOrigin');
  const applyBtn = $('#applyCustomCourse');
  const hintEl = $('#customCourseHint');

  let searchResults = [];
  let selectedStops = [];
  let busy = false;

  function renderOrigin() {
    const origin = getOrigin();
    if (origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng)) {
      originStatusEl.textContent = `출발지: ${origin.addressLabel || origin.label || '선택한 위치'}`;
      setOriginBtn.hidden = true;
    } else {
      originStatusEl.textContent = '출발 위치가 아직 설정되지 않았습니다. 먼저 출발지를 선택해 주세요.';
      setOriginBtn.hidden = false;
    }
    syncApply();
  }

  function syncApply() {
    const origin = getOrigin();
    const hasOrigin = !!(origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng));
    applyBtn.disabled = busy || !hasOrigin || selectedStops.length === 0;
    stopsCountEl.textContent = String(selectedStops.length);
    if (!hasOrigin) hintEl.textContent = '출발 위치를 먼저 설정해 주세요.';
    else if (!selectedStops.length) hintEl.textContent = '장소를 1개 이상 추가하세요.';
    else hintEl.textContent = `${selectedStops.length}개 장소로 코스를 구성합니다.`;
  }

  function renderStops() {
    if (!selectedStops.length) {
      stopsListEl.innerHTML = '<li><small>아직 추가된 장소가 없습니다. 위 검색창에서 장소를 찾아 추가하세요.</small></li>';
      syncApply();
      return;
    }
    stopsListEl.innerHTML = selectedStops.map((stop, index) => {
      const label = index === selectedStops.length - 1 ? '최종 목적지' : `경유 ${index + 1}`;
      const addr = stop.address ? `<p>${safe(stop.address)}</p>` : '';
      return `<li><small>${label}</small><b>${safe(stop.name)}</b>${addr}<div style="display:flex;gap:6px;margin-top:6px"><button type="button" class="button-secondary" data-stop-action="up" data-stop-index="${index}"${index === 0 ? ' disabled' : ''}>↑</button><button type="button" class="button-secondary" data-stop-action="down" data-stop-index="${index}"${index === selectedStops.length - 1 ? ' disabled' : ''}>↓</button><button type="button" class="button-secondary" data-stop-action="remove" data-stop-index="${index}">삭제</button></div></li>`;
    }).join('');
    syncApply();
  }

  function renderResults() {
    if (!searchResults.length) {
      resultsEl.replaceChildren();
      return;
    }
    resultsEl.innerHTML = searchResults.map((item, idx) => {
      const badge = item.source === 'NAVER_GEOCODER' ? '네이버 주소' : item.source === 'KAKAO_ADDRESS' ? '카카오 주소' : item.source === 'KAKAO_KEYWORD' ? '카카오 장소' : item.source === 'GOOGLE_PLACES' ? 'Google' : 'OSM';
      const sub = [item.address && item.address !== item.name ? item.address : '', badge].filter(Boolean).join(' · ');
      return `<button type="button" class="button-secondary" data-place-add="${idx}" style="text-align:left"><strong>${safe(item.name)}</strong><br><small>${safe(sub)}</small></button>`;
    }).join('');
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const query = queryInput.value.trim();
    if (query.length < 2 || busy) return;
    busy = true;
    statusEl.textContent = '장소와 주소를 검색하고 있어요…';
    syncApply();
    try {
      const origin = getOrigin();
      const body = {
        query,
        ...(origin && Number.isFinite(origin.lat) && Number.isFinite(origin.lng)
          ? { latitude: origin.lat, longitude: origin.lng }
          : {})
      };
      const [naverSettled, backendSettled] = await Promise.allSettled([
        searchNaverAddress(query),
        fetch('./api/places/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store'
        }).then(async res => {
          if (!res.ok) throw Error('SEARCH_FAILED');
          const data = await res.json();
          return Array.isArray(data.results) ? data.results : [];
        })
      ]);
      const naverResults = naverSettled.status === 'fulfilled' ? naverSettled.value : [];
      const backendResults = backendSettled.status === 'fulfilled' ? backendSettled.value : [];
      const merged = [...naverResults];
      for (const item of backendResults) {
        const key = String(item.address || item.name || '').replace(/\s+/g, '');
        const dup = merged.some(existing =>
          String(existing.address || existing.name || '').replace(/\s+/g, '') === key &&
          Math.abs(existing.latitude - item.latitude) < 0.0005 &&
          Math.abs(existing.longitude - item.longitude) < 0.0005
        );
        if (!dup) merged.push(item);
      }
      if (naverSettled.status === 'rejected' && backendSettled.status === 'rejected') {
        throw Error('SEARCH_FAILED');
      }
      searchResults = merged.slice(0, 10);
      renderResults();
      statusEl.textContent = searchResults.length
        ? `${searchResults.length}개 검색 결과 중 추가할 장소를 선택하세요.`
        : '검색 결과가 없습니다. 다른 검색어나 도로명 주소로 시도해 주세요.';
    } catch {
      statusEl.textContent = '검색 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.';
    } finally {
      busy = false;
      syncApply();
    }
  });

  resultsEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-place-add]');
    if (!btn) return;
    if (selectedStops.length >= 15) {
      toast('경유지는 최대 15개까지 추가할 수 있어요.');
      return;
    }
    const item = searchResults[Number(btn.dataset.placeAdd)];
    if (!item) return;
    selectedStops.push({
      name: item.name,
      latitude: item.latitude,
      longitude: item.longitude,
      address: item.address || undefined,
      placeId: item.source === 'GOOGLE_PLACES' ? item.id : undefined
    });
    renderStops();
    toast(`${item.name}을(를) 코스에 추가했어요.`);
  });

  stopsListEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-stop-action]');
    if (!btn) return;
    const idx = Number(btn.dataset.stopIndex);
    const action = btn.dataset.stopAction;
    if (action === 'remove') selectedStops.splice(idx, 1);
    else if (action === 'up' && idx > 0) [selectedStops[idx - 1], selectedStops[idx]] = [selectedStops[idx], selectedStops[idx - 1]];
    else if (action === 'down' && idx < selectedStops.length - 1) [selectedStops[idx + 1], selectedStops[idx]] = [selectedStops[idx], selectedStops[idx + 1]];
    renderStops();
  });

  setOriginBtn.addEventListener('click', () => {
    dialog.close();
    openLocationPicker();
  });

  applyBtn.addEventListener('click', async () => {
    const origin = getOrigin();
    if (!origin || !Number.isFinite(origin.lat) || !Number.isFinite(origin.lng) || !selectedStops.length || busy) return;
    busy = true;
    applyBtn.disabled = true;
    hintEl.textContent = '직접 코스를 생성하고 있어요…';
    try {
      const conditions = getConditions ? getConditions() : {};
      const res = await fetch('./api/courses/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin: {
            latitude: origin.lat,
            longitude: origin.lng,
            name: origin.addressLabel || origin.label || '출발지'
          },
          stops: selectedStops,
          roundTrip: roundTripEl.value !== 'oneway',
          ...conditions
        }),
        cache: 'no-store'
      });
      if (!res.ok) throw Error('CREATE_FAILED');
      const data = await res.json();
      if (!data?.course) throw Error('CREATE_FAILED');
      dialog.close();
      onCourseCreated(data.course);
    } catch {
      hintEl.textContent = '코스 생성에 실패했습니다. 다시 시도해 주세요.';
      toast('직접 코스를 만들지 못했어요. 다시 시도해 주세요.');
    } finally {
      busy = false;
      syncApply();
    }
  });

  return {
    open() {
      renderOrigin();
      renderStops();
      dialog.showModal();
      document.body.classList.add('modal-open');
      queryInput.focus();
    }
  };
}
