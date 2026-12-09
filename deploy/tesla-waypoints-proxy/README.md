# Flowad Tesla WAYPOINTS 서명 프록시

추천 코스, 직접 고른 경유지, 독립 시험은 모두 `TeslaClient.waypointsCommand`를 사용한다. 추천 코스는 도로 검증과 Navigation Ticket을 요구하고 출발지를 제외한 방문지와 복귀지를 순서대로 유지한다. 직접 선택과 독립 시험은 Google Place ID 검증, Dry Run 및 명시적 승인을 요구하며 도로 확인은 사용자가 별도로 실행할 수 있다. 세 경로 모두 `navigation_waypoints_request` 하나를 계획한다. 단일 GPS, 차량 조회, OAuth는 기존 전송 경로를 사용한다.

Smart Routes의 장소 ID 직렬화, Bearer 토큰 전달 및 별도 Go 프록시 구성을 참고했다. Flowad는 검토한 PR #443의 `281b3a70caaef258e2f7dfe0136a2a192b8cb017`에 고정하고 SDK의 Protobuf, 세션과 명령 서명 구현을 사용한다. 2026-12-06 확인 기준 공식 v0.4.1에는 WAYPOINTS 명령이 없고 PR은 열려 있다. SDK 라이선스는 이미지에도 포함한다. Flowad 실차에서 방문 순서, 최종 목적지와 자동 시작 동작은 사용자가 확인한다. [Smart Routes](https://github.com/Briochorama/tesla-smart-routes) · [Go 애드온](https://github.com/Briochorama/tesla-smart-routes-addon) · [SDK 릴리스](https://github.com/teslamotors/vehicle-command/releases) · [PR #443](https://github.com/teslamotors/vehicle-command/pull/443) · [라이선스](TESLA-SDK-LICENSE)

## 프록시 경계

외부 요청은 호스트의 HTTPS에서 종료한다. 프록시는 하나의 WAYPOINTS POST만 허용하며 본문, 토큰 해시, 경로, 시각, nonce와 인스턴스 식별자를 HMAC으로 검증한다. 명령에 앞서 서명된 `/capabilities`로 설치 버전, 명령 지원 및 키 일치를 확인한다. 워커 시계와 호스트 시계는 동기화해야 한다. 단일 활성 인스턴스를 사용한다. 네트워크에는 고정된 Tesla Fleet NA 주소를 사용한다. 이 주소는 기존 Flowad의 OAuth 대상과 일치한다.

요청 크기 9,000바이트, 인증된 요청은 nonce 시간창 기준 최대 60개, 동시 VCP 명령은 2개로 제한한다. SDK 세션 인증 뒤 서명한 차량 동작은 1회로 제한하며, 명령이 불명확하면 차량 화면 확인을 요구한다. 사용자 승인과 D1 명령 시도 저장은 Worker에서 처리한다. Dry Run에는 인증된 capability 조회만 추가된다. 추천 및 직접 선택의 장소 검증과 Google API 한도는 기존 정책을 적용한다.

## 호스팅 선택

| 환경 | 확인 결과 |
|---|---|
| Cloudflare | 기존 Worker를 사용한다. 별도 Go 컨테이너는 Workers Paid가 필요하다. [Cloudflare Containers](https://developers.cloudflare.com/containers/) |
| Render Free | 실차 시험용 후보. TLS, Docker, Secret Files를 제공한다. 15분 유휴 후 절전하며 다시 시작하는 데 약 1분이 걸린다. 월 750시간과 대역폭·빌드 한도를 워크스페이스에서 공유한다. 결제수단 등록 시 일부 한도 초과 요금이 생길 수 있다. Render는 Free를 운영 서비스에 사용하지 않도록 안내한다. [무료 서비스](https://render.com/docs/free) · [Secret Files](https://render.com/docs/configure-environment-variables) |
| Hugging Face Spaces | 신규 Docker Space 생성에는 유료 플랜이 필요하다. 기존 계정의 무료 Docker Space 권한과 운영은 확인되지 않았다. [Spaces](https://huggingface.co/docs/hub/spaces-overview) |
| Google Cloud Run | 사용량 무료 구간이 있지만 결제 기반 서비스이고, 구간 초과분과 관련 비용이 발생할 수 있다. [Cloud Run 요금](https://cloud.google.com/run/pricing) |

무료 운영 서버와 원격 프록시의 실측 성능은 미확정이다. Render 시험 배포는 최초 capability 호출도 Worker의 6.5초 제한을 넘길 수 있다. `/readyz`가 준비된 뒤 Dry Run을 수동으로 다시 실행한다. 전송 타임아웃은 Worker 26초, 프록시 22초이며 앱은 차량 명령을 재전송하지 않는다. Tesla Fleet 사용료는 호스팅과 별도로 집계된다. [Tesla Fleet Billing](https://developer.tesla.com/docs/fleet-api/billing-and-limits)

## Tesla Developer Portal 및 차량

기존 Flowad 앱과 OAuth 설정을 재사용한다. 배포에 사용할 기존 EC P-256 개인키는 [등록 도메인 공개키](https://ravirgo.com/.well-known/appspecific/com.tesla.3p.public-key.pem)와 일치해야 한다. 운영 배포용 키를 교체해야 하는 경우는 등록 키의 개인키를 안전하게 복구할 수 없거나 기존 키를 폐기해야 할 때다. 교체는 앱 소유자가 공개키 등록 및 차량 재페어링 절차와 함께 결정한다.

앱 소유자가 Developer Portal에서 앱 및 기존 NA 지역 파트너 등록을 확인한다. 차량 소유자는 차량 근처에서 Tesla 모바일 앱으로 [Flowad 가상 키 링크](https://www.tesla.com/_ak/ravirgo.com)를 열어 등록한다. 등록 여부는 차량 잠금 메뉴와 Tesla 앱에서 확인한다. [Tesla 가상 키](https://developer.tesla.com/docs/fleet-api/virtual-keys/overview)

## 승인된 프록시 호스트

1. 시험 배포용 Render Blueprint 경로는 `deploy/tesla-waypoints-proxy/render.blueprint.yaml`이다. 수동 생성 시 Docker 웹 서비스에 루트 디렉터리를 `deploy/tesla-waypoints-proxy`로 지정하고 Health Check를 `/readyz`로 지정한다. Secret File 등록 뒤 수동으로 첫 배포를 실행한다. [Blueprint 설정](https://render.com/docs/blueprint-spec)
2. Render Environment → Secret Files에 기존 개인키를 `tesla-vcp.pem`으로 등록한다. 런타임 경로는 `/etc/secrets/tesla-vcp.pem`이다. 다른 승인된 호스트는 런타임 Secret 마운트에 컨테이너 UID `65532`의 읽기 권한을 부여한다.
3. `TESLA_VCP_PUBLIC_KEY_SHA256`에는 등록 공개키 PEM의 DER SHA-256을 64자리 16진수로 설정한다.

   ```sh
   curl --fail --silent --show-error https://ravirgo.com/.well-known/appspecific/com.tesla.3p.public-key.pem |
     openssl pkey -pubin -outform DER | openssl dgst -sha256
   ```

4. `TESLA_WAYPOINTS_PROXY_AUTH_SECRET`에는 안전한 도구로 생성한 32바이트 난수의 패딩 없는 base64url 값을 Secret으로 저장한다. Cloudflare에도 같은 값을 저장한다.
5. HTTPS `/healthz`와 `/readyz`가 각각 200인지 확인한다. `/readyz`는 개인키를 읽었고 지문이 일치함을 뜻한다. Tesla 명령은 호출하지 않는다.

## Docker 로컬 실행

테스트 키만 담은 환경 파일에 인증 Secret, 테스트 공개키 지문 및 `TESLA_VCP_KEY_FILE=/secrets/test-key.pem`을 설정한다. 테스트 키 파일은 컨테이너 UID가 읽을 수 있게 준비한다. 공개 인터페이스에는 포트를 열지 않는다.

```sh
docker buildx build --load -t flowad-vcp deploy/tesla-waypoints-proxy
docker run --rm flowad-vcp version
docker run --rm -p 127.0.0.1:18080:8080 \
  --env-file /secure/local-test/proxy.env \
  --mount type=bind,src=/secure/local-test/test-key.pem,dst=/secrets/test-key.pem,readonly flowad-vcp
curl --fail http://127.0.0.1:18080/readyz
```

## Cloudflare Worker 전환 및 롤백

계정 소유자는 `flowad-api`의 Settings → Variables and Secrets에서 다음을 설정한다.

| 이름 | 유형 | 값 |
|---|---|---|
| `TESLA_WAYPOINTS_PROXY_URL` | 변수 | 승인된 프록시의 HTTPS origin |
| `TESLA_WAYPOINTS_PROXY_AUTH_SECRET` | Secret | 프록시와 동일한 값 |
| `TESLA_WAYPOINTS_PROXY_ENABLED` | 변수 | 프록시 준비 후 `true` |

저장 후 활성 배포의 세 변수를 확인한다. TLS를 사용하는 프록시의 Dry Run에서 `SIGNED_WAYPOINTS_PROXY`, `SUPPORTED`, 프록시 빌드, 차량 명령 시도 0건을 확인한다. 추천 코스의 기존 live flag와 독립 시험 접근 코드는 기존 설정을 사용한다. 장애 시 `TESLA_WAYPOINTS_PROXY_ENABLED=false`를 적용하면 WAYPOINTS 전송을 즉시 차단할 수 있다. Worker 코드 자체에 문제가 있는 경우 Cloudflare Deployments에서 이전 검증 버전으로 롤백한다. 그 버전이 서명 전 REST 전송을 사용한다면 필요한 경우 기존 다중 전송 live flag도 끈다.

## 사용자 실차 검증

1. 차량을 정차하고 Tesla OAuth, 차량 선택, 가상 키를 확인한다. 활성 내비가 없는 상태에서 [독립 시험 화면](https://ravirgo.com/flowad/tesla-waypoints-trial.html)을 연다.
2. 접근 코드로 잠금을 풀고 세종문화회관과 동대문디자인플라자의 Google Place ID를 검증한다. 화면에서 요청 순서, 실제 위치와 도로 접근 가능 여부를 확인한다.
3. Dry Run 결과에 WAYPOINTS 한 건, 서명 프록시 지원 확인, 명령 시도 0건이 표시되면 동의 후 한 번 전송한다.
4. Tesla API 수락과 별도로 차량 화면의 장소 개수, 순서, 마지막 목적지, 경로 등록 및 길 안내 시작 여부를 기록한다. 결과가 불명확하면 차량 화면부터 확인한다.
5. 세 장소 이상, 기존 활성 경로, 직접 선택, 전체 Place ID가 확인된 추천 코스와 복귀지를 순서대로 확인한다. 별도 케이스에서 기존 단일 GPS 목적지 전송을 확인한다.

## VCP 응답 진단 및 원본 Proxy 비교

두 구현은 동일한 PR #443 커밋을 사용한다. [고정 SDK 소스](https://github.com/teslamotors/vehicle-command/tree/281b3a70caaef258e2f7dfe0136a2a192b8cb017) · [Smart Routes 애드온 빌드](https://github.com/Briochorama/tesla-smart-routes-addon/blob/main/tesla-proxy/Dockerfile)

| 비교 항목 | Flowad Custom | Tesla HTTP Reference |
|---|---|---|
| 요청 진입 | 기존 /capabilities 및 WAYPOINTS POST | 동일 HMAC 게이트의 /reference 아래 두 경로 |
| 요청 파싱 및 명령 | Flowad가 검사한 waypoints 문자열, SDK NavigateToWaypoints | 검사한 동일 JSON 바이트를 원본 SDK pkg/proxy에 전달, SDK NavigateToWaypointsWithOptions |
| Connector 및 리전 | fleetConnector, 고정 NA 호스트 | SDK inet.Connection, 토큰 audience와 지역 코드에서 주소 결정. 비교는 Flowad와 같은 호스트에서만 허용 |
| 세션 | INFOTAINMENT, 요청마다 연결 | VEHICLE_SECURITY 및 INFOTAINMENT, 동일 SDK LRU 캐시. 비교 서비스는 메모리 내 최대 128대 |
| 서명 | SDK HMAC, 암호화 응답 요청 | 동일 SDK HMAC, 암호화 응답 요청 |
| 시간 제한 | 프록시 22초, Fleet HTTP 호출당 9초 | SDK HTTP 핸들러 기본 10초, 프록시 공통 상한 22초 |
| 재시도 | 세션 재시도 허용, 서명 Action은 최대 1회 | SDK의 세션 재시도 유지, 관찰 훅의 서명 Action 상한 1회. REST fallback 및 리다이렉트 차단 |

Reference는 Smart Routes 애드온이 실행하는 tesla-http-proxy와 같은 SDK HTTP 핸들러를 기존 Render 서비스의 프로세스 안에서 호출한다. 범용 핸들러에는 공개 리스너가 없고 프로세스 내부 연결에는 네트워크가 필요 없다. 기존 공개 HTTPS, 개인키, Virtual Key와 HMAC을 재사용한다. SDK의 원본 JSON 응답은 서버 내부에서 소비하며, 프록시는 정규화한 결과만 반환한다.

### 관찰 지점

- SDK의 Dispatcher가 SessionInfo 요청과 서명된 Infotainment Action을 분류한다. Fleet HTTP 호출 직전 각 횟수를 기록한다. Action 횟수는 클라이언트가 호출을 시작한 횟수이며 Tesla 서버 수신이나 실행을 증명하지 않는다. TLS 또는 네트워크 오류에서 HTTP 상태는 미확인이다. 세션 요청을 먼저 성공한 경우에도 Action HTTP 상태를 별도로 기록한다.
- SDK가 등록된 수신기와 Domain, UUID, 라우팅 주소를 대조한 뒤 기존 복호화와 재생 검사 결과를 관찰한다. 최초 전달 가능한 응답 뒤의 중복 패킷은 기존 진단을 덮어쓰지 않는다. 인증되지 않은 평문을 SDK가 받아들인 경우 인증 값은 false다. 매칭 가능한 응답을 관찰하지 못하면 상관관계 여부는 null이다.
- CarServer 역직렬화 훅은 SDK가 전달한 평문만 계측한다. ActionStatus 메시지의 존재와 enum 0이 실제 wire에 포함됐는지를 따로 보고한다. 현 SDK는 enum ERROR만 오류로 반환하며 메시지 누락과 알 수 없는 enum에서도 성공을 반환할 수 있다. 기존 API 수락 의미를 유지한다.
- Unknown Fields는 CarServer 응답과 알려진 하위 메시지에서 wire field 발생 횟수와 바이트를 계산한다. 번호는 중복을 제거해 최대 128개 반환한다. 원문 ResultReason은 REDACTED로 표시한다. VCP 응답을 얻지 못해도 HTTP와 SDK의 구분 가능한 상태를 반환한다. 이 응답으로 실제 등록, 안내 시작 또는 사용자 조작을 확인할 수 없다.

### 검증 및 배포 순서

1. 로컬 테스트는 프록시 디렉터리에서 `sh with-sdk.sh test -race ./...`와 `sh with-sdk.sh vet ./...`로 실행한다. 고정 모듈의 해시를 검증한 뒤 임시 디렉터리에서 SDK 패치를 적용한다. Fixture는 동일한 장소 순서의 pre-sign CarServer 바이트 일치, VehicleAction field 90과 옵션 생략을 검증한다.
2. Cloudflare에서 기존 바인딩을 보존해 새 Worker를 먼저 활성화하고 비교 플래그는 끈다. 새 Worker는 Custom v1과 v2를 모두 인식한다. 기존 Worker는 Custom v2를 승인하지 않으므로 Render를 먼저 교체하면 일반 WAYPOINTS 전송도 막힌다.
3. 기존 Render 서비스의 Docker 이미지를 수동 배포한다. 기존 키 및 인증 설정을 사용하고 `TESLA_WAYPOINTS_REFERENCE_ENABLED=true`로 설정한다. health/readiness에서 200, 두 capability의 인증되지 않은 호출에서 403, 범용 제어 API에서 404를 확인한다. 인증된 두 capability의 SDK 커밋 일치 여부는 시험 화면에서 확인한다.
4. Cloudflare에서도 같은 플래그를 켠다. 시험 화면에서 두 Dry Run이 명령 시도 0회인지 확인한다. 일반 화면에서는 Custom 경로를 사용한다.
5. 장애 시 두 호스트에서 Reference 플래그를 끈다. 코드 롤백이 필요하면 Render의 이전 정상 배포를 먼저 되돌리고 Cloudflare에서 이전 활성 버전을 복원한다. 공개 URL 및 키를 유지한다.

Render Free의 0.1 CPU, 512 MB, 월 750시간과 빌드·전송량 한도는 그대로 적용된다. 새 서비스, 추가 인스턴스, 주기적 keep-alive가 필요 없다. Tesla API 사용료 및 계정 청구 한도는 호스팅 한도와 별도다. [Render 사양](https://render.com/docs/compute-plans) · [Render 무료 한도](https://render.com/docs/free) · [Tesla 사용료](https://developer.tesla.com/docs/fleet-api/billing-and-limits)

## Go 입력 형식과 Maps2Tesla Python 비교

독립 시험에는 기존 두 Go 구현의 Place ID, 좌표, 주소, Raw와 Python의 검증된 Place ID가 있다. 주소는 UTF-8 원문을 쉼표로 잇는다. 주소 속 쉼표가 구분자로 처리될 수 있다. 좌표는 순서를 유지해 `lat,lon,lat,lon`으로 만들며, 사용자가 숫자와 순서를 유지한 채 구분자를 바꿀 수 있다. Raw는 공백을 포함한 전체 문자열을 보존한다. 실험 문자열은 최대 UTF-8 4,096바이트다. Maps2Tesla 작성자는 특정 실차에서 좌표와 주소가 무시됐다고 기록했다. [Maps2Tesla 전송 코드](https://github.com/turu18-max/maps2tesla/blob/c8370f55fd00a948ad503e97384dd7470ddd77a1/app/sender.py) · [좌표 실차 관찰](https://github.com/turu18-max/maps2tesla/blob/c8370f55fd00a948ad503e97384dd7470ddd77a1/app/snap.py)

| 대상 | 실제 Body 예시 |
|---|---|
| Place ID (Go·Python) | `{"waypoints":"refId:TestGooglePlaceB,refId:TestGooglePlaceA"}` |
| 좌표 (Go) | `{"waypoints":"35.877416,128.627487,35.876314,128.597074"}` |
| 주소 (Go) | `{"waypoints":"대구광역시 동구 동대구로 550,대구광역시 중구 국채보상로 670"}` |
| Raw (Go) | `{"waypoints":"실험자가 입력한 문자열"}` |

Python 3.13에서는 `tesla-fleet-api 1.24.0 / tesla-protocol 6.3.0`과 `1.25.0 / 6.3.2`를 격리해 빌드한다. 두 프로파일의 Protobuf는 7.36.2다. Go가 기존 HMAC·nonce와 차량별 동시 전송 제한을 적용한 뒤 요청당 Python 프로세스 하나를 실행한다. Python SDK는 기존 Access Token과 파일의 EC 키를 받아 자체 인증·세션·서명을 수행한다. 화면 로그인, 토큰 갱신, 깨우기, 리다이렉트 및 다른 명령 실행 경로는 추가하지 않았다. SDK의 WAIT 재시도는 두 번째 Fleet Action 경계에서 차단한다. [Maps2Tesla 공개 빌드](https://github.com/turu18-max/maps2tesla/actions/runs/45183108036/job/137721692065) · [Teslemetry Python SDK](https://github.com/Teslemetry/python-tesla-fleet-api)

서명 직전/전송 경계에서 읽은 동일 fixture의 CarServer Action은 52바이트이며 Go와 두 Python 프로파일의 SHA-256이 동일하다. VehicleAction 필드 90과 waypoints 필드는 같고 TripPlanOptions가 생략된다. Go HMAC 봉투는 flags 2, Python HMAC 봉투는 flags 0이다. Python에서 평문을 받으면 VCP 응답 인증은 false로 표시한다. 암호화 응답이 CarServer 파싱까지 도달하면 기존 SDK의 AES-GCM 검증과 재생 검사를 통과한 것으로 기록한다. Domain, 플래그, 실패 단계와 알 수 없는 필드는 아래 코드 및 fixture로 재현할 수 있다. [Go 진단](diagnostics.go) · [Python 진단](python_reference.py) · [공통 fixture](payload_fixture.json)

### 활성화와 롤백

1. 같은 Render Free 서비스에 새 커밋을 배포한다. 기존 Go Place ID 경로의 Capability 버전은 유지한다. Render에 `TESLA_WAYPOINTS_FORMATS_ENABLED=true` 및 `TESLA_WAYPOINTS_PYTHON_ENABLED=true`를 설정한다.
2. Render `/readyz`가 200인지, 새 Capability 경로가 미인증 요청을 403으로 거절하는지 확인한다. `/python/1.24.0/capabilities`, `/python/1.25.0/capabilities`, `/trial/raw_coordinates/capabilities`가 비교 대상이다. Python Raw/주소/좌표 경로는 404다.
3. 기존 바인딩을 유지하면서 Cloudflare Worker에 같은 두 플래그를 설정한다. 독립 화면에서 구현·프로파일과 입력을 바꾸어 Dry Run을 실행한다. 입력 형식을 바꾸며 같은 비교 그룹에 추가할 때는 같은 장소와 순서임을 직접 확인한다.
4. 비활성화는 두 환경에서 플래그를 끈다. 코드 문제가 있으면 알려진 이전 Render 및 Worker 버전으로 되돌린다. 별도 인스턴스나 keep-alive는 없다. [Render Free](https://render.com/docs/free) · [CPU·메모리 한도](https://render.com/docs/compute-plans)
