# Tesla 전체 경유지 어댑터와 Dry-run

현재 Worker와 서명 프록시의 연결, 사용자 승인, 운영 전환 절차는 [WAYPOINTS 서명 프록시 운영 가이드](deploy/tesla-waypoints-proxy/README.md)를 참조한다. 아래 내용은 기존 구현과 실차 시험 이력을 포함한다.

## 일반 Tesla 경유지 전송

코스 상세의 **경유지 선택 및 Tesla 전송** 또는 차량 설정의 **Tesla 경유지 보내기**에서 `tesla-waypoints.html`을 엽니다. Tesla OAuth의 내비 권한으로 연결한 차량을 선택하고, Google에서 확인한 장소를 방문 순서대로 추가합니다. 코스의 공개 OSM 경유지는 장소명 검색 후보로 표시합니다. 출발지와 개인 복귀 지점은 검색 후보에 들어가지 않으므로 필요한 복귀 장소는 Google에서 직접 선택합니다.

**Dry Run → 차량·방문 순서·JSON 확인 → 정차 및 경로 변경 동의 → 차량 전송 → 차량 화면 결과 기록**을 사용합니다. 일반 화면에는 시험 접근 코드가 필요하지 않습니다. 직접 선택한 경유지 흐름에서는 OSRM을 선택적으로 조회합니다. **추천 코스 전체 준비**를 사용하는 경우에는 기존 서명 티켓, 도로 확인, Google 장소 매핑 조건을 적용합니다.

## WAYPOINTS 독립 실차 검증

승인된 HTTPS Worker의 앱 경로에 `tesla-waypoints-trial.html`을 붙여 엽니다. 시험 설정이 활성화된 환경에서는 Flowad의 **차량 연결 → Tesla → Tesla WAYPOINTS 실차 검증**에서도 접근할 수 있습니다.

- 시험 환경에만 `TESLA_WAYPOINTS_TRIAL_ENABLED=true`를 설정하고 32자 이상의 무작위 `TESLA_WAYPOINTS_TRIAL_ACCESS_CODE`를 Worker 비밀값으로 등록합니다. 기존 Tesla OAuth, `vehicle_cmds` 권한, 차량 선택과 `GOOGLE_PLACES_KEY`가 필요합니다. 기존 `TESLA_MULTI_STOP_MODE=enabled`와 `TESLA_MULTI_STOP_SEND_ENABLED=true`는 차량 전송에 필요합니다. 두 실전송 설정을 사용하지 않는 환경에서도 시험 화면과 Dry Run을 사용할 수 있습니다.
- Tesla에 로그인하고 시험 차량을 선택한 뒤 접근 코드를 입력합니다. PC나 휴대전화에서 장소명을 검색하거나 Google Place ID를 직접 입력해 검증합니다. 최소 2개, 최대 16개의 서로 다른 ID를 선택하고 방문 순서를 조정합니다. 이전에 확인한 ID와 OSRM 도로 확인 결과는 같은 세션에서 30분 동안 재사용할 수 있습니다. 장소명·주소·유형은 브라우저 화면에 표시하며 필요한 경우 **Google 장소 정보 조회**로 다시 확인합니다. [Google Place ID Finder](https://developers.google.com/maps/documentation/javascript/examples/places-placeid-finder)
- **OSRM 도로 확인 (선택)**은 Google 대표 좌표에서 100m 이내 차량 도로를 확인합니다. 운영 게이트웨이에서 `/nearest`가 미지원이면 `/route` 한 요청으로 점검하고 별도의 스냅 좌표를 표시합니다. Google Maps 링크에서 실제 진입로를 확인하세요. 도로 스냅은 건물 입구, 사유지 통행, 주차장 운영, 현재 통행 가능 여부를 검증하지 않습니다. 시험 계획은 추천 코스, OSM POI 매핑, 복귀 지점과 독립적입니다.
- **Dry Run**에서 차량, 방문 순서, 검증 개수, 명령 한 건의 JSON을 확인합니다. 독립 시험의 Dry Run과 실제 전송은 OSRM을 호출하지 않습니다. Google Place ID 검증과 기존 승인·차량 권한은 계속 필요합니다. 5분 이내에 정차 및 기존 경로 변경 동의 체크박스를 선택하고 **실제 차량으로 WAYPOINTS 전송**을 한 번 누릅니다. Tesla 온라인 상태 확인 후 지정한 전송 경로로 명령을 한 건 호출합니다. 응답을 잃었으면 **시험 열기 / 상태 갱신**으로 저장된 상태를 확인합니다.
- 차량 화면에서 실제 표시·등록·안내 동작과 버튼 조작 횟수를 확인합니다. **실차 결과 기록**에서 복수 항목을 선택할 수 있습니다. 결과는 `USER_REPORTED`로 기록합니다. 전송 처리가 끝나면 화면 결과를 기록하거나 새 전송을 승인할 수 있습니다. API 수락 후 차량 화면을 아직 확인하지 않았거나 전송 결과가 불명확하면 중복 가능성을 별도로 확인합니다. **테스트 초기화**는 입력값과 비교 설정을 새로 시작할 때 사용합니다. 활성 경로를 끈 상태에서 2개와 3개, 활성 경로에서 2개, 같은 3개를 정순·역순, 공개 POI와 공개 도로명주소를 각각 시험합니다.

`POST /api/1/vehicles/{vin}/command/navigation_waypoints_request`에 `{"waypoints":"refId:<첫 번째 검증 ID>,refId:<두 번째 검증 ID>"}` 형식으로 전송합니다. Tesla 공식 문서에는 엔드포인트가 있고 본문 세부 규격은 공개되어 있지 않습니다. 기존 Flowad 직렬화와 공개 통합 문서에서 같은 방식의 Place ID 전달을 확인했습니다. 구성된 프록시를 사용하고 명령 미지원 또는 서명 요구 응답을 기록합니다. 공개 Tesla SDK의 WAYPOINTS 지원 변경은 확인 시점에 열린 PR이었습니다. [Tesla Fleet API](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands#navigation-waypoints-request) · [Home Assistant](https://www.home-assistant.io/actions/tesla_fleet.navigate_to_waypoints/) · [Tesla SDK PR](https://github.com/teslamotors/vehicle-command/pull/443)

기존 Google Places, D1, OSRM과 Tesla 구성을 재사용합니다. 시험 Text Search Pro와 Place Details Pro는 호출 종류별 일 10건·월 300건으로 제한합니다. 각 SKU의 공개 무료 한도는 월 5,000건이며 과금 계정의 합산 사용량이 적용됩니다. Dry Run은 Tesla를 호출하지 않습니다. 실전송은 Tesla 온라인 확인과 WAYPOINTS 명령을 각각 최대 한 건 사용합니다. [Google 가격표](https://developers.google.com/maps/billing-and-pricing/pricing) · [Tesla 사용 및 과금](https://developer.tesla.com/docs/fleet-api/billing-and-limits)

### 같은 조건에서 두 프록시 비교

1. 비교를 활성화한 독립 시험 화면에서 차량을 P에 두고, 활성 내비 상태와 펌웨어 버전을 기록합니다. **Flowad Custom Proxy**를 선택하고 서명 지원과 SDK 커밋을 확인합니다.
2. Dry Run 결과의 장소 ID와 순서를 확인한 뒤 한 번 전송합니다. 실차 P 조회를 선택하면 필요한 경우 Fleet 실시간 조회를 한 번 시도합니다. API에서 P를 확인하지 못하면 사용자 확인으로 표시하며, 다른 기어가 반환되면 전송을 차단합니다.
3. 차량 화면의 경유지 개수와 순서, 안내 자동 시작 여부, 추가 조작 횟수를 기록합니다. 비교 그룹을 유지한 상태에서 같은 설정으로 다시 전송하거나 일부 설정을 변경할 수 있습니다.
4. 차량을 첫 회차와 같은 내비 상태로 되돌립니다. **Tesla HTTP Proxy Reference**를 선택하고 요청 JSON을 확인한 뒤 **변경된 설정으로 WAYPOINTS 전송**을 승인합니다. 반복 전송은 별도 Dry Run 없이 새 계획과 일회용 승인으로 진행하며, 만료된 Place ID만 다시 검증합니다. 비교 표의 각 열에서 시도와 요청 본문을 조회하거나 **비교 JSON 복사**로 결과를 보관할 수 있습니다. 시도는 차량별로 세션에 보관합니다. 승인 토큰과 차량 식별자, 입력한 자유형 메모는 비교 JSON에 포함하지 않습니다.

Go 프록시에서는 좌표·주소·Raw 문자열을 시험할 수 있습니다. **Maps2Tesla Python Reference**를 고르면 검증된 Place ID와 설치된 SDK 프로파일을 선택합니다. 비교 그룹을 이어가면서 형식을 변경할 때는 같은 장소와 방문 순서임을 직접 확인하세요. Dry Run에 표시되는 문자열과 JSON을 확인하고, 차량 화면을 확인할 수 있는 정차 상태에서 각 전송을 따로 승인합니다.

Proxy 구현과 진단 값의 의미는 [프록시 비교 운영 문서](deploy/tesla-waypoints-proxy/README.md#vcp-응답-진단-및-원본-proxy-비교)를 참고하세요.

## GPS 단계별 실차 검증 기록

아래는 보존한 이전 동작입니다. 화면과 서버 테스트 진입점을 비활성화했습니다. 기존 GPS 시험에서 첫 목적지의 길 안내 시작과 후속 장소의 경유지 추가에 각기 사용자 조작이 필요했습니다. 숫자 order가 최종 경유지 배치에 미치는 영향은 미확인입니다.

Workers에 일반 GPS_ORDERED 및 WAYPOINTS와 분리한 테스트를 추가했다. 운영 설정은 변경하지 않았다. 승인된 검증 환경에서 `TESLA_GPS_TRIAL_ENABLED=true`와 기존 다중 전송 설정 `TESLA_MULTI_STOP_MODE=enabled`, `TESLA_MULTI_STOP_SEND_ENABLED=true`가 필요하다. Tesla에 로그인해 내비 전송 권한을 승인하고 차량을 선택하면 **코스 상세 → 차량 내비로 연결 → GPS 단계별 실차 검증**이 표시된다.

1. 정차한 상태에서 코스를 열고 **단계별 테스트 준비 또는 이어 보기**를 누른다. 도로 검증 티켓의 방문 순서에서 출발지를 빼고 경유지·목적지·복귀 지점을 사용한다.
2. 선택 차량과 예정 JSON을 확인한다. 첫 명령의 기본값은 `0`, 이후는 `2`다. 전송 전 각 명령의 **GPS order (실험값)**에서 `0`, `1`, `2`를 선택할 수 있다. 숫자별 차량 동작은 실차 관찰로 기록한다. 경로 대체 가능성에 동의하고 **첫 목적지 전송**을 누른다.
3. API가 수락하면 차량 화면에서 내비게이션 화살표를 눌러 길 안내를 시작한 후 **길 안내 시작 확인**을 누른다. 기존 위치 권한이 있다면 전송 전·후 차량 데이터를 직접 조회할 수 있다. 새 활성 목적지가 확인돼도 사용자 확인이 있어야 다음 단계가 열린다.
4. **다음 경유지 전송**을 한 번 누르고 기존 목적지 유지와 새 경유지 추가가 모두 화면에 보일 때만 해당 결과를 선택한다. 대체, 장소 카드, 화살표 필요, 변화 없음 또는 오류를 기록하면 다음 단계가 열리지 않는다. 응답이 끊긴 경우 **상태 새로고침**으로 남은 명령 이력을 확인한다.
5. **결과 JSON 복사**로 HTTP 상태, Tesla의 `result`, 안전한 `reason`, 소요 시간, API 수락 여부, 보조 검증과 사용자 관찰을 복사한다. 시험 ID, 방문 순번, GPS order가 별도 필드로 포함된다. 알려진 안전 문자열 외의 Tesla reason은 `REDACTED`로 표시한다. 좌표, 인증 정보, VIN은 내보내기에 포함되지 않는다.

각 단계는 독립 요청이다. 티켓의 기존 최대 5분 유효 기간이 지나면 전송이 잠기며, 이전 테스트를 중단하고 결과를 복사한 뒤 초기화할 수 있다. 새 시험은 사용자가 직접 준비한다. 테스트 중 차량 또는 권한이 바뀌면 전송이 차단된다. 각 전송은 기존 온라인 확인 한 번과 GPS 명령 한 번을 사용하며, 사용자가 누른 보조 확인만 기존 차량 조회를 추가로 사용한다. 프록시가 설정된 환경에서는 기존 단일 GPS 명령 전송 경로를 사용한다. 기존 진단 로그가 활성화되어 있으면 `tesla_gps_trial_command`, `tesla_gps_trial_observation`, `tesla_gps_trial_destination` 이벤트를 같은 테스트 ID로 대조할 수 있다. 공개 SDK의 명령 처리·차량별 동작과 실차 경유지 추가 가능성은 아직 검증 범위에 남아 있다. [Tesla GPS 명령](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands#navigation-gps-request) · [Tesla 활성 목적지 데이터](https://developer.tesla.com/docs/fleet-api/fleet-telemetry/available-data)

2026-11-19. 기준: 원격 main `6cae5f6`, 작업 브랜치 `codex/tesla-multi-navigation`. 운영에서는 명시적 승인 후 전송을 허용하며 테스트 Worker는 dry-run 모드를 사용한다. 실제 차량 명령은 **COMMAND_NOT_SENT**다.

## 기존 실차 성공 경로 보존

사용자가 알려준 단일 목적지 실차 성공 이력과 `TESLA_ROAD_VALIDATION.md`의 사용자 관찰을 기준으로 기존 Java `TeslaIntegration` 및 현재 Workers `tesla.ts`/`tesla-client.ts`를 대조했다. 선택 지점의 좌표/명칭을 `navigation_request`의 `share_ext_content_raw`로 전달하는 경로다. Workers도 기존 OAuth 토큰 갱신, `vehicle_cmds`, 선택 차량·소유권 확인, CSRF, 온라인 상태 확인, 전송 시도 선저장, 사용자 차량 화면 확인을 사용한다. 이번 작업에서 실차 성공을 다시 재현했다는 뜻은 아니다.

배포 전 운영 버전은 `7d451e1d-3314-49ac-875c-fb08d6de8501`이다. 해당 버전의 바인딩 이름/설정을 확인했으며 OAuth 바인딩은 있고 `TESLA_COMMAND_PROXY_URL`과 다중 전송 플래그는 없다. 값·토큰·VIN·개인키는 출력하지 않았다. 현재 명령 전송 기본 주소는 기존 북미/아태 Fleet REST 호스트다. Proxy URL이 설정되면 기존 HTTPS origin을 사용한다. 새 프록시, OAuth 앱, 가상 키 등록 또는 키 교체는 하지 않았다.

## 공식 소스 확인과 지원 판정

공식 저장소를 `/tmp/flowad-tesla-vehicle-command`에 복제하여 README, `pkg/proxy/command.go`, `proxy.go`, 관련 테스트, `pkg/vehicle`, `pkg/protocol`, `cmd/tesla-http-proxy`를 확인했다. 공식 저장소는 수정하지 않았다.

- 확인한 main 커밋: `0a582da430c4aca6d397fb6cbed5b4d6bb380125` (2026-11-03).
- 최신 태그: `v0.4.1`, 커밋 `49977a18fd68567501d59e16a6c9e4a8b9348544`. 이것은 실행 중인 프록시 버전의 확인이 아니다. 운영에는 프록시 바인딩 자체가 없다.
- `navigation_request`는 `ErrCommandUseRESTAPI`를 반환하며, `ServeHTTP`가 원래 요청 본문을 REST로 전달한다. 공식 `TestVehicleCommandUseRESTAPIFallsBack`도 이 경로를 검사한다.
- `navigation_waypoints_request`, `navigation_gps_request` 분기는 두 확인 버전 모두 없다. 현재 일반 차량 명령 라우팅은 알 수 없는 명령을 `invalid_command`/400으로 끝내며 모든 미지원 명령을 자동 REST로 보내지 않는다. 일부 프로토콜 미지원 차량의 REST fallback은 별도 분기다. 이 예외로 모든 차종의 지원을 가정하지 않는다.

## 전송 계획

Waypoints는 출발지를 제외한 모든 경유지, 목적지, 복귀 지점의 Google Place ID를 방문 순서로 직렬화한다. 한 번의 요청에 `{"waypoints":"refId:<ID1>,refId:<ID2>"}`를 담는다. 하나라도 빠지면 명령 수는 0이다. GPS는 각 지점에 `{lat,lon,order}`를 생성한다. 이전 기본 방식인 GPS_ORDERED는 첫 지점에 order 0, 이후 지점에 order 2를 지정한다. 이 값은 공개 구현을 기준으로 점검하며 공식 Fleet REST 문서는 복수 정차 순서를 설명한다. 숫자별 의미는 공개 구현을 근거로 하며 실차 동작은 미검증이다. 차량별 최대 정차 수는 미확인이다.

테스트 Worker는 dry-run을 사용한다. 운영 실차 시험은 기존 Fleet REST, 유효한 도로 검증 티켓, 선택 차량, 명령 권한, 전체 장소 확인 및 명시적 전송 승인이 필요하다. API 접수 이후 차량 화면에서 전체 경유지와 순서를 확인한다. GPS로 자동 전환하거나 실패한 명령을 반복하지 않는다.

## Google Maps 장소 매핑

Waypoints 전송 준비 선택 또는 장소 확인 재시도 시에만 공개 OSM POI를 검색한다. 개인 출발·복귀 좌표는 검색 대상에서 제외한다. places.id 마스크로 이름과 지역을 검색해 최대 3개 후보를 받고 location만 조회한다. 도로 접근점에서 10m 이내인 후보가 하나이고 다른 후보가 50m 이상 떨어져야 채택한다. 이름이나 영업장 층은 이 응답으로 검증할 수 없어 전송 전 Google Maps 링크로 확인한다.

서버는 D1에 POI별 ID를 보존하고 좌표 검증 결과는 7일 후 만료시켜 기존 정리 작업에서 삭제한다. POI별 잠금, 전체 동시 작업 2개, 개별 HTTP 3.5초, 코스 처리 45초 제한을 적용한다. 미일치는 하루, 일시 오류는 5분간 재검색을 제한한다.

글로벌 종량제 가격표상 Text Search Essentials (IDs Only)는 무료이고 Place Details Essentials는 월 10,000건까지 무료이며 다음 구간은 1,000건당 US$5다. 과금 계정 전체의 다른 앱 사용량도 고려해야 한다. Flowad 기본 한도는 검색 일 20건·월 600건, 위치 조회 일 60건·월 1,800건이다. Text Search의 location이나 displayName을 추가하면 Pro 과금이 가능하다. [공식 가격표](https://developers.google.com/maps/billing-and-pricing/pricing) · [Places 정책](https://developers.google.com/maps/documentation/places/web-service/policies)

운영자는 Google Cloud Console에서 Places API (New) 전용으로 키를 제한하고 해당 API의 Quotas에서 메서드별 허용 요청량을 조정한다. Billing → Budgets & alerts에서 대상 프로젝트와 Maps 서비스를 선택하고 실제·예상 지출 알림 수신자를 지정한다. 예산 알림은 요청을 차단하지 않는다. 서버 키는 workers 디렉터리에서 `npx wrangler secret put GOOGLE_PLACES_KEY`로 입력한다. 키가 없으면 외부 호출 없이 미설정 상태를 반환한다. Google 장소 정보는 별도 확인 화면에서 사용한다. [할당량과 비용 관리](https://developers.google.com/maps/billing-and-pricing/manage-costs) · [서비스별 약관](https://cloud.google.com/maps-platform/terms/maps-service-terms)
