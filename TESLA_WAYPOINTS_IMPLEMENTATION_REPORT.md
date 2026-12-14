# Tesla WAYPOINTS 1단계 조사 보고서

2026-12-14 · 완료 범위는 최신 소스 및 배포 확인, 공개 프로토콜 검증, 시험 가능성 판정이다. 조사 기준은 작업 브랜치 `codex/waypoints-vcp-trial`의 `ce72961ebc1b669bce8273728002a5bb60218556`와 원격 `main`의 `c1d4cb62936d1ea91d24db4a881b0a6a40c7c186`다.

## 저장소 대조

`git ls-remote --heads origin` 및 fetch로 원격 tip을 확인했다. 시험 작업 브랜치는 main보다 1커밋 앞선다. 해당 커밋에서 UI·Worker의 3개 VCP 비교 케이스와 Proxy·Python 직렬화 지원이 추가됐다. `waypoints-vcp-diagnostics`(`4649876`), `waypoints-python`(`2ac2f09`), `waypoints-repeat`(`508a419`)는 main과 각각 1·2·3개의 고유 커밋이 있는 별도 비교 브랜치다. `tesla-hosted-simulator`(`f9b43f2`), `tesla-live-validation`(`ffeba1c`), `tesla-multi-navigation`(`b4b92ec`), `fix/tesla-session-persistence`(`8252bf8`)의 tip은 main 조상이다. [Flowad 브랜치 목록](https://github.com/Ratenne/Flowad/branches) · [시험 브랜치와 main 비교](https://github.com/Ratenne/Flowad/compare/main...codex/waypoints-vcp-trial)

| 범위 | 기존 구현 및 재사용 지점 |
| --- | --- |
| 시험 화면·Worker 라우팅 | `dist/tesla-waypoints-trial.*`와 Worker `index.ts`, `tesla-waypoints-trial.ts`가 WAYPOINTS_TRIAL을 구성한다. WAYPOINTS 운영 composer는 별도 라우트에서 공통 코드 일부를 사용한다. 시험에는 검색·검증·선택 순서·선택적 OSRM 도로 확인·Dry Run·확인·전송·화면 관찰·초기화 및 JSON 복사가 있다. 시험 플래그와 접근 코드, 로그인·CSRF와 선택 차량, 전송 플래그를 사용한다. |
| 기존 전송 | 추천 코스는 `tesla-multi.ts`의 Navigation Ticket과 장소 매핑을 거쳐 WAYPOINTS를 생성한다. `tesla-navigation.ts`는 전략·명령 상태 계약을 갖는다. GPS는 선택 좌표에 대한 기존 `navigation_gps_request` 사용자 경로와 과거 순차 실험 기록이 있다. 운영 WAYPOINTS에서 실패 시 GPS로 자동 전환하지 않는다. |
| OAuth·차량 조회 | `tesla.ts`, `tesla-client.ts`가 OAuth state와 콜백, 암호화 D1 세션, 회전 refresh 토큰을 다룬다. 토큰 교환 재시도와 명령 전송은 독립이다. Fleet 직접 호출로 차량 목록·상세·배터리·위치를 조회하며 화면에는 임시 차량 ID를 전달한다. 현재 시험 send의 사전 차량 조회는 `state=online` 검사다. |
| Worker → Proxy → Tesla | `tesla-waypoints-proxy.ts`가 capability와 Worker–Proxy 인증, `deploy/tesla-waypoints-proxy`가 엄격한 본문 파싱, HMAC·nonce·인스턴스 검사, 가상 키 서명, 고정 Fleet origin에 연결을 맡는다. 한 커넥터의 두 번째 Action을 차단하고 기존 시험은 시도 상태를 먼저 저장한다. 여러 세션이 같은 차량을 대상으로 할 때도 적용되는 실험 전용 잠금은 후속 작업이다. API 수락과 사용자 화면 기록은 기존부터 분리된다. |
| Python·시뮬레이터 | `simulator_python.py`, SDK lock 파일과 `test_waypoints_vcp.py`가 Python 비교 경로를 제공한다. 프로파일은 `1.24.0@6.3.0@7.36.2`, `1.25.0@6.3.2@7.36.2`다. Go Custom·Go reference·Python 및 가상 Fleet·OAuth를 쓰는 Worker 시험 환경이 있다. 별도 환경·D1, 가상 식별자·토큰, 로컬 Docker 내부 네트워크와 호스팅 gateway로 실차 경로와 격리한다. 기존 시나리오에는 HTTP 401/403/429/500/503, timeout, 인증/Protobuf/응답 손실과 토큰 갱신 변형이 있다. |
| D1 | `workers/migrations/0001_auth.sql`의 sessions와 OAuth state를 사용한다. 현재 시험 결과는 세션의 현 회차 및 `USER_REPORTED` 관찰로 유지한다. 마이그레이션 0001–0007과 별도 simulator-auth 마이그레이션에 Tesla 실험 이력 전용 테이블은 없다. 운영 D1 마이그레이션 상태 조회는 적용 대기 없음으로 반환했다. |
| 구성·CI | `workers/wrangler.jsonc`, 로컬·시뮬레이터 별도 Wrangler 설정과 Go/Worker가 공유하는 `config/{live,simulator,schema}.json`을 참조한다. 기존 Worker 배포 엔트리는 `workers/package.json`의 Wrangler 스크립트이고, Custom Proxy는 Render Blueprint/Dockerfile 구성을 사용한다. `tesla-simulator-test.yml`은 PR/수동 실행에서 Worker·Go·격리 Compose·통합 회귀를 수행한다. 검토한 GitHub Actions에는 운영 Worker/Proxy 자동 배포 단계가 없다. `cloudflare/`의 별도 구성과 Spring/Pleos는 이번 활성 경로의 변경 대상에서 제외했다. |

## 실제 배포와 접근

- Cloudflare 운영 Worker의 100% 활성 버전은 `02bfe059-d97e-48d2-af47-79015d405332`였다. 배포 메타데이터는 Git SHA를 제공하지 않았다. 운영 시험 JavaScript 공개 응답의 SHA-256은 `66b3c3a6ea55949582a60db136faebdf61c57361a667953e15f57de13f26adf0`으로 `ce72961` 파일과 일치했고 main 파일과는 달랐다. 이는 그 정적 자산의 증거다. 공개 Tesla 상태 GET은 시험 화면 활성 및 OAuth 미연결을 반환했다. [운영 시험 화면](https://ravirgo.com/flowad/tesla-waypoints-trial)
- 운영 Worker의 활성 `TESLA_WAYPOINTS_PROXY_URL`은 `https://flowad-waypoints-proxy.onrender.com`이다. Render 관리 조회에서 서비스 연결 브랜치는 `main`, 현재 live 커밋은 **`ce72961ebc1b669bce8273728002a5bb60218556`**으로 확인했다. 해당 커밋의 Dockerfile은 이 소스에서 Go 바이너리를 빌드하고, `go.mod`의 실제 의존성은 PR #443 포크 `281b3a70caaef258e2f7dfe0136a2a192b8cb017`, 빌드 식별 설정은 `flowad-vcp-1`이다. `/healthz`와 `/readyz`는 모두 HTTP 200이었다. 이 식별 정보는 배포 커밋과 빌드 설정에 근거하며, 인증된 capability 응답과 런타임 바이너리 SHA는 별도 미검증이다. [Proxy 상태](https://flowad-waypoints-proxy.onrender.com/readyz) · [빌드 소스](https://github.com/Ratenne/Flowad/blob/ce72961ebc1b669bce8273728002a5bb60218556/deploy/tesla-waypoints-proxy/go.mod)
- Render 관리 API의 다른 live 커밋은 Python `ce72961`, Go reference `c1d4cb6`, hosted simulator `f8353dd`였다. 시뮬레이터 서비스 연결 브랜치 `codex/tesla-hosted-simulator`의 최신 `f9b43f2`와 현재 시뮬레이터 live 커밋은 다르다. 활성 운영 Worker 버전에서 별도 Python/reference URL 평문 바인딩은 확인되지 않았으므로 두 서비스가 현재 Worker의 라이브 비교 메뉴에 연결돼 있다고 판단하지 않는다. 호스팅 시뮬레이터 gateway의 무인증 루트 응답은 403이었고, 이번에는 승인된 세션의 통합 경로를 실행하지 않았다.
- Git 리모트 소스 읽기, Render 관리 읽기, Cloudflare Worker/D1 메타데이터 읽기는 가능했다. `gh` CLI는 미로그인 상태였으나 Git fetch와 공개 GitHub 조회는 성공했다. Cloudflare 로그인 토큰은 Worker/D1 쓰기 스코프를 표시한다. GitHub 쓰기와 Render 배포 역할은 이번 단계에서 실행하거나 검증하지 않았다. 차량 계정에 연결되지 않아 두 실차의 차량 데이터 조회 및 인증된 실차 시험은 보류 상태다.

## 검증 결과

| 확인 항목 | 결과 |
| --- | --- |
| Worker `npm test -- --reporter=dot` | 18개 파일, 307개 통과. Worker 단위·목 테스트 기준 |
| `node scripts/test-tesla-waypoints-trial.mjs`, `node scripts/test-tesla-multi.mjs` | 통과. 기존 순서, Dry Run, 승인, 단일 보내기 흐름 및 화면/명령 상태 분리 |
| Proxy `go test -count=1 ./...` | 통과. 요청 파서, 인증·재생 검사, 1 Action, 가상 Fleet 및 독립 VCP 검증기 포함 |
| Worker bundle 및 Go 빌드 | Wrangler `deploy --dry-run` 성공, 1,477.13 KiB / gzip 293.00 KiB. Proxy `go build -mod=readonly` 성공. 빌드 출력은 임시 경로 사용 |
| 이번 범위 밖에 남은 검증 | 인증된 원격 Dry Run, 전체 Docker Compose, Python SDK 교차 실행, 두 실차 조회와 명령 및 화면 검증. Wrangler Dry Run은 Worker 패키징 검증이다. |

이번 변경은 [프로토콜 조사](TESLA_WAYPOINTS_PROTOCOL_RESEARCH.md), [테스트 매트릭스](TESLA_WAYPOINTS_TEST_MATRIX.md), [실차 가이드](TESLA_WAYPOINTS_REAL_VEHICLE_GUIDE.md), 이 보고서의 신규 Markdown 네 파일이다. DB 마이그레이션과 환경 변수 추가, 운영 변경 및 신규 배포는 1단계 범위 밖이다.

## 2단계 진행안

1. **시험 라우트에만 고정 케이스를 추가한다.** 기존 케이스와 Google Places 증거·일회성 승인·capability 확인을 재사용해 T-01, T-02A–D, T-03A/B, T-04A–D의 요청 형식을 먼저 만든다. T-02B/D는 하나의 옵션 쌍 `80/50`을 비교용으로 사용한다. T-03A의 고정 좌표는 유효한 장소 조회 결과에서 생성한다. 문자열 형식별 검사와 길이 제한을 시험 전용 경계에 둔다. 기존 `/flowad` 추천, OSRM, GPS 및 운영 WAYPOINTS 전송에는 변경을 가하지 않는다.
2. **T-05B–D의 별도 REST 어댑터를 검증한다.** URL은 검증된 장소 증거로 만들고 테스트에서 중복 인코딩, 순서, Place ID 수 일치를 검사한다. 명령 allowlist에 시험 전용 `navigation_request` 경로를 둔다. 공식 Go 프록시의 REST 분류와 대상 조건에 맞추고, 비호환이나 불명확한 상황에서는 전송을 차단한다. VCP 요구 케이스를 REST로 우회하거나 명령 실패 뒤 다른 방식으로 자동 재전송하지 않는다.
3. **SDK 경계에서 내비 응답을 구조화한다.** 기존 SDK의 세션·Flowad 1 Action 정책과 수신 처리 로직을 활용한다. `CarServer.Response.actionStatus` 및 외부 `MessageStatus`를 서로 다른 필드로 노출한다. 필요하면 SDK에 좁은 범위의 결과 반환 변경을 작성하고 Flowad 전용 진단 및 JSON 표현은 Custom Proxy에 둔다. Base64 오류, 외부 Protobuf 오류, 암호화 응답 인증 실패, 유효한 평문, 내부 상태 누락 및 거절을 fixture로 검증한다. `result:true`와 사전 getter의 0만으로 응답 서명 검증이나 차량 화면 성공을 표시하지 않는다.
4. **회차 저장과 실차 전송을 한 번으로 제한한다.** 기존 시험 plan ID와 승인을 재사용하고, 실험 전용 D1 회차 레코드와 차량별 동시 실행 제어를 추가한다. 동일 실행 ID는 원자적으로 1회만 점유하고 송신 전에 상태를 내구성 있게 저장한다. 불확실한 송신은 자동 재시도 없이 기록하고 화면 검증 후 별도 회차로 진행한다. Worker 호출, Proxy 호출, VCP 세션 요청, Fleet Action을 분리해 센다. HMAC 기반 차량 식별자 또는 마스킹으로 이력을 연결하고, 저장·내보내기 필드에서 토큰·전체 VIN·키를 제외한다.
5. **최소 UI와 검증을 연결한다.** Dry Run·전송 전 차량/케이스/경유지 확인·화면 결과 입력·저장·JSON 다운로드를 최소 산출물로 잡는다. Dry Run에서 정확한 JSON과 unsigned Action 바이트 또는 정확한 직렬화 실패를 보여주고 네트워크 차량 전송은 0인지 검증한다. 새 매트릭스는 Worker→Proxy→격리 시뮬레이터, D1 저장, 기존 운영 회귀로 확인한다. 권한을 확인한 뒤 기존 파이프라인으로 배포하고 배포 후 검증은 Dry Run과 시뮬레이터까지 수행한다. 한국 실차 판정은 사용자 직접 실행과 기록으로 진행한다.
6. **후순위**는 Custom Payload, 이력 필터, CSV, 확장 시나리오, T-07/T-08이다. T-05A/E와 T-06 비교는 최소 기능 이후 차량별 지원 근거에 따라 추가한다. T-07/08에 대해서는 새로운 출처 및 대상 실차 지원 근거가 확보될 때까지 실차 송신 경로를 열지 않는다.

남은 주요 불확실성은 한국 차량의 Place ID·URL 파싱, 옵션 의미와 경계값, 현재 Proxy의 인증된 capability와 전체 VCP 상태 노출, 두 차량별 펌웨어와 VCP·보안 상태다. 현 증거로 최종 판정은 유보다.

## 2단계 최소 구현과 배포 승인 자료

이 변경은 로컬 작업 트리에만 있다. 운영 Worker·Render Proxy·D1 배포 및 실차 차량 명령은 실행하지 않았다. 기존 1단계 조사 결과와 실제 실차 판정은 위와 같다.

| 변경 | 구현 및 영향 |
| --- | --- |
| 시험 페이지 | `/tesla-waypoints-trial`에 T-01, T-02A–D, T-03A/B, T-04A–D, T-05B–D 14개를 추가했다. 기존 장소 선택·정렬과 세 가지 레거시 시험을 재사용한다. 서울역·인천국제공항·광명역 버튼은 실제 Google Places 검색을 시작한다. T-05의 두 경유지와 최종 목적지는 순서대로 전달한다. 출발지 생략은 Google Maps가 열리는 환경에서 출발지를 정하게 하는 이번 구현 선택이다. Tesla의 실제 URL 해석은 미확인이다. |
| Worker와 Custom Proxy | 기존 Proxy URL·요청 본문·응답 필드는 유지했다. 새 경로는 HMAC 서명 capability `/capabilities/waypoints-matrix`, VIN 및 Tesla 토큰을 전달하지 않는 인증된 `/preview/waypoints-matrix`, 기존 명령 본문의 선택 필드 `test_case`다. 구버전 Proxy의 matrix capability가 없으면 VCP 실차 전송은 잠긴다. 기존 요청에는 기존 SDK helper를 사용한다. 새 VCP 요청은 Dry Run과 동일한 unsigned Action을 SDK로 전송하고, SDK 수신 처리 후 내부 `CarServer.Response.actionStatus` 및 외부 envelope 상태를 추가 진단 필드에 분리한다. |
| Dry Run 및 공유 URL | VCP Dry Run은 capability 응답, SDK 버전, Protobuf Hex와 바이트 수를 확인한다. T-05B–D는 시험 전용 `navigation_request` REST 어댑터이며 Dry Run에서 URL·JSON 구성만 검증한다. B/D는 최신 장소명 조회를 사용한다. 운영 GPS 어댑터와 추천 코스 WAYPOINTS 호출은 기존 경로를 사용한다. |
| 전송 승인 및 중복 방지 | matrix 전송은 기존 시험 접근 및 전송 설정에 더해 `TESLA_WAYPOINTS_MATRIX_SEND_ENABLED=true`를 요구한다. 새 플래그 미설정 시 Dry Run만 동작한다. UI에 차량명·케이스·명령·장소 순서와 별도 확인을 표시한다. D1이 동일 실행 ID의 두 번째 점유와 실행 중 같은 차량의 다른 matrix 회차를 차단한다. Proxy의 1 Action 가드를 유지한다. Worker 측 전송 시도와 Proxy의 실제 서명 Action 수를 구분한다. 시간 초과 등 불명확한 응답은 자동 재전송 없이 기록한다. 크래시 복구용 차량 잠금은 최대 120초이며, 도달 여부가 불명확한 회차는 같은 실행 ID로 다시 전송할 수 없다. |
| 결과 저장 및 JSON | 새 D1 마이그레이션 [0008](workers/migrations/0008_tesla_waypoints_runs.sql)은 `tesla_waypoints_runs`만 추가한다. 회차별 요청, 진단, 결과 및 화면 관찰을 암호화하고 현재 로그인 세션으로 소유권을 확인한다. 저장된 결과의 JSON을 다운로드하며 내보내기에는 마스킹 차량 식별자만 포함한다. 회차 초기화 후에도 DB 레코드는 유지된다. 별도 이력 UI, 삭제·보관 작업, CSV는 이번 범위 밖이다. |

수정 경로는 `workers/src/tesla-*.ts`의 해당 시험·클라이언트·프록시 설정, `workers/src/types.ts`, `dist/tesla-waypoints-trial.{html,js}`, `deploy/tesla-waypoints-proxy/{main,formats,vcp}.go` 및 관련 테스트다. 새 런타임 파일은 [매트릭스 및 회차 저장](workers/src/tesla-waypoints-matrix.ts)과 위 D1 마이그레이션이다. 다른 변경 범위로는 기존 세션의 새 시험 계획 판별 값 `WAYPOINTS_MATRIX`가 추가된다. 기존 Worker는 이 값을 legacy WAYPOINTS 요청으로 처리할 수 없다.

### 배포 전후 검증과 롤백

- 전체 Worker 테스트는 최종 재실행에서 18개 파일·324개 통과했다. 그 전 1회는 범위 밖 `batch-routing`의 두 요청이 초 경계를 넘어 선택 토큰 만료 시각이 달라 실패했다. 이후 재실행에서 통과했으며 라우팅 코드는 수정하지 않았다.
- Worker 타입 검사와 lint, 기존 GPS·WAYPOINTS 및 새 확인/다운로드 UI 스크립트, Go race 테스트 및 빌드, Wrangler 로컬 번들 Dry Run을 실행했다. Go 가상 Fleet 검증에서 실제 SDK의 인증된 암호화 응답과 두 번째 Action 방지를 확인했다. 이 결과는 운영 Tesla 응답이나 한국 실차 화면 동작을 의미하지 않는다.
- 승인 이후 적용 순서는 D1의 추가 마이그레이션, 하위 호환 Proxy, Worker다. 배포 직후 matrix 실차 플래그는 꺼진 상태로 둔다. 기존 방식의 운영 GPS·WAYPOINTS payload 및 capability 호환성을 확인하고, 새 경로는 인증된 원격 Dry Run까지만 확인한다.
- 문제가 발생하면 우선 새 시험 경로를 비활성화한다. Cloudflare는 현재 확인한 활성 Worker 버전 **`02bfe059-d97e-48d2-af47-79015d405332`**로 되돌리고, Render는 현재 확인한 live 배포 **`dep-dcdu25nf3r2c73eis47g`**, 소스 **`ce72961ebc1b669bce8273728002a5bb60218556`**로 되돌린다. Worker 롤백을 먼저 하면 새 경로 호출을 먼저 멈출 수 있다. 신규 D1 테이블의 데이터는 보존한다. 기존 프로덕션 전송 설정과 키에는 롤백 사유만으로 변경을 가하지 않는다.
- 기존 인증 capability 및 원격 Dry Run은 현재 운영 페이지에서 레거시 비교 케이스로 점검할 수 있다. 새 matrix capability의 원격 확인은 새 빌드가 승인된 환경에 배포된 뒤 가능하다. 어느 경우에도 토큰·개인 키·접근 코드를 채팅, 명령 인자 또는 로그로 전달할 필요가 없다.

### 원격 Dry Run에서 차량 소유자가 할 일

1. 승인된 HTTPS 시험 URL에서 Tesla 연결이 만료됐다면 브라우저에서 직접 로그인하고 내비 권한에 동의한 뒤 차량을 선택한다.
2. 시험 접근 코드를 페이지의 비밀번호 입력란에 입력한다. 테스트 대상은 공개 장소만 선택한다.
3. 현 운영 버전을 먼저 확인하려면 기존 `CASE_1_LANDMARK_SINGLE`에서 Google Places로 확인한 ID를 사용해 **Dry Run**을 누른다. 승인된 새 빌드에서는 동일 차량에서 T-02C와 T-02D를 동일한 장소 순서로 실행해 옵션 부재·포함을 비교하고, T-05D에서 URL과 순서를 확인한다.
4. VCP Dry Run에서 프록시 지원 확인, Proxy·SDK 식별자, Action Hex·크기 및 실제 명령 시도 **0회**를 확인한다. 새 빌드에서는 JSON을 다운로드한다. 문제가 있으면 오류 코드와 케이스 ID만 공유한다. 이번 원격 확인에는 **실제 차량 전송** 버튼을 사용하지 않는다.

### 승인 조건 사전 확인

- `batch-routing` 비교의 두 호출에 각각 1초 차이를 강제하자 기존과 같은 `selectionExpiresAt` 1초 차이와 서명값 차이가 재현됐다. 같은 발급 시각을 사용하도록 비교 테스트의 `Date.now()`만 고정했다. 운영 만료 계산·서명·검증 코드는 변경하지 않았다. 전체 Worker CI 324개, 프런트엔드 회귀 스크립트, Go race 및 빌드를 통과했다.
- `0008`을 로컬 SQLite의 0001–0007 스키마에 적용해 기존 스키마 객체 41개와 그 정의가 그대로임을 확인했다. 추가 객체는 시험 테이블과 해당 테이블의 인덱스 각 하나이며 무결성 검사도 통과했다.
- 운영 Worker에 없는 시뮬레이터 gateway origin 두 바인딩은 이번 릴리스에도 추가하지 않는다. 릴리스 시 활성 설정을 비교하고 해당 두 키만 배포용 설정에서 제외한다. matrix 전송 플래그는 명시적으로 `false`를 배포한다.
