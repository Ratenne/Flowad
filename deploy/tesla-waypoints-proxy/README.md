# Flowad Tesla WAYPOINTS 서명 프록시

추천 코스, 직접 고른 경유지, 독립 시험은 모두 `TeslaClient.waypointsCommand`를 사용한다. 추천 코스는 도로 검증과 Navigation Ticket을 요구하고 출발지를 제외한 방문지와 복귀지를 순서대로 유지한다. 직접 선택과 독립 시험은 Google Place ID 검증, Dry Run 및 명시적 승인을 요구하며 도로 확인은 사용자가 별도로 실행할 수 있다. 세 경로 모두 `navigation_waypoints_request` 하나를 계획한다. 단일 GPS, 차량 조회, OAuth는 기존 전송 경로를 사용한다.

Smart Routes의 장소 ID 직렬화, Bearer 토큰 전달 및 별도 Go 프록시 구성을 참고했다. Flowad는 검토한 PR #443의 `281b3a70caaef258e2f7dfe0136a2a192b8cb017`에 고정하고 SDK의 Protobuf, 세션과 명령 서명 구현을 사용한다. 2026-12-06 확인 기준 공식 v0.4.1에는 WAYPOINTS 명령이 없고 PR은 열려 있다. SDK 라이선스는 이미지에도 포함한다. Flowad 실차에서 방문 순서, 최종 목적지와 자동 시작 동작은 사용자가 확인한다. [Smart Routes](https://github.com/Briochorama/tesla-smart-routes) · [Go 애드온](https://github.com/Briochorama/tesla-smart-routes-addon) · [SDK 릴리스](https://github.com/teslamotors/vehicle-command/releases) · [PR #443](https://github.com/teslamotors/vehicle-command/pull/443) · [라이선스](TESLA-SDK-LICENSE)

## Python 단독 실차 시험

`test_waypoints_vcp.py`는 기본으로 선택한 케이스의 JSON을 출력합니다. 실전송은 Python 3.13과 아래 고정 버전을 사용합니다. `TESLA_ACCESS_TOKEN`, `TESLA_VIN`, `TESLA_PRIVATE_KEY_PATH`는 환경 변수로 제공하고 정차 상태에서 `--send`를 명시합니다. 연결 대상은 기존 LIVE 설정의 Fleet API이며 차량에 등록된 가상 키와 `vehicle_cmds` 권한이 필요합니다.

```sh
cd deploy/tesla-waypoints-proxy
python3.13 -m venv .venv
.venv/bin/pip install tesla-fleet-api==1.25.0 tesla-protocol==6.3.2 protobuf==7.36.2
.venv/bin/python test_waypoints_vcp.py CASE_2_WITH_TRIP_PLAN
.venv/bin/python test_waypoints_vcp.py CASE_2_WITH_TRIP_PLAN --send
```

`CASE_1_LANDMARK_SINGLE`, `CASE_2_WITH_TRIP_PLAN`, `CASE_3_COORDINATE_REFID` 중 하나씩 실행합니다. Place ID를 Google에서 확인하고 필요하면 `--waypoints`로 전체 문자열을 지정합니다. 스크립트에 표시된 `teslaHttpStatus`는 Fleet API의 HTTP 응답입니다. `signedCommandAttempted`가 false라면 세션 단계까지만 진행된 것입니다. 차량 화면 관찰 항목은 [비교 시험 문서](../../TESLA_MULTI_NAVIGATION.md#vcp-90-비교-시험)에 있습니다.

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
