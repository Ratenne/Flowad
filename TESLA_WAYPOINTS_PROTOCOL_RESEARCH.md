# Tesla WAYPOINTS 프로토콜 조사

2026-12-14 · 17장 1단계 · 공개 문서와 소스, 배포 메타데이터 및 읽기 전용 HTTP 응답 기준.

## PR #443과 필드 90

GitHub API는 PR #443을 `open`, `merged=false`, `merged_at=null`로 반환했다. 공식 최신 릴리스는 `v0.4.1`이며, 공식 기본 브랜치 `c5bdbc35ed54bd62d68b0db997c189b6fdffbf2f`의 `CarServer.VehicleAction`과 HTTP 프록시에는 WAYPOINTS 분기가 없다. Flowad의 Go 모듈은 표면상 v0.4.1을 요구하나 `replace`로 PR head `281b3a70caaef258e2f7dfe0136a2a192b8cb017`의 포크를 실제 빌드한다. Protobuf 원본과 생성된 Go 파일은 그 모듈에 있다. [공식 릴리스](https://github.com/teslamotors/vehicle-command/releases/latest) · [PR 및 시험 보고](https://github.com/teslamotors/vehicle-command/pull/443) · [포크 스키마](https://github.com/matthieu6010/vehicle-command/blob/281b3a70caaef258e2f7dfe0136a2a192b8cb017/pkg/protocol/protobuf/car_server.proto) · [Flowad go.mod](deploy/tesla-waypoints-proxy/go.mod)

| 상위 메시지 | 필드 | 태그 / wire type | 의미 |
| --- | --- | --- | --- |
| `CarServer.Action` | `vehicleAction` | 2 / 2 | 차량 액션 |
| `CarServer.VehicleAction` oneof | `navigationWaypointsRequest` | 90 / 2 | `NavigationWaypointsRequest` 메시지. 필드 키 `d2 05` |
| `NavigationWaypointsRequest` | `waypoints` | 1 / 2 | 단일 문자열. PR 예시는 쉼표로 연결한 `refId:<Google Place ID>`의 순서 있는 목록 |
| 같은 메시지 | `trip_plan_options` | 2 / 2 | 생략 가능한 중첩 메시지 |
| `TripPlanOptions` | `destination_start_soe` | 1 / 0 | proto3 비 optional `int32` |
| 같은 메시지 | `destination_arrival_soe` | 2 / 0 | proto3 비 optional `int32` |

PR 작성자는 펌웨어 **2026.14.1 Model 3**에 세 장소가 순서대로 표시됐고 필요 시 Supercharger가 추가됐다고 보고했다. PR 본문과 공개 댓글에서 시험 국가, 차량 시장, 지도 공급자의 지역별 처리 방식은 확인되지 않는다. 한국 Google Places 조회 성공과 차량의 Place ID 해석은 각각 검증해야 한다. 마지막 항목을 최종 목적지로 취급한다는 설명은 PR에 있다. 실제 한국 차량의 장소 수 상한과 확인 팝업 동작은 미확인이다. [PR #443](https://github.com/teslamotors/vehicle-command/pull/443)

옵션 단위는 PR 함수 주석에서 **정수 percent**라고 설명한다. 의미는 코드의 필드명과 PR 작성자 설명 수준이며, Tesla 공인 단위·범위·상호 제약·기본값의 근거는 확인되지 않았다. 포크는 두 값이 모두 0이면 옵션 메시지 자체를 만들지 않는다. proto3 기본 직렬화에서 0인 스칼라는 생략된다. 옵션 없음과 빈 중첩 메시지, `80/50`을 가진 중첩 메시지는 wire 수준에서 구별된다. 빈 중첩 메시지를 의도적으로 전달하는 케이스는 기존 포크 helper로 표현할 수 없다. PR의 HTTP 래퍼는 상위 JSON 키 두 개를 읽고, Flowad는 `trip_plan_options` 객체를 읽는다. Flowad 시험 브랜치 Go 검증은 옵션 포함 시 Place ID 정확히 2개와 각 값 1–100을 요구한다. 이 범위는 앱 검증 정책이다. `80/50`은 고정 비교용 실험값으로 사용한다. [포크 helper](https://github.com/matthieu6010/vehicle-command/blob/281b3a70caaef258e2f7dfe0136a2a192b8cb017/pkg/vehicle/navigation.go) · [프록시 파서](deploy/tesla-waypoints-proxy/main.go)

## 인증, REST 및 VCP

- Fleet 명령은 OAuth Bearer, 앱과 차량에 대한 적절한 권한 및 명령별 요구사항이 적용된다. 서명 경로는 앱의 등록된 가상 키, 선택 차량의 페어링 및 세션이 필요하다. Flowad는 `vehicle_cmds`를 검사하고 HMAC으로 Worker–Proxy 요청을 인증한다. Proxy는 별도의 차량 VCP 세션에서 INFOTAINMENT Action을 차량에 맞춰 인증한 뒤 Fleet `POST /api/1/vehicles/{vin}/signed_command`로 전달한다. 세션 요청도 같은 엔드포인트를 사용할 수 있으므로 서명 Action과 별도로 센다. [Fleet 인증](https://developer.tesla.com/docs/fleet-api/authentication/overview) · [가상 키](https://developer.tesla.com/docs/fleet-api/virtual-keys/overview) · [VCP 프로토콜](https://github.com/teslamotors/vehicle-command/blob/c5bdbc35ed54bd62d68b0db997c189b6fdffbf2f/pkg/protocol/protocol.md) · [Flowad 전송](deploy/tesla-waypoints-proxy/vcp.go)
- 대상별 `POST /api/1/vehicles/fleet_status`의 `vehicle_command_protocol_required`와 `firmware_version`을 확인한다. Flowad 시험의 기존 사전 점검은 차량 상세 `state=online`과 사용자의 정차 확인이다. 두 차량의 실제 VCP 요건, 펌웨어, 페어링 및 보안 상태는 이번에 조회하지 않았다. 생산국, 모델 연식, OAuth Region은 독립 항목이다. [Fleet 차량 엔드포인트](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-endpoints#fleet-status) · [Flowad 시험 라우트](workers/src/tesla-waypoints-trial.ts)
- WAYPOINTS와 GPS는 공식 Fleet 명령 목록에 있다. PR 작성자는 VCP 필요 차량의 WAYPOINTS 직접 요청에서 프로토콜 요구 오류를 보고했다. 해당 차량이나 VCP 요건이 UNKNOWN인 차량의 미서명 WAYPOINTS 비교는 차단한다. GPS REST는 `{lat,lon,order}` 한 지점 요청이며, 기존 Flowad는 단일 GPS에 `order:0`을 사용하고 구성에 따라 Fleet 또는 별도 일반 Proxy를 선택한다. 확인한 공식 Go Proxy 버전에는 GPS 서명 매핑이 없다. Teslemetry의 커뮤니티 정의에는 `VehicleAction.navigationGpsRequest=53`과 GPS golden fixture, Python INFOTAINMENT 구현이 있다. 이 자료는 T-06D의 오프라인 교차 검증 근거다. Flowad의 서명 경로 및 두 한국 차량 지원은 미확인이다. [Tesla 명령](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands) · [공식 프록시 매핑](https://github.com/teslamotors/vehicle-command/blob/c5bdbc35ed54bd62d68b0db997c189b6fdffbf2f/pkg/proxy/command.go) · [Teslemetry GPS fixture](https://github.com/Teslemetry/tesla-protocol/blob/073fccaf8d4357723dff2d52b71f87d8bf69a2d0/fixtures/golden/navigation_gps_request.json)
- Tesla는 PIN to Drive를 주행 전 PIN 요구로 설명하고 Valet에서는 집·직장 탐색, 음성 명령 등에 제한을 둔다. 검토한 공식 문서와 PR에서 WAYPOINTS 수락을 위해 둘 중 하나의 해제가 필요하다는 근거는 찾지 못했다. 화면에서 현재 설정과 차량 상태를 기록하고 변경 없이 결과를 비교한다. [PIN to Drive 명령 설명](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands#set-pin-to-drive) · [Tesla Valet 매뉴얼](https://www.tesla.com/ownersmanual/modely/en_us/GUID-A2D0403E-3DAC-4695-A4E6-DC875F4DEDC3.html#VALLETMODE)

## navigation_request와 URL 공유

공식 Fleet 문서는 `POST /api/1/vehicles/{vin}/command/navigation_request`를 안내하고, 공식 Go 프록시는 이 명령을 `ErrCommandUseRESTAPI`로 분류한다. Teslemetry의 현행 Fleet Python 구현에서 보내는 JSON은 아래와 같다. 숫자 Unix 밀리초는 이 구현의 규격이며, 레거시 timdorr 예시에는 문자열에 담긴 초 단위 값도 있다. Tesla 공개 명령 페이지에서 각 JSON 키의 필수 여부 및 허용 범위를 독립 확인하지 못했다. 현재 Flowad Worker 명령 allowlist는 GPS만 허용하므로 기존 문서의 주소 공유 경로는 과거 동작 근거로 사용한다. [Fleet 명령](https://developer.tesla.com/docs/fleet-api/endpoints/vehicle-commands#navigation-request) · [Teslemetry Fleet 구현](https://github.com/Teslemetry/python-tesla-fleet-api/blob/3fc79b972169882b821ca39667ff541ae5300c07/tesla_fleet_api/tesla/vehicle/fleet.py#L216-L235) · [timdorr Sharing](https://github.com/timdorr/tesla-api/blob/08ad7b1b41ef1b35900e21fda660712568fd30b9/docs/vehicle/commands/sharing.md) · [현재 Worker](workers/src/tesla-client.ts)

```json
{
  "type": "share_ext_content_raw",
  "value": { "android.intent.extra.TEXT": "<주소 또는 지도 URL>" },
  "locale": "ko-KR",
  "timestamp_ms": 1797210000000
}
```

위 시간은 자료형 설명용이다. 실제 시험에서는 요청 시각을 사용한다. Google Directions는 `/maps/dir/?api=1`, `origin`, `destination`, `waypoints`, `travelmode=driving`을 사용한다. 순서 있는 목록은 `|`로 결합하고 한 번 인코딩한다. `waypoint_place_ids`는 같은 수와 순서의 `waypoints`를 동반하며, 양 끝점 ID를 쓸 경우 `origin_place_id`와 `destination_place_id`를 각 대응 파라미터와 함께 보낸다. Apple 통합 링크는 `https://maps.apple.com/directions`와 `source`, `destination`, 반복 `waypoint`, `mode=driving`을 쓴다. 지도 URL의 유효성과 Tesla 순정 내비의 다중 경유지 파싱은 별개다. Home Assistant 공개 통합은 목적지 보내기와 서명 구성을 문서화하고 다중 URL 파싱을 보증하지 않는다. [Google Maps URLs](https://developers.google.com/maps/documentation/urls/get-started#directions-action) · [Apple 통합 Maps URLs](https://developer.apple.com/documentation/mapkit/unified-map-urls) · [Home Assistant Tesla Fleet](https://www.home-assistant.io/integrations/tesla_fleet/)

## VCP 응답

1. Fleet 성공 응답의 JSON `response`는 Base64 인코딩된 `UniversalMessage.RoutableMessage`다. Go의 `json.Unmarshal`이 `[]byte`로 디코딩한다. 실제 HTTP 상태 및 응답 유무는 각각 보존할 수 있다.
2. 외부 메시지의 `signedMessageStatus`(12)는 `MessageStatus`다. `operation_status`(1)와 `signed_message_fault`(2)가 있으며, 이들은 라우팅/서명 계층의 상태다. 메시지 자체가 없을 때 getter의 기본값 0을 수락이나 성공으로 해석하면 안 된다. 현재 Flowad의 `responseFault`는 SDK 처리 전 파싱한 값이며 응답 인증의 증거가 아니다.
3. SDK dispatcher는 요청 UUID/라우팅 핸들러와 일치하는 응답을 찾아 `decrypt`를 수행한다. 암호화 응답의 인증 실패·재생은 폐기된다. 평문에서는 복호화가 수행되지 않으므로, 이 경우에도 일괄 `VERIFIED`를 부여할 근거가 없다. `vehicle.Send`는 라우팅 오류를 검사한 뒤 `protobuf_message_as_bytes`를 반환한다.
4. INFOTAINMENT 명령의 그 내부 payload는 `CarServer.Response`이며 `actionStatus`(1)의 `result`와 `result_reason`을 사용한다. `VCSEC.CommandStatus`는 VCSEC 도메인 메시지다. SDK의 `getCarServerResponse`가 내부 응답을 언마셜하고 `OPERATIONSTATUS_ERROR`를 명령 오류로 반환한다. 현재 helper는 `actionStatus` 미존재를 별도로 확인하지 않고 getter 기본값으로 통과할 수 있으며 `NavigateToWaypoints*`는 응답 객체를 버린다. 2단계에서 실제 필드 존재와 인증 처리 결과를 확인해 노출해야 한다.
5. HTTP 200, 프록시의 `result:true`, 외부 오류 없음, 내부 액션 수락, 순정 내비 화면 반영은 각각 별도로 기록한다. Protobuf/Base64 형식 오류 또는 상태 부재는 각각 파싱 실패 또는 UNKNOWN 근거로 남긴다. [VCP 규격](https://github.com/teslamotors/vehicle-command/blob/c5bdbc35ed54bd62d68b0db997c189b6fdffbf2f/pkg/protocol/protocol.md) · [RoutableMessage](https://github.com/teslamotors/vehicle-command/blob/c5bdbc35ed54bd62d68b0db997c189b6fdffbf2f/pkg/protocol/protobuf/universal_message.proto) · [CarServer 디코더](https://github.com/matthieu6010/vehicle-command/blob/281b3a70caaef258e2f7dfe0136a2a192b8cb017/pkg/vehicle/infotainment.go) · [Flowad Connector](deploy/tesla-waypoints-proxy/vcp.go)

## 추가 필드 69·106

Teslemetry 커밋 `073fccaf8d4357723dff2d52b71f87d8bf69a2d0`에 두 필드가 `TESLEMETRY-EXT`로 존재한다. 동일 스키마를 Tesla 공식 main 및 현재 핀된 PR의 `VehicleAction`에서는 찾지 못했다. 필드 존재에 대한 커뮤니티 소스는 확보했고, 대상 차량에서 인증된 Fleet 전송이 작동한다는 근거는 미확인이다. [Teslemetry car_server.proto](https://github.com/Teslemetry/tesla-protocol/blob/073fccaf8d4357723dff2d52b71f87d8bf69a2d0/proto/command/car_server.proto)

| 태그 | 상위 메시지와 구조 | 판단 |
| --- | --- | --- |
| 106 / wire 2 | `VehicleAction.navigationGpsDestinationRequest` → `NavigationGpsDestinationRequest`. `double lat=1`, `double lon=2`는 wire 1, `string destination=3`은 wire 2, `RemoteNavTripOrder_E order=4`는 wire 0 | 좌표 한 쌍과 목적지 한 개. enum은 Replace=0, Prepend=1, Append=2로 한 목적지 삽입 위치를 표현한다. 한 액션 내 복수 목적지 필드, 현재 Fleet 서명 구현 및 실차 사용 사례는 미확인이다. |
| 69 / wire 2 | `VehicleAction.navigationRouteAction` → `NavigationRouteAction {}` | 공개 정의는 빈 메시지다. 경로 수정 의미, 대상 지점, 다중 경로 설정 및 실차 사용 사례는 확인되지 않았다. |

## Trip Planner와 공식 앱

| 경로 | 공개 근거 | 판정 |
| --- | --- | --- |
| `POST /trip-planner/api/v1/tripplan` | timdorr는 앱/Owner API 사례와 인증 표시를 문서화한다. 요청에 `car_type`, `car_trim`, VIN, 출발·도착 좌표 문자열, 0–1 `origin_soe` 예시가 있다. 응답 예시는 `polylines`, `stops` 및 충전·주행 집계, 정차점 `id`, `trt_id`, 주소·좌표를 포함한다. | 현행 공개 Fleet 엔드포인트 목록에서 확인되지 않았다. 접근성, 허용되는 토큰, 별도 경로 ID의 계약, 정차점 ID에서 WAYPOINTS `refId`로의 변환 근거는 미확인이다. |
| `POST /api/1/vehicles/driving_plan` | 커뮤니티 Owner API 목록에 인증 필요로 등재돼 있다. | 현행 공개 Fleet 지원, 요청·응답 구조, 경유지/경로 식별자·주소·좌표와 WAYPOINTS 연계는 미확인이다. |

공식 Tesla 앱의 **Edit Trip → Add Stop → Send to Car** 동작은 차량 매뉴얼에서 확인할 수 있다. 이 UI가 사용한 서버 요청, 서드파티에 해당 기능을 제공하는 인증 계약, Trip Planner 식별자의 재사용 및 한국 지도 처리 방식은 확인되지 않았다. Trip Planner 응답의 분수 SOE와 차량 Action의 실험용 정수 SOE는 별도 스키마로 다룬다. 두 비공개 후보 엔드포인트는 호출하지 않았다. [timdorr Trip Planner](https://github.com/timdorr/tesla-api/blob/08ad7b1b41ef1b35900e21fda660712568fd30b9/docs/api-basics/tripplan.md) · [Owner API 목록](https://github.com/timdorr/tesla-api/blob/08ad7b1b41ef1b35900e21fda660712568fd30b9/ownerapi_endpoints.json) · [Tesla 지도 매뉴얼](https://www.tesla.com/ownersmanual/modely/en_us/Owners_Manual.pdf#page=174)
