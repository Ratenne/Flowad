# Flowad Tesla Simulator

시뮬레이터는 Flowad의 Tesla 연동과 WAYPOINTS 전송을 실제 차량 없이 시험한다. Worker가 가상 OAuth 토큰을 발급받아 별도 D1에 암호화해 저장한다. 같은 Go 서비스의 별도 프로세스가 Custom Go와 두 Reference 어댑터를 실행한다. 세 어댑터 모두 하나의 가상 Fleet 서버에 연결된다. 가상 Fleet 서버는 페어링된 공개키에 대해서만 세션을 열고, 실제 Protobuf를 디코딩해 HMAC을 검증한 뒤 내비게이션 상태를 갱신한다.

## 로컬 실행

Node.js 24 이상과 Docker Compose v2.23.1 이상이 필요하다. 저장소 루트에서 실행한다. Compose 실행 서비스는 내부 네트워크에만 붙는다. 호스트의 루프백 포트를 여는 Nginx가 Worker의 HTTP 요청만 전달한다.

```sh
node scripts/setup-tesla-simulator.mjs
docker compose --env-file .tesla-simulator-local/settings.env -f deploy/tesla-simulator/compose.yaml up -d --build
node scripts/test-tesla-simulator.mjs
```

Docker CLI 플러그인 대신 별도 바이너리를 사용하는 환경에서는 `docker-compose`로 같은 인수를 전달한다. 접속 주소는 [로컬 시뮬레이터](http://localhost:8787/flowad/tesla-simulator/)다. 로컬에서 생성된 `.tesla-simulator-local/settings.env`의 `TESLA_SIMULATOR_ACCESS_CODE`를 입력한다. 실행 과정은 인증정보를 표준 출력에 표시하지 않는다. 기존 파일을 덮어쓰지 않으므로 재실행 시에는 기존 파일을 재사용하거나 스크립트에 새 디렉터리 경로를 전달한다.

로컬 HTTP는 호스트 루프백과 격리된 Docker 네트워크에서 사용한다. 운영 Worker는 HTTPS를 사용하고 Simulator 세션 쿠키에 `Secure`를 적용한다. 프로세스 정지는 다음 명령으로 수행한다. D1 볼륨까지 삭제할 때만 `-v`를 붙인다.

```sh
docker compose --env-file .tesla-simulator-local/settings.env -f deploy/tesla-simulator/compose.yaml down
```

## 환경과 로딩 순서

정식 설정의 위치는 [프록시의 config 디렉터리](deploy/tesla-waypoints-proxy/config/)다. Render 빌드 컨텍스트의 기존 루트인 `deploy/tesla-waypoints-proxy` 안에 두어 Go는 `go:embed`로, Worker는 번들러의 JSON import로 같은 파일을 사용한다. [스키마](deploy/tesla-waypoints-proxy/config/schema.json)는 필드와 자료형을 정의한다. Python은 시뮬레이터 프로세스가 전달한 승인된 Fleet origin, 요청 제한 시간, SDK 버전을 이용한다.

1. Worker의 요청 경로가 환경을 결정한다. `/flowad/api/tesla-simulator/*`는 Simulator 라우터로 들어가고 기존 `/flowad/api/tesla/*`는 LIVE를 사용한다. Go는 시작 시 `TESLA_ENVIRONMENT`를 한 번 읽는다. 기존 Render 프로세스에서 변수가 아예 없으면 기존 LIVE 설정으로 시작한다. 명시된 값이 비어 있거나 유효하지 않으면 시작을 차단한다.
2. 해당 JSON의 Fleet, OAuth, Proxy, 허용 origin, 빌드·SDK·타임아웃을 읽는다. 기존 LIVE Worker 변수는 등록된 Callback과 프록시 주소를 결정한다. SIMULATOR 변수는 인증과 Upstream 구성을 별도로 정한다. SIMULATOR Callback 문맥은 같은 Worker의 페이지 주소로 정하고 브라우저 리디렉션 없이 가상 코드 교환에 사용한다.
3. LIVE의 기존 공개키 지문 변수와 SIMULATOR의 전용 지문 변수가 Go 프로세스에서 JSON 기본값보다 우선한다. SIMULATOR Worker의 지문 변수를 설정하면 Capability HMAC에 포함된 실제 지문과 일치해야 한다. Compose는 지문 검증을 활성화한다.
4. 필요한 비밀값, 별도 D1 마커, TLS 또는 origin 조건이 맞지 않으면 동작을 차단한다. D1, 토큰, 프록시 키가 누락된 시뮬레이터에서 LIVE 세션으로 전환하지 않는다.

| 설정 | LIVE | SIMULATOR |
| --- | --- | --- |
| Fleet과 OAuth | Tesla 북미·아태 Fleet와 Tesla OAuth | 격리 Fleet 서비스와 가상 코드·토큰 |
| OAuth audience | LIVE Fleet origin | `flowad-tesla-simulator` |
| OAuth redirect URI | 기존 `TESLA_REDIRECT_URI` | 해당 시뮬레이터 페이지 |
| 일반 명령 프록시 | 기존 `TESLA_COMMAND_PROXY_URL` 또는 LIVE Fleet | 가상 Fleet REST |
| WAYPOINTS 프록시 | 기존 `TESLA_WAYPOINTS_PROXY_URL` | Custom Go, Tesla HTTP Reference, Maps2Tesla Python 각각의 프로세스 |
| Custom Go 빌드 | `flowad-vcp-1` | `flowad-vcp-1`과 서명된 SIMULATOR 식별자 |
| SDK | `281b3a70caaef258e2f7dfe0136a2a192b8cb017` | Go 동일 커밋, Python `1.25.0@6.3.2@7.36.2` |
| 타임아웃 | Capability 6.5초, 명령 26초, Fleet 10초, 토큰 5초 | 동일 기본값 |
| Go VCP와 TLS | HTTP 9초, 전체 명령 22초, TLS 핸드셰이크 4초 | 동일 기본값 |
| 환경 정책 | `allowRealVehicleCommands=true`, `allowTeslaUpstream=true`, `simulatorEnabled=false` | `false`, `false`, `true` |

하드코딩에서 제거한 값은 Worker의 Fleet origin·OAuth 주소·OAuth audience·토큰/Fleet 타임아웃, Worker의 WAYPOINTS 프록시 빌드·SDK 커밋·Capability/명령 타임아웃, Go의 Fleet origin·Go VCP/TLS 타임아웃·Capability 빌드/SDK 값이다. 명령명, Protobuf 메시지, HMAC 형식, Nonce 및 Timestamp 검증 규칙은 프로토콜 코드에 있다. Go의 실제 SDK 버전은 여전히 `go.mod`와 `go.sum`이 고정한다.

## 바인딩과 변수

| 런타임 | 종류 | 이름 |
| --- | --- | --- |
| LIVE Worker | 기존 변수 | `TESLA_CLIENT_ID`, `TESLA_REDIRECT_URI`, `TESLA_COMMAND_PROXY_URL`, `TESLA_WAYPOINTS_PROXY_URL`, `TESLA_WAYPOINTS_PROXY_ENABLED` |
| LIVE Worker | 기존 Secrets | `TESLA_CLIENT_SECRET`, `TESLA_WAYPOINTS_PROXY_AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, `NAVIGATION_TICKET_SECRET` |
| LIVE Go | 기존 변수와 Secret Files | `TESLA_VCP_KEY_FILE`, `TESLA_VCP_PUBLIC_KEY_SHA256`, `TESLA_WAYPOINTS_PROXY_AUTH_SECRET` |
| SIMULATOR Worker | D1 | `TESLA_SIMULATOR_DB`와 `workers/simulator-migrations` |
| SIMULATOR Worker | 변수 | `TESLA_SIMULATOR_ENABLED`, `TESLA_SIMULATOR_FLEET_ORIGIN`, `TESLA_SIMULATOR_PROXY_ORIGIN`, `TESLA_SIMULATOR_REFERENCE_ORIGIN`, `TESLA_SIMULATOR_PYTHON_ORIGIN`, `TESLA_SIMULATOR_ALLOWED_ORIGINS`, `TESLA_SIMULATOR_PUBLIC_KEY_SHA256` |
| SIMULATOR Worker | Secrets | `TESLA_SIMULATOR_ACCESS_CODE`, `TESLA_SIMULATOR_ENCRYPTION_KEY`, `TESLA_SIMULATOR_PROXY_SECRET`, `TESLA_SIMULATOR_FLEET_SECRET` |
| SIMULATOR Go 어댑터 | 변수와 시뮬레이터 전용 Secret File | `TESLA_ENVIRONMENT=SIMULATOR`, `TESLA_SIMULATOR_KEY_FILE`, `TESLA_SIMULATOR_KEY_SHA256`, `TESLA_SIMULATOR_FLEET_ORIGIN` (기본 내부 주소 유지 시 생략), `TESLA_SIMULATOR_PROXY_SECRET` |
| SIMULATOR 가상 Fleet | 변수와 Secret | `TESLA_ENVIRONMENT=SIMULATOR`, `PORT`, `TESLA_SIMULATOR_PAIRED_PUBLIC_KEY`, `TESLA_SIMULATOR_FLEET_SECRET` |

Custom Go는 기본 명령으로, Tesla HTTP Reference는 `reference`로, 가상 Fleet는 `fleet`로 실행한다. Maps2Tesla 이미지의 `python-runtime` 타깃은 `python` 어댑터로 시작한다. 직접 실행 시 Python 바이너리와 어댑터 경로는 `TESLA_SIMULATOR_PYTHON_BIN`, `TESLA_SIMULATOR_PYTHON_SCRIPT`로 지정할 수 있다. 한 배포 내 여러 프로세스는 같은 **시뮬레이터 전용** 앱 공개키로 페어링한다. 각 차량은 서로 다른 P-256 차량 키를 발급받는다.

## 요청과 검증

- 가상 Fleet는 OAuth code exchange와 refresh rotation, 차량 목록·상태·실시간/캐시 데이터, REST GPS/WAYPOINTS 및 `signed_command`를 제공한다. Model 3는 REST 내비 명령을 거부한다. Model Y로 REST와 VCP를 비교할 수 있다. 실제 계정에 의존하는 OAuth 동의 과정은 로컬 접근 코드로 대체한다.
- Go 가상 차량은 SDK의 생성된 Protobuf 자료형만 공유한다. P-256 ECDH, Session Info HMAC, 명령 HMAC, epoch·expiration·counter 검사와 응답 AES-GCM은 Go 표준 라이브러리로 독립 수행한다. 세션 응답, VCP 명령과 전송 결과의 진단은 서명 검증·명령 파싱 및 상태 갱신을 구별한다.
- 운영 프록시의 기존 Capability 서명 형식은 계속 지원한다. 시뮬레이터 Capability 서명은 환경과 키 지문을 인증한다. Tesla HTTP Reference가 생성하는 SDK 내부 요청은 transport가 내부 Fleet 주소로 바꾼 후 연결한다. 기존 Proxy 요청은 메서드, 경로, 시각, Nonce, Instance, 본문 해시, Authorization 헤더 해시를 HMAC으로 보호한다. 두 계층 모두 Redirect를 추적하지 않는다.
- 세션과 계획은 경로별 별도 D1과 쿠키로 격리한다. 시뮬레이터 키 파일은 전용 PEM 유형을 사용한다. 가상 VIN과 토큰 이름공간, 승인된 프로세스 목적지, egress 없는 Docker 서비스 네트워크가 함께 격리 경계를 이룬다.
- 명시적으로 새 전송을 요청하면 서버가 새 Plan ID와 Command ID를 발급한다. 동일 request ID는 기존 상태를 반환하고 입력이 바뀌면 충돌로 거부한다. 전송 시도를 D1에 먼저 기록한다. 결과가 유실돼도 같은 요청 ID로 상태를 조회할 수 있고, 상태 조회는 명령을 재전송하지 않는다. 초기화 시 이전 요청 ID는 세션에 남아 Replay를 차단한다. 로그인은 IP당 분당 5회, 테스트 API는 세션당 분당 40회, 세션 이력은 100건으로 제한한다.
- Fleet 키, 가상 차량 상태와 OAuth 토큰 발급 원장은 서버 메모리에 있다. Fleet 프로세스가 재시작되면 새 가상 인증이 필요하다. Worker 런타임은 재시작돼도 D1에 저장된 해당 세션의 전송 이력을 읽는다.

## Reference 및 입력 지원

| 전송 구현 | 코드 위치와 검증 기준 | 정상 WAYPOINTS 경로 |
| --- | --- | --- |
| Flowad Custom Go | `origin/main`의 `deploy/tesla-waypoints-proxy/vcp.go` | INFOTAINMENT 세션 1회, 서명 Action 1회 |
| Tesla HTTP Reference | `origin/codex/waypoints-vcp-diagnostics`의 `4649876`, `origin/codex/waypoints-repeat`의 `508a419`에서 기존 in-process SDK HTTP handler 확인 | 동일 SDK fork의 HTTP handler와 transport 교체. VCSEC/INFOTAINMENT 세션 각 1회, 서명 Action 1회 |
| Maps2Tesla Python | `origin/codex/waypoints-python`의 `2ac2f09`, `origin/codex/waypoints-repeat`의 `508a419`에서 Python adapter와 의존성 잠금 확인 | 실험 브랜치의 1.25.0 프로필 사용. SDK serializer와 signer 그대로 실행. INFOTAINMENT 세션 1회, 서명 Action 1회 |

세 구현에 동일한 fixture로 Google Place ID 형식, 혼합 입력, 방문 순서 변경 및 1·16개 경계 테스트를 적용한다. 위경도·도로명주소·Raw 및 혼합 WAYPOINTS 입력은 `UNSUPPORTED_INPUT`을 반환한다. Tesla HTTP Reference의 SDK에는 512바이트 요청 본문 제한이 있어 길이가 긴 조합은 그 제한도 받는다. 시험용 Place ID는 표준 형식의 로컬 fixture다. 일부 fixture에 공개 장소 좌표를 지정했으며 지도는 그 점을 연결한다. Google Places 조회, OSRM 호출과 Tesla 내비의 실제 경로 계산은 여기에서 수행하지 않는다.

원격 `main`은 `dea4616`을 기준으로 확인했다. 변경 전 운영 WAYPOINTS 페이지는 직접 HTTP 조회에서 307 후 200을 반환했고, 시뮬레이터 경로는 404였다. 운영 Render 프록시의 배포 리비전과 실험 Reference의 배포 여부는 읽을 수 있는 배포 기록으로 확인되지 않았다.

### 외부 소스 조사

- Teslemetry 0.10.0의 `9db3703`은 Apache-2.0이며 `test/helpers/fakevehicle.ts`, `test/session-info-authentication.test.ts`, `test/signed-commands.test.ts`에서 가상 차량과 WAYPOINTS 직렬화 테스트를 확인했다. Flowad는 코드를 복사하지 않고 현재 Go/Python SDK를 같은 HTTP Fleet 서버로 연결했다. [Teslemetry FakeVehicle](https://github.com/Teslemetry/node-tesla-fleet-api/blob/9db3703179b6e9e7b504cd4a9820766b5d9eb0e4/test/helpers/fakevehicle.ts)
- Tesla SDK 원본 HEAD `b579311`과 고정 fork는 Apache-2.0이다. `internal/authentication`의 서명 테스트와 `internal/dispatcher/dispatcher_test.go`의 세션 응답 모델을 대조했고, 고정 fork의 `pkg/vehicle/navigation.go`와 `pkg/proxy/command.go`에 WAYPOINTS 처리 분기가 있다. [고정 Go SDK](https://github.com/matthieu6010/vehicle-command/tree/281b3a70caaef258e2f7dfe0136a2a192b8cb017)
- `phantom-fleet`의 `d9ff840`은 GPL-3.0이며 Fleet Telemetry 연결과 모의 데이터 전송에 초점이 있다. 본 작업의 VCP WAYPOINTS 검증기로 채택하지 않았다. [Phantom Fleet](https://github.com/patrickdemers6/phantom-fleet/tree/d9ff840a17eb21294f4ab08c973ac943dfb39320)

## 배포, 비용, 롤백

원격 경로는 `https://ravirgo.com/flowad/tesla-simulator/`이며 시뮬레이터 바인딩과 서버가 설정되기 전 Worker는 `SIMULATOR_NOT_CONFIGURED`를 반환한다. 실제 적용에는 별도 D1 생성과 마이그레이션, Simulator Secrets, HTTPS 공개 진입점, Go/Python/Fleet의 전용 네트워크, 운영 경로의 TLS 및 상태 확인이 필요하다. 원격 주소는 Worker의 전용 허용 목록과 운영 프록시의 주소 비교를 통과해야 한다. Go/Python은 내부 Fleet에만 연결한다. 원격에서는 개별 서비스의 외부 Fleet 연결을 허용하지 않는 격리 네트워크 구성이 필요하다.

Cloudflare Workers Free의 공식 한도는 하루 100,000건, 요청당 CPU 10ms, 메모리 128MB, 하위 요청 50건이다. 대기 시간과 CPU 시간은 별도로 계산된다. 로컬 Wrangler 프로세스 메모리는 Cloudflare isolate 메모리 계측과 다르다. Render Free는 15분 유휴 시 절전하고 일반적으로 복귀에 약 1분이 걸리므로 Capability 6.5초 내 복귀를 보장할 수 없다. 월 750시간을 워크스페이스에서 공유한다. 승인 없는 과금이나 Keep Alive 없이 원격 무료 호스팅의 적합성은 별도 검증이 필요하다. [Cloudflare 한도](https://developers.cloudflare.com/workers/platform/limits/) · [Render 무료 서비스](https://render.com/docs/free)

롤백은 Simulator 플래그를 내리고, 시뮬레이터 전용 공개 진입점을 중지한 뒤 필요 시 직전 Worker 버전으로 복원한다. 기존 LIVE Capability와 Render 컨텍스트를 호환 상태로 유지하므로 LIVE Proxy 교체를 선행할 필요는 없다. Simulator D1은 독립적으로 보존하거나 해당 데이터 보존 요구에 맞춰 삭제할 수 있다.

## 주요 파일

- `deploy/tesla-waypoints-proxy/config/{schema,live,simulator}.json`과 `config.go`, `workers/src/tesla-config.ts`가 환경 설정을 공유한다.
- `main.go`, `vcp.go`와 `simulator_fleet.go`, `simulator_protocol.go`, `simulator_reference.go`, `simulator_python.go`, `simulator_python.py`가 인증된 명령 전송과 가상 차량 검증을 담당한다.
- `workers/src/index.ts`, `tesla-client.ts`, `tesla-waypoints-proxy.ts`, `tesla-simulator.ts`, `workers/simulator-migrations`, `workers/wrangler.simulator.jsonc`가 기존 TeslaClient를 별도 API와 세션에 연결한다.
- `dist/tesla-simulator/`에 화면, `deploy/tesla-simulator/`에 로컬 실행 구성, `scripts/setup-tesla-simulator.mjs`에 전용 키 생성이 있다.
- `scripts/test-tesla-simulator.mjs`, `simulator_test.go`, `workers/test/tesla-simulator.test.ts`, `.github/workflows/tesla-simulator-test.yml`에 회귀 검증이 있다.

## 로컬 검증 기록

- Worker 및 브라우저 모듈 회귀 검사 `npm run check:ci`를 실행해 Vitest 18개 파일, 297개 테스트와 기존 Node 회귀 스크립트를 통과했다. Tesla 토큰 회전과 실패 복구, WAYPOINTS 운영 응답 계약, Pleos와 도로 기능은 기존 목 및 계약 테스트 범위에서 확인했다. Worker 번들링은 Wrangler dry-run으로 확인했다.
- `go test -race ./...`와 `go vet ./...`를 통과했다. SDK가 생성한 실제 명령을 HTTP로 전송하고, 동일 wire의 재생과 payload·epoch·expiration 변조를 독립 검증기가 거부하는지 확인했다.
- Docker E2E에서 Custom Go, Tesla HTTP Reference, Maps2Tesla Python에 같은 경유지 요청을 보냈다. 각 어댑터의 Protobuf 유형은 `NavigationWaypointsRequest`였고 HMAC 검증에 성공했다. 경유지 역순 테스트에서 Worker 측 왕복 시간은 각각 5ms, 6ms, 635ms였다. SDK 호출뿐 아니라 계획 저장과 차량 상태 확인을 포함한 로컬 1회 관측이다.
- 정상·반복·Dry Run, REST/서명 차이, 입력 경계, Offline/Asleep, 토큰 만료·일시 오류·갱신 거부, HTTP 401/403/429/500/503, 타임아웃, 서명 오류, 잘못된 Protobuf, 페어링 해제, Capability 버전/환경 오류, Proxy Nonce Replay, 수락 후 응답 유실을 실행했다. 유실 후 같은 요청 ID와 초기화 전후의 재호출로 중복 반영되지 않음을 확인했다.
- Docker 네트워크는 `internal=true`였으며 Worker, Fleet, 세 Proxy는 이 네트워크에만 연결됐다. Worker 컨테이너에서 기본 IPv4 경로가 없음을 확인했다. LIVE origin·프록시·VIN·토큰·자격 증명과 외부 목적지로의 HTTP Redirect는 격리 테스트에서 거부됐다. 실제 차량 전송 0건, 실제 Tesla 서버 호출 0건이다.
- 로컬 Docker 한 시점의 메모리 관측치는 Worker 약 408MiB, Fleet 약 5MiB, 각 Go/Python 프록시의 유휴 상태 약 6MiB였다. Python 자식 프로세스의 부하 시 최대치는 별도 계측하지 않았다. AWS/Render/Cloudflare 리소스를 생성하거나 유료 기능을 활성화하지 않았다.
- Chrome 1440px와 390px에서 직접 URL 접속, 접근 코드 로그인, Dry Run, 반복 전송, 세 구현 비교, 새로고침 후 상태 복원을 확인했다.
- GitHub Actions 워크플로는 추가했고 같은 검증 단계는 로컬에서 실행했다. GitHub 호스팅 실행, 원격 Simulator TLS 및 Free 플랜 CPU, 실제 Tesla 펌웨어는 아직 검증하지 않았다.
