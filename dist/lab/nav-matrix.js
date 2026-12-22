const $ = id => document.getElementById(id);

const DEFAULT_STOPS = [
  { label: '경유1 · 서울역', lat: 37.554599, lon: 126.971647, placeId: 'ChIJW3vRz_yifDURz3Ww8c78c8E' },
  { label: '경유2 · 김포공항', lat: 37.558654, lon: 126.794473, placeId: 'ChIJ7VjS0FyleTURt4x6Zg4w5Y4' },
  { label: '최종 · 인천국제공항', lat: 37.460191, lon: 126.440696, placeId: 'ChIJU9w12M6dfDURJ2aQ8v3w4c8' }
];
const DEFAULT_ROAD_ADDRESS = '서울특별시 중구 한강대로 405';

const CASES = [
  { id: 'C01', title: 'REST GPS 단일 기준선', transport: 'REST', endpoint: '/command/navigation_gps_request', description: 'navigation_gps_request (lat, lon, order: 0)' },
  { id: 'C02', title: 'REST GPS 역순 큐잉', transport: 'REST', endpoint: '/command/navigation_gps_request', description: '최종(order:0) → 2.5초 → 경유1(order:2) → 2.5초 → 경유2(order:2)' },
  { id: 'C03', title: 'REST Share 도로명 주소', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (도로명 주소)' },
  { id: 'C04', title: 'REST Share Google 다중 경로 URL', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (google.com/maps/dir/...)' },
  { id: 'C05', title: 'REST Share Google daddr 다중 URL', transport: 'REST', endpoint: '/command/navigation_request', description: 'share_ext_content_raw (maps.google.com/?saddr=...&daddr=...)' },
  { id: 'C06', title: 'REST Waypoints 직접 호출', transport: 'REST', endpoint: '/command/navigation_waypoints_request', description: 'VCP 미사용 REST (refId:ID1,refId:ID2,refId:ID3)' },
  { id: 'C07', title: 'VCP 90 단일 대형 PlaceID', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:<ID1>' },
  { id: 'C08', title: 'VCP 90 다중 PlaceID', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:<ID1>,refId:<ID2>,refId:<ID3>' },
  { id: 'C09', title: 'VCP 90 다중 PlaceID + TripPlanOptions', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints + trip_plan_options (start 85 / arrival 40)' },
  { id: 'C10', title: 'VCP 90 좌표형 refId', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: refId:lat,lon,refId:lat,lon,refId:lat,lon' },
  { id: 'C11', title: 'VCP 90 RAW 좌표열 (세미콜론)', transport: 'VCP', endpoint: 'signed_command (field 90)', description: 'waypoints: lat,lon;lat,lon;lat,lon' },
  { id: 'C12', title: 'VCP 확장 필드 106/53', transport: 'VCP', endpoint: 'signed_command (field 106/53)', description: 'Go Proxy 비공식 GPS Destination 확장 명령' }
];

const MEMO_STORAGE_KEY = 'flowad.lab.navMatrix.memos.v1';

const apiBase = location.pathname.replace(/\/lab\/nav-matrix(?:\.html)?\/?$/, '');
const labEndpoint = `${apiBase}/api/lab/nav-matrix`;
const teslaEndpoint = path => `${apiBase}/api/tesla/${path}`;

const state = {
  csrf: '',
  authenticated: false,
  vehicleSelected: false,
  commandsGranted: false,
  locationGranted: false,
  proxyConfigured: false,
  googlePlacesConfigured: false,
  snapshot: null,
  runningCaseId: null,
  batchActive: false,
  stopRequested: false,
  results: new Map(),
  memos: loadMemos(),
  previewMode: 'markdown'
};

function loadMemos() {
  try {
    const raw = localStorage.getItem(MEMO_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveMemos() {
  try {
    localStorage.setItem(MEMO_STORAGE_KEY, JSON.stringify(state.memos));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function setStatus(text) {
  $('statusBar').textContent = text;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function badge(text, variant) {
  return el('span', `badge badge-${variant}`, text);
}

function getStopsFromInputs() {
  return [
    {
      label: DEFAULT_STOPS[0].label,
      lat: Number($('stop1Lat').value),
      lon: Number($('stop1Lon').value),
      placeId: $('stop1PlaceId').value.trim()
    },
    {
      label: DEFAULT_STOPS[1].label,
      lat: Number($('stop2Lat').value),
      lon: Number($('stop2Lon').value),
      placeId: $('stop2PlaceId').value.trim()
    },
    {
      label: DEFAULT_STOPS[2].label,
      lat: Number($('stop3Lat').value),
      lon: Number($('stop3Lon').value),
      placeId: $('stop3PlaceId').value.trim()
    }
  ];
}

function getOptionsFromInputs() {
  return {
    roadAddress: $('roadAddress').value.trim() || DEFAULT_ROAD_ADDRESS,
    tripPlanOptions: {
      destination_start_soe: Math.max(0, Math.min(100, Math.round(Number($('startSoe').value) || 0))),
      destination_arrival_soe: Math.max(0, Math.min(100, Math.round(Number($('arrivalSoe').value) || 0)))
    },
    c12FieldNumber: Number($('c12FieldNumber').value) === 53 ? 53 : 106
  };
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const code = data?.error || `HTTP_${response.status}`;
    const err = new Error(code);
    err.code = code;
    err.status = response.status;
    throw err;
  }
  return data;
}

async function labPost(payload) {
  return fetchJson(labEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': state.csrf
    },
    body: JSON.stringify(payload)
  });
}

async function teslaPost(path, body) {
  return fetchJson(teslaEndpoint(path), {
    method: 'POST',
    headers: {
      'X-CSRF-Token': state.csrf,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

function renderSnapshot() {
  const snap = state.snapshot;
  const proxyBadge = $('proxyBadge');
  proxyBadge.textContent = state.proxyConfigured ? 'VCP Proxy: 구성됨' : 'VCP Proxy: 미구성 (C07~C12 불가)';
  proxyBadge.className = `badge ${state.proxyConfigured ? 'badge-ok' : 'badge-warn'}`;

  $('btnResolvePlaces').hidden = !state.googlePlacesConfigured;

  if (!snap) {
    $('snapModel').textContent = '-';
    $('snapVin').textContent = state.authenticated ? '차량을 선택하면 스냅샷을 불러옵니다.' : 'Tesla 로그인 후 조회됩니다.';
    $('snapFirmware').textContent = '-';
    $('snapState').textContent = '차량 상태: -';
    $('snapVcp').textContent = '-';
    $('snapKeyPaired').textContent = '가상키 페어링: -';
    $('snapDestination').textContent = '-';
    $('snapCoords').textContent = 'active_route_latitude / longitude: -';
    $('snapMeta').textContent = '-';
    $('snapWarnings').hidden = true;
    return;
  }

  const yearPart = snap.modelYear ? `${snap.modelYear}년형` : '연식 미확인';
  const factoryPart = snap.factory ? ` · ${snap.factory}` : '';
  $('snapModel').textContent = `${snap.vehicleName} · ${snap.model} (${yearPart}${factoryPart})`;
  $('snapVin').textContent = `VIN: ${snap.maskedVin}`;
  $('snapFirmware').textContent = snap.firmwareVersion || '미확인';
  $('snapState').textContent = `차량 상태: ${snap.state}`;

  const vcpEl = $('snapVcp');
  if (snap.vcpRequired === true) {
    vcpEl.textContent = 'true (서명 프로토콜 필수)';
  } else if (snap.vcpRequired === false) {
    vcpEl.textContent = 'false (REST 허용 가능)';
  } else {
    vcpEl.textContent = '미확인 (fleet_status 응답 없음)';
  }
  $('snapKeyPaired').textContent = `가상키 페어링: ${snap.keyPaired === true ? 'paired (등록됨)' : snap.keyPaired === false ? 'unpaired (미등록)' : '미확인'}`;

  const ds = snap.driveState;
  if (ds) {
    $('snapDestination').textContent = ds.active_route_destination || '활성 경로 없음 (active_route_destination: null)';
    const latText = ds.active_route_latitude != null ? ds.active_route_latitude.toFixed(6) : 'null';
    const lonText = ds.active_route_longitude != null ? ds.active_route_longitude.toFixed(6) : 'null';
    $('snapCoords').textContent = `active_route_latitude: ${latText}  |  active_route_longitude: ${lonText}`;
    const metaParts = [];
    if (ds.active_route_miles_to_arrival != null) metaParts.push(`잔여거리 ${(ds.active_route_miles_to_arrival * 1.609344).toFixed(1)}km`);
    if (ds.active_route_minutes_to_arrival != null) metaParts.push(`예상소요 ${Math.round(ds.active_route_minutes_to_arrival)}분`);
    if (ds.shift_state) metaParts.push(`기어 ${ds.shift_state}`);
    metaParts.push(`조회시각 ${new Date(snap.capturedAt).toLocaleTimeString('ko-KR')}`);
    $('snapMeta').textContent = metaParts.join(' · ');
  } else {
    $('snapDestination').textContent = 'drive_state 조회 불가';
    $('snapCoords').textContent = `vehicle_data HTTP: ${snap.vehicleDataHttp ?? 'ERR'}`;
    $('snapMeta').textContent = `조회시각 ${new Date(snap.capturedAt).toLocaleTimeString('ko-KR')}`;
  }

  const warnings = [];
  if (snap.fleetStatusError) warnings.push(`fleet_status 오류: ${snap.fleetStatusError}`);
  if (snap.vehicleDataError) warnings.push(`vehicle_data 오류: ${snap.vehicleDataError}`);
  if (!state.commandsGranted) warnings.push('vehicle_cmds 권한이 없어 명령 전송이 차단됩니다.');
  if (!state.locationGranted) warnings.push('vehicle_location 권한이 없어 좌표 기반 drive_state가 제한될 수 있습니다.');
  $('snapWarnings').hidden = warnings.length === 0;
  $('snapWarnings').textContent = warnings.join(' / ');
}

function renderAuthPanel() {
  const ready = state.authenticated && state.vehicleSelected && state.commandsGranted;
  $('authPanel').hidden = ready;
  $('btnAuthorize').hidden = state.authenticated && state.commandsGranted && state.locationGranted;
  $('btnLoadVehicles').hidden = !state.authenticated;
  if (!state.authenticated) {
    $('authHint').textContent = '기존 Tesla OAuth 세션이 없습니다. 먼저 로그인한 뒤 차량을 선택하세요.';
  } else if (!state.vehicleSelected) {
    $('authHint').textContent = 'Tesla 계정은 연결되었으나 선택된 차량이 없습니다. 차량 목록을 조회해 선택하세요.';
  } else if (!state.commandsGranted) {
    $('authHint').textContent = '내비게이션 명령 실행을 위해 vehicle_cmds 권한을 다시 승인해야 합니다.';
  }
}

function renderHttpCell(res) {
  const wrap = el('div', 'cell-lines');
  if (!res) {
    wrap.append(badge('미실행', 'neutral'));
    return wrap;
  }
  const ok = res.httpStatus >= 200 && res.httpStatus < 300 && res.teslaResponse?.result === true;
  const httpText = res.httpStatus != null ? `HTTP ${res.httpStatus}` : 'HTTP ERR';
  const resultText = res.teslaResponse?.result === true ? ' · result:true' : res.teslaResponse?.result === false ? ' · result:false' : '';
  wrap.append(badge(`${httpText}${resultText}`, ok ? 'ok' : res.httpStatus === 200 ? 'warn' : 'err'));
  if (res.teslaResponse?.reason) wrap.append(el('div', 'cell-detail mono', `reason: ${res.teslaResponse.reason}`));
  if (res.teslaResponse?.error) wrap.append(el('div', 'cell-detail mono', `error: ${res.teslaResponse.error}`));
  if (res.steps && res.steps.length > 1) {
    const stepSummary = res.steps.map(st => `#${st.step} ${st.httpStatus ?? 'ERR'}(${st.result ?? '?'})`).join(' → ');
    wrap.append(el('div', 'cell-detail mono', stepSummary));
  }
  wrap.append(el('div', 'cell-detail', `${res.elapsedMs}ms`));
  return wrap;
}

function renderVcpCell(item, res) {
  const wrap = el('div', 'cell-lines');
  if (item.transport === 'REST') {
    wrap.append(badge('REST (VCP 미사용)', 'neutral'));
    return wrap;
  }
  if (!res) {
    wrap.append(badge('대기', 'neutral'));
    return wrap;
  }
  const v = res.vcpStatus;
  if (!v) {
    wrap.append(badge('VCP 정보 없음', 'warn'));
    return wrap;
  }
  const opOk = v.operationStatus === 'OPERATIONSTATUS_OK' && (!v.responseFault || v.responseFault === 0) && !v.error;
  const statusLabel = v.operationStatus || v.error || v.proxySupport;
  wrap.append(badge(statusLabel, opOk ? 'ok' : v.signedCommandAttempted ? 'warn' : 'err'));
  if (v.messageFault) wrap.append(el('div', 'cell-detail mono', `fault: ${v.messageFault} (${v.responseFault ?? 0})`));
  if (v.actionStatus) wrap.append(el('div', 'cell-detail mono', `action: ${v.actionStatus}${v.actionReason ? ` (${v.actionReason})` : ''}`));
  if (v.failureStage && v.error) wrap.append(el('div', 'cell-detail mono', `stage: ${v.failureStage} / ${v.error}`));
  if (v.commandBytes != null || v.responseBytes != null) {
    wrap.append(el('div', 'cell-detail mono', `tx ${v.commandBytes ?? '-'}B / rx ${v.responseBytes ?? '-'}B`));
  }
  return wrap;
}

function renderDriveCell(res) {
  const wrap = el('div', 'cell-lines');
  if (!res) {
    wrap.append(badge('미검증', 'neutral'));
    return wrap;
  }
  const rd = res.routeDetection;
  if (!rd) {
    wrap.append(badge('판독 없음', 'neutral'));
    return wrap;
  }
  if (rd.checkStatus !== 'CHECKED') {
    wrap.append(badge(`재조회 실패`, 'err'));
    wrap.append(el('div', 'cell-detail', rd.summary));
    return wrap;
  }
  if (rd.routeChanged) {
    wrap.append(badge('routeChanged: true', 'ok'));
  } else {
    wrap.append(badge('routeChanged: false', 'warn'));
  }
  if (rd.matchedStop) {
    wrap.append(badge(`목표 일치: ${rd.matchedStop}`, 'ok'));
  }
  wrap.append(el('div', 'cell-detail', rd.summary));
  return wrap;
}

function renderMatrix() {
  const tbody = $('matrixBody');
  const rows = [];
  const busy = state.runningCaseId !== null;
  const canExecute = state.authenticated && state.vehicleSelected && state.commandsGranted;

  let doneCount = 0;
  let changedCount = 0;

  for (const item of CASES) {
    const res = state.results.get(item.id);
    if (res) {
      doneCount++;
      if (res.routeDetection?.routeChanged) changedCount++;
    }

    const tr = document.createElement('tr');
    if (state.runningCaseId === item.id) tr.className = 'row-running';
    else if (res?.routeDetection?.routeChanged) tr.className = 'row-changed';

    // Col 1: Case info + payload preview
    const tdCase = document.createElement('td');
    const titleRow = el('div', 'case-title-row');
    titleRow.append(
      el('span', 'case-id', item.id),
      badge(item.transport, item.transport === 'VCP' ? 'vcp' : 'rest'),
      el('strong', '', item.title)
    );
    tdCase.append(titleRow, el('p', 'case-desc', item.description));
    if (res?.requestPayload) {
      const details = el('details', 'payload-details');
      details.append(el('summary', '', '전송 페이로드 보기'));
      details.append(el('pre', 'mono', JSON.stringify(res.requestPayload, null, 2)));
      tdCase.append(details);
    }

    // Col 2: Single-case execute button
    const tdAction = document.createElement('td');
    const btn = el('button', 'btn-row btn-secondary', state.runningCaseId === item.id ? '실행 중…' : '단건 실행');
    btn.type = 'button';
    btn.disabled = busy || !canExecute;
    btn.dataset.caseId = item.id;
    btn.addEventListener('click', () => runSingleCase(item.id));
    tdAction.append(btn);

    // Col 3: HTTP status
    const tdHttp = document.createElement('td');
    tdHttp.append(renderHttpCell(res));

    // Col 4: VCP internal status
    const tdVcp = document.createElement('td');
    tdVcp.append(renderVcpCell(item, res));

    // Col 5: drive_state auto-detection
    const tdDrive = document.createElement('td');
    tdDrive.append(renderDriveCell(res));

    // Col 6: In-car screen memo
    const tdMemo = document.createElement('td');
    const memo = el('textarea', 'memo-input');
    memo.placeholder = '실차 화면 관찰 메모 (예: 경유지 3개 표시 / 무반응)';
    memo.value = state.memos[item.id] ?? '';
    memo.setAttribute('aria-label', `${item.id} 실차 화면 메모`);
    memo.addEventListener('input', () => {
      state.memos[item.id] = memo.value;
      saveMemos();
      refreshReportPreview();
    });
    tdMemo.append(memo);

    tr.append(tdCase, tdAction, tdHttp, tdVcp, tdDrive, tdMemo);
    rows.push(tr);
  }

  tbody.replaceChildren(...rows);
  $('matrixProgress').textContent = `완료: ${doneCount} / ${CASES.length} · 경로 변경 감지(routeChanged: true): ${changedCount}건`;

  const hasUnverified = CASES.some(item => !state.results.has(item.id));
  $('btnRunUnverified').disabled = busy || !canExecute || !hasUnverified;
  $('btnStopBatch').hidden = !state.batchActive;
  $('btnRefreshSnapshot').disabled = busy || !state.authenticated || !state.vehicleSelected;
  $('btnClearResults').disabled = busy;
  refreshReportPreview();
}

function buildReportData() {
  return {
    generatedAt: new Date().toISOString(),
    route: '/lab/nav-matrix',
    vehicleSnapshot: state.snapshot,
    inputs: {
      stops: getStopsFromInputs(),
      ...getOptionsFromInputs()
    },
    results: CASES.map(item => {
      const res = state.results.get(item.id) ?? null;
      return {
        caseId: item.id,
        title: item.title,
        transport: item.transport,
        executed: !!res,
        httpStatus: res?.httpStatus ?? null,
        teslaResponse: res?.teslaResponse ?? null,
        vcpStatus: res?.vcpStatus ?? null,
        routeDetection: res?.routeDetection ?? null,
        steps: res?.steps ?? null,
        requestPayload: res?.requestPayload ?? null,
        elapsedMs: res?.elapsedMs ?? null,
        executedAt: res?.executedAt ?? null,
        screenMemo: (state.memos[item.id] ?? '').trim()
      };
    })
  };
}

function escapeMd(text) {
  return String(text ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function buildMarkdownReport() {
  const data = buildReportData();
  const s = data.vehicleSnapshot;
  const lines = [
    '# Tesla 내비게이션 API 매트릭스 실차 검증 리포트',
    '',
    `- 생성 시각: ${data.generatedAt}`,
    `- 차종/연식: ${s ? `${s.vehicleName} / ${s.model} / ${s.modelYear ?? '미확인'} (${s.factory ?? '미확인'})` : '미조회'}`,
    `- 펌웨어 버전: \`${s?.firmwareVersion ?? '미확인'}\``,
    `- \`vehicle_command_protocol_required\`: \`${s?.vcpRequired ?? '미확인'}\` (가상키 페어링: \`${s?.keyPaired ?? '미확인'}\`)`,
    `- 기준 좌표: 서울역(${data.inputs.stops[0].lat}, ${data.inputs.stops[0].lon}) → 김포공항(${data.inputs.stops[1].lat}, ${data.inputs.stops[1].lon}) → 인천국제공항(${data.inputs.stops[2].lat}, ${data.inputs.stops[2].lon})`,
    '',
    '| 케이스 | 전송 | HTTP 상태 | VCP 내부 상태 | drive_state 자동 감지 | 실차 화면 메모 |',
    '|---|---|---|---|---|---|'
  ];

  for (const row of data.results) {
    const httpCol = !row.executed
      ? '미실행'
      : `HTTP ${row.httpStatus ?? 'ERR'} (result:${row.teslaResponse?.result ?? '?'}${row.teslaResponse?.error ? `, ${row.teslaResponse.error}` : row.teslaResponse?.reason ? `, ${row.teslaResponse.reason}` : ''})`;
    const vcpCol = row.transport === 'REST'
      ? 'REST'
      : !row.executed
        ? '미실행'
        : `${row.vcpStatus?.operationStatus ?? row.vcpStatus?.error ?? '-'} / ${row.vcpStatus?.messageFault ?? '-'}${row.vcpStatus?.actionStatus ? ` / ${row.vcpStatus.actionStatus}` : ''}`;
    const driveCol = !row.executed
      ? '미검증'
      : `routeChanged:${row.routeDetection?.routeChanged ?? false} (${row.routeDetection?.summary ?? '-'})`;
    lines.push(
      `| ${row.caseId} ${escapeMd(row.title)} | ${row.transport} | ${escapeMd(httpCol)} | ${escapeMd(vcpCol)} | ${escapeMd(driveCol)} | ${escapeMd(row.screenMemo || '-')} |`
    );
  }

  return lines.join('\n');
}

function refreshReportPreview() {
  const output = $('reportOutput');
  if (!output) return;
  output.value = state.previewMode === 'json'
    ? JSON.stringify(buildReportData(), null, 2)
    : buildMarkdownReport();
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus(`${label} 리포트를 클립보드에 복사했습니다.`);
  } catch {
    $('reportDetails').open = true;
    $('reportOutput').value = text;
    $('reportOutput').select();
    setStatus(`클립보드 자동 복사가 차단되어 아래 미리보기 창에 ${label} 리포트를 열었습니다.`);
  }
}

async function runSingleCase(caseId) {
  if (state.runningCaseId) return;
  const stops = getStopsFromInputs();
  if (stops.some(s => !Number.isFinite(s.lat) || !Number.isFinite(s.lon))) {
    setStatus('좌표 값이 올바르지 않습니다. 위도/경도를 숫자로 입력하세요.');
    return;
  }
  const opts = getOptionsFromInputs();
  state.runningCaseId = caseId;
  renderMatrix();
  setStatus(`${caseId} 실행 중… (명령 전송 후 3초 대기 및 drive_state 자동 재조회)`);

  try {
    const res = await labPost({
      action: 'execute',
      caseId,
      stops,
      roadAddress: opts.roadAddress,
      tripPlanOptions: opts.tripPlanOptions,
      c12FieldNumber: opts.c12FieldNumber
    });
    state.results.set(caseId, res);
    if (res.routeDetection?.after && state.snapshot) {
      state.snapshot = {
        ...state.snapshot,
        driveState: res.routeDetection.after,
        capturedAt: res.executedAt
      };
      renderSnapshot();
    }
    const flag = res.routeDetection?.routeChanged ? '경로 변경 감지됨 (routeChanged: true)' : '경로 변화 없음 (routeChanged: false)';
    setStatus(`${caseId} 완료 · HTTP ${res.httpStatus ?? 'ERR'} · ${flag}`);
  } catch (err) {
    setStatus(`${caseId} 실행 오류: ${err.code || err.message}`);
  } finally {
    state.runningCaseId = null;
    renderMatrix();
  }
}

async function runUnverifiedSequentially() {
  if (state.batchActive || state.runningCaseId) return;
  const pending = CASES.filter(item => !state.results.has(item.id));
  if (!pending.length) {
    setStatus('미검증 케이스가 없습니다.');
    return;
  }
  state.batchActive = true;
  state.stopRequested = false;
  renderMatrix();

  for (let i = 0; i < pending.length; i++) {
    if (state.stopRequested) {
      setStatus(`순차 실행을 중지했습니다. (${i}/${pending.length} 완료)`);
      break;
    }
    await runSingleCase(pending[i].id);
  }

  const wasStopped = state.stopRequested;
  state.batchActive = false;
  state.stopRequested = false;
  renderMatrix();
  if (!wasStopped) {
    setStatus('미검증 케이스 순차 실행이 완료되었습니다.');
  }
}

async function refreshSnapshot() {
  setStatus('차량 환경 스냅샷(fleet_status + drive_state) 조회 중…');
  try {
    const data = await fetchJson(labEndpoint);
    state.authenticated = !!data.authenticated;
    state.vehicleSelected = !!data.vehicleSelected;
    state.commandsGranted = !!data.commandsGranted;
    state.locationGranted = !!data.locationGranted;
    state.proxyConfigured = !!data.proxyConfigured;
    state.googlePlacesConfigured = !!data.googlePlacesConfigured;
    state.snapshot = data.snapshot;
    renderAuthPanel();
    renderSnapshot();
    renderMatrix();
    setStatus(state.snapshot
      ? `스냅샷 갱신 완료 · ${state.snapshot.vehicleName} (${state.snapshot.firmwareVersion || '펌웨어 미확인'})`
      : 'Tesla 연결 및 차량 선택이 필요합니다.');
  } catch (err) {
    setStatus(`스냅샷 조회 실패: ${err.code || err.message}`);
  }
}

async function resolveDefaultPlaceIds() {
  setStatus('Google Places API로 서울역/김포공항/인천국제공항 Place ID 조회 중…');
  try {
    const data = await labPost({
      action: 'resolve_places',
      queries: ['서울역', '김포국제공항', '인천국제공항']
    });
    const ids = ['stop1PlaceId', 'stop2PlaceId', 'stop3PlaceId'];
    const lats = ['stop1Lat', 'stop2Lat', 'stop3Lat'];
    const lons = ['stop1Lon', 'stop2Lon', 'stop3Lon'];
    let updated = 0;
    (data.results || []).forEach((item, idx) => {
      if (item.ok && item.placeId && ids[idx]) {
        $(ids[idx]).value = item.placeId;
        if (item.location) {
          $(lats[idx]).value = Number(item.location.latitude).toFixed(6);
          $(lons[idx]).value = Number(item.location.longitude).toFixed(6);
        }
        updated++;
      }
    });
    setStatus(`Place ID 자동 조회 완료 (${updated}/3 갱신)`);
  } catch (err) {
    setStatus(`Place ID 자동 조회 실패: ${err.code || err.message}`);
  }
}

function resetDefaults() {
  $('stop1Lat').value = String(DEFAULT_STOPS[0].lat);
  $('stop1Lon').value = String(DEFAULT_STOPS[0].lon);
  $('stop1PlaceId').value = DEFAULT_STOPS[0].placeId;
  $('stop2Lat').value = String(DEFAULT_STOPS[1].lat);
  $('stop2Lon').value = String(DEFAULT_STOPS[1].lon);
  $('stop2PlaceId').value = DEFAULT_STOPS[1].placeId;
  $('stop3Lat').value = String(DEFAULT_STOPS[2].lat);
  $('stop3Lon').value = String(DEFAULT_STOPS[2].lon);
  $('stop3PlaceId').value = DEFAULT_STOPS[2].placeId;
  $('roadAddress').value = DEFAULT_ROAD_ADDRESS;
  $('startSoe').value = '85';
  $('arrivalSoe').value = '40';
  $('c12FieldNumber').value = '106';
  setStatus('기본 좌표(서울역 → 김포공항 → 인천국제공항)와 옵션을 복원했습니다.');
}

async function init() {
  renderMatrix();

  $('btnRefreshSnapshot').addEventListener('click', refreshSnapshot);
  $('btnResolvePlaces').addEventListener('click', resolveDefaultPlaceIds);
  $('btnResetDefaults').addEventListener('click', resetDefaults);
  $('btnRunUnverified').addEventListener('click', runUnverifiedSequentially);
  $('btnStopBatch').addEventListener('click', () => {
    state.stopRequested = true;
    setStatus('현재 진행 중인 케이스 완료 후 순차 실행을 중지합니다…');
  });
  $('btnCopyReportMd').addEventListener('click', () => {
    state.previewMode = 'markdown';
    refreshReportPreview();
    copyText(buildMarkdownReport(), 'Markdown');
  });
  $('btnCopyReportJson').addEventListener('click', () => {
    state.previewMode = 'json';
    refreshReportPreview();
    copyText(JSON.stringify(buildReportData(), null, 2), 'JSON');
  });
  $('btnPreviewMd').addEventListener('click', () => {
    state.previewMode = 'markdown';
    refreshReportPreview();
  });
  $('btnPreviewJson').addEventListener('click', () => {
    state.previewMode = 'json';
    refreshReportPreview();
  });
  $('btnClearResults').addEventListener('click', () => {
    state.results.clear();
    renderMatrix();
    setStatus('실행 결과를 초기화했습니다. (실차 화면 메모는 유지됩니다.)');
  });

  $('btnAuthorize').addEventListener('click', async () => {
    try {
      const res = await teslaPost('authorize?commands=true&location=true');
      if (res?.url) location.assign(res.url);
    } catch (err) {
      setStatus(`Tesla 권한 연결 오류: ${err.code || err.message}`);
    }
  });
  $('btnLoadVehicles').addEventListener('click', async () => {
    try {
      const list = await teslaPost('vehicles');
      const select = $('vehicleSelect');
      select.replaceChildren(...(list || []).map(v => new Option(`${v.name} (${v.state})`, v.id)));
      const hasList = (list || []).length > 0;
      $('vehicleSelectWrap').hidden = !hasList;
      $('btnSelectVehicle').hidden = !hasList;
      setStatus(hasList ? `차량 ${list.length}대를 불러왔습니다. 차량을 선택하세요.` : '접근 가능한 차량이 없습니다.');
    } catch (err) {
      setStatus(`차량 목록 조회 실패: ${err.code || err.message}`);
    }
  });
  $('btnSelectVehicle').addEventListener('click', async () => {
    const id = $('vehicleSelect').value;
    if (!id) return;
    try {
      await teslaPost('select', { id });
      await refreshSnapshot();
    } catch (err) {
      setStatus(`차량 선택 실패: ${err.code || err.message}`);
    }
  });

  try {
    const statusData = await fetchJson(teslaEndpoint('status'));
    state.csrf = statusData.csrf || '';
    state.authenticated = statusData.connection === 'CONNECTED';
    state.vehicleSelected = !!statusData.selectedVehicle;
    state.commandsGranted = !!statusData.commandsGranted;
    state.locationGranted = !!statusData.locationGranted;
    renderAuthPanel();
    if (state.authenticated) {
      await refreshSnapshot();
    } else {
      renderSnapshot();
      renderMatrix();
      setStatus('Tesla 로그인이 필요합니다. 위 버튼으로 기존 OAuth 연결 후 다시 시도하세요.');
    }
  } catch (err) {
    setStatus(`초기 상태 조회 실패: ${err.code || err.message}`);
  }
}

init();
