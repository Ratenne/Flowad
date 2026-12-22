import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../dist/lab/nav-matrix.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../dist/lab/nav-matrix.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../dist/lab/nav-matrix.css', import.meta.url), 'utf8');

assert.match(html, /href="\.\/nav-matrix\.css"/);
assert.match(html, /type="module" src="\.\/nav-matrix\.js"/);
assert.match(css, /\.matrix-table/);

class Element {
  constructor(tag = 'div') {
    this.tag = tag;
    this.children = [];
    this.options = [];
    this.dataset = {};
    this.listeners = {};
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.options = children; }
  addEventListener(event, handler) { this.listeners[event] = handler; }
  setAttribute() {}
  select() {}
}

const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => {
  const el = new Element();
  const valMatch = new RegExp(`id="${id}"[^>]*value="([^"]*)"`).exec(html);
  if (valMatch) el.value = valMatch[1];
  return [id, el];
}));
nodes.c12FieldNumber.value = '106';

const executedCases = [];
const copied = [];
const storage = new Map();

const fetch = async (url, init) => {
  if (url === '/flowad/api/tesla/status') {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        csrf: 'lab-csrf',
        connection: 'CONNECTED',
        selectedVehicle: true,
        commandsGranted: true,
        locationGranted: true
      })
    };
  }
  if (url === '/flowad/api/lab/nav-matrix' && (!init || !init.method || init.method === 'GET')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        authenticated: true,
        vehicleSelected: true,
        commandsGranted: true,
        locationGranted: true,
        proxyConfigured: true,
        googlePlacesConfigured: true,
        snapshot: {
          vehicleName: 'KR Model Y',
          model: 'Model Y (modely)',
          modelYear: 2025,
          factory: 'Shanghai (CN)',
          maskedVin: 'LRWYG••••••••1234',
          state: 'online',
          firmwareVersion: '2025.8.7',
          vcpRequired: true,
          keyPaired: true,
          fleetStatusHttp: 200,
          fleetStatusError: null,
          vehicleDataHttp: 200,
          vehicleDataError: null,
          driveState: {
            active_route_destination: null,
            active_route_latitude: null,
            active_route_longitude: null,
            shift_state: 'P',
            timestamp: Date.now()
          },
          capturedAt: '2026-12-22T12:00:00.000Z'
        }
      })
    };
  }
  if (url === '/flowad/api/lab/nav-matrix' && init?.method === 'POST') {
    assert.equal(init.headers['X-CSRF-Token'], 'lab-csrf');
    const body = JSON.parse(init.body);
    assert.equal(body.action, 'execute');
    executedCases.push(body);
    const isVcp = Number(body.caseId.slice(1)) >= 7;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        caseId: body.caseId,
        title: `Case ${body.caseId}`,
        transport: isVcp ? 'VCP' : 'REST',
        endpoint: isVcp ? 'signed_command' : '/command/navigation_gps_request',
        requestPayload: { sample: body.caseId },
        httpStatus: 200,
        teslaResponse: { result: true, reason: null, error: null },
        vcpStatus: isVcp ? {
          proxySupport: 'SUPPORTED',
          proxyBuild: 'flowad-vcp-1',
          signedCommandAttempted: true,
          failureStage: null,
          error: null,
          operationStatus: 'OPERATIONSTATUS_OK',
          messageFault: 'MESSAGEFAULT_ERROR_NONE',
          responseFault: 0,
          actionStatus: 'OPERATIONSTATUS_OK',
          actionReason: null,
          commandBytes: 42,
          responseBytes: 24
        } : null,
        steps: [],
        routeDetection: {
          routeChanged: body.caseId === 'C01' || body.caseId === 'C08',
          destinationChanged: body.caseId === 'C01' || body.caseId === 'C08',
          coordinatesChanged: body.caseId === 'C01' || body.caseId === 'C08',
          matchedStop: body.caseId === 'C01' ? 'STOP1' : null,
          before: null,
          after: { active_route_destination: '서울역', active_route_latitude: 37.554599, active_route_longitude: 126.971647 },
          summary: body.caseId === 'C01' ? '활성 경로 없음 → 서울역' : '변화 없음',
          checkStatus: 'CHECKED',
          checkError: null
        },
        elapsedMs: 3120,
        executedAt: '2026-12-22T12:00:05.000Z'
      })
    };
  }
  throw new Error(`Unexpected fetch: ${url}`);
};

const context = vm.createContext({
  location: { pathname: '/flowad/lab/nav-matrix', assign() {} },
  document: {
    getElementById: id => nodes[id],
    createElement: tag => new Element(tag)
  },
  navigator: { clipboard: { writeText: async text => copied.push(text) } },
  localStorage: {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v)
  },
  Option: class { constructor(label, value) { this.label = label; this.value = value; } },
  fetch
});

vm.runInContext(js, context);
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
await settle();

// Verify snapshot loaded
assert.match(nodes.snapModel.textContent, /KR Model Y/);
assert.match(nodes.snapModel.textContent, /2025년형/);
assert.equal(nodes.snapFirmware.textContent, '2025.8.7');
assert.match(nodes.snapVcp.textContent, /true/);
assert.equal(nodes.matrixBody.children.length, 12);

// Run single case C01
const c01Btn = nodes.matrixBody.children[0].children[1].children[0];
assert.equal(c01Btn.dataset.caseId, 'C01');
c01Btn.listeners.click();
await settle();
assert.equal(executedCases.length, 1);
assert.equal(executedCases[0].caseId, 'C01');

// Enter memo on C01
const c01Memo = nodes.matrixBody.children[0].children[5].children[0];
c01Memo.value = '서울역 단일 목적지 즉시 안내 시작';
c01Memo.listeners.input();

// Run remaining 11 unverified cases sequentially
nodes.btnRunUnverified.listeners.click();
await settle();
assert.equal(executedCases.length, 12);
assert.deepEqual(executedCases.map(c => c.caseId), ['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10', 'C11', 'C12']);
assert.match(nodes.matrixProgress.textContent, /완료: 12 \/ 12/);
assert.match(nodes.matrixProgress.textContent, /2건/);

// Copy Markdown and JSON reports
nodes.btnCopyReportMd.listeners.click();
await settle();
nodes.btnCopyReportJson.listeners.click();
await settle();
assert.equal(copied.length, 2);
assert.match(copied[0], /C01 REST GPS 단일 기준선/);
assert.match(copied[0], /서울역 단일 목적지 즉시 안내 시작/);
assert.match(copied[0], /OPERATIONSTATUS_OK/);
const parsedJson = JSON.parse(copied[1]);
assert.equal(parsedJson.results.length, 12);
assert.equal(parsedJson.results[0].screenMemo, '서울역 단일 목적지 즉시 안내 시작');

console.log('PASS: /lab/nav-matrix snapshot, 12-case execution, routeChanged detection, memo, and Markdown/JSON report copy.');
