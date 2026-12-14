# Tesla WAYPOINTS 테스트 매트릭스

2026-12-14 · 1단계 판정. `준비`는 2단계 구현 가능, `조건부`는 대상 차량과 배포 조건 확인 후 전송 가능, `차단`은 실차 전송 비활성화를 뜻한다. 예상 응답은 판독할 신호이며 관찰 결과가 아니다. 이번 조사에서 모든 실차 케이스는 `NOT_EXECUTED`다. 소스 근거와 로컬 회귀 결과는 각 행과 [구현 보고서](TESLA_WAYPOINTS_IMPLEMENTATION_REPORT.md)에 기록했다.

2단계 로컬 구현에 T-01, T-02A–D, T-03A/B, T-04A–D 및 T-05B–D가 포함됐다. 아래 표는 조사 당시 판정을 보존한다. T-05 최소 구현의 URL에는 명시적 출발지를 넣지 않으며, 앞의 두 장소를 경유지, 마지막 장소를 목적지로 사용한다.

GPS 비교 확장에는 T-06C·D·E가 포함된다. 세 케이스는 검증된 장소 한 곳과 `order:0`을 사용한다. C는 Fleet REST이고 Tesla가 VCP 필요 여부를 `false`로 확인한 차량에서만 전송한다. D와 E는 같은 Custom Proxy의 서명된 INFOTAINMENT Action을 사용한다. D는 Flowad의 공통 매트릭스 `send` 경로를, E는 시험 전용 `POST /api/tesla/navigation/waypoints-trial/navigation_gps_request`를 검증한다. 두 서명 케이스는 Teslemetry 공개 스키마의 `VehicleAction` 태그 53과 같은 GPS 본문을 사용한다. [GPS 와이어 데이터](https://github.com/Teslemetry/tesla-protocol/blob/073fccaf8d4357723dff2d52b71f87d8bf69a2d0/fixtures/golden/navigation_gps_request.json)

서울역, 인천국제공항, 광명역은 기존 Google Places 검색·상세 조회 결과에서 사용자가 실제 장소와 지점을 선택한다. Place ID, 이름, 위·경도 및 조회 시각을 해당 선택에 결합한다. 이 문서에는 임의 ID나 좌표를 등록하지 않았다. 아래 `P1…Pn`은 검증한 Place ID, `latN,lonN`은 해당 장소 좌표다. A그룹에서 마지막 ID가 최종 목적지다. Google URL 비교에서 출발지는 별도로 고정하고 같은 정차점과 최종 목적지를 사용한다.

| ID | 요청 및 실험 목적 | 프로토콜과 지원 근거 | 단계 판정 | 예상 응답과 1단계 결과 |
| --- | --- | --- | --- | --- |
| T-01 | `refId:P1`, 단일 ID 대조군 | VCP WAYPOINTS, PR #443 | 기존 `CASE_1_LANDMARK_SINGLE` 재사용, 실차 조건부 | 외부·내부 VCP 상태와 단일 목적지 화면 확인. 기존 흐름 로컬 통과 |
| T-02A | `refId:P1,refId:P2`, 옵션 생략 | VCP WAYPOINTS, PR #443 | 기존 일반 WAYPOINTS 본문 재사용, 실차 조건부 | VCP와 두 지점 순서 확인. 일반 본문 소스 확인 |
| T-02B | T-02A와 동일한 장소·순서·차량에 옵션 `80/50` | VCP WAYPOINTS, 옵션 의미는 실험 | 기존 `CASE_2_WITH_TRIP_PLAN` 재사용, 실차 조건부 | 옵션 메시지 존재 및 화면 차이 확인. 기존 파서·UI 로컬 통과 |
| T-02C | `refId:P1,refId:P2,refId:P3`, 옵션 생략 | VCP WAYPOINTS, PR #443 | 기존 일반 WAYPOINTS 본문 재사용, 실차 조건부 | 세 지점 순서 및 확인 횟수. PR의 타 차량 보고와 Flowad 일반 본문 확인 |
| T-02D | T-02C에 옵션 `80/50` | VCP WAYPOINTS, 옵션 의미는 실험 | 3개 옵션 조합의 시험 전용 파서 확장, 실차 조건부 | 옵션과 세 지점 반영 확인. 현 시험 Proxy는 옵션과 3 ID 조합을 거부 |
| T-03A | `refId:lat1,lon1,refId:lat2,lon2` | VCP WAYPOINTS, 좌표 해석 가설 | 기존 `CASE_3_COORDINATE_REFID` 재사용, 고정 좌표를 조회 결과로 교체 | VCP 수락·거절 및 화면 확인. 기존 고정 입력 케이스 로컬 통과 |
| T-03B | `refId:lat1,lon1` | VCP WAYPOINTS, 좌표 단일 대조 가설 | 현 파서는 두 좌표 쌍을 요구. 2단계 준비 | 단일 목적지 여부. 스키마는 전송 가능한 문자열 |
| T-04A | `lat1,lon1;lat2,lon2` | VCP WAYPOINTS, 구분자 가설 | 2단계 준비, 실차 조건부 | VCP 응답 및 화면, 차량 파싱 미확인 |
| T-04B | `lat1,lon1,lat2,lon2` | VCP WAYPOINTS, 구분자 가설 | 기존 `RAW_COORDINATES` 생성 재사용, 실차 조건부 | VCP 응답 및 화면, 기존 문자열 생성 확인 |
| T-04C | `lat1,lon1\|lat2,lon2` | VCP WAYPOINTS, 구분자 가설 | 2단계 준비, 실차 조건부 | VCP 응답 및 화면, 차량 파싱 미확인 |
| T-04D | `lat:lat1,lon:lon1;lat:lat2,lon:lon2` | VCP WAYPOINTS, 키 이름·구분자 가설 | 2단계 준비, 실차 조건부 | VCP 응답 및 화면, 차량 파싱 미확인 |
| T-05A | Google Directions URL, 목적지 한 개 | REST `navigation_request`, 공개 URL 및 목적지 공유 | URL 대조군, 최소 구현 뒤 | REST 결과와 단일 목적지 화면, URL 공유 미실행 |
| T-05B | Google Directions URL, 이름 기반 복수 경유지 | REST `navigation_request`, Tesla의 전체 경로 파싱은 가설 | 2단계 준비, 실차 조건부 | REST 응답 후 화면 분류. 공식 URL 규격 확인 |
| T-05C | T-05B의 출발·경유·도착을 좌표로 지정 | REST `navigation_request`, 전체 경로 파싱은 가설 | 2단계 준비, 실차 조건부 | REST 응답 후 화면 분류. 공식 URL 규격 확인 |
| T-05D | T-05B에 대응하는 `waypoint_place_ids` 및 해당 끝점 ID 추가 | REST `navigation_request`, 전체 경로 파싱은 가설 | 2단계 준비, 실차 조건부 | REST 응답 후 화면 분류. 공식 URL과 위치·ID 대응 규격 확인 |
| T-05E | Apple Directions URL, 반복 `waypoint` | REST `navigation_request`, 전체 경로 파싱은 가설 | 후속, 실차 조건부 | REST 응답 후 화면 분류. 공식 URL 규격 확인 |
| T-06A | 공식 Fleet 직접 WAYPOINTS, 동일 장소 | REST, 공식 엔드포인트는 공개 | VCP 필수 대상 `UNSUPPORTED_BY_DOCUMENTATION`, UNKNOWN도 전송 잠금. 명시적으로 지원되는 차량만 검토 | PR은 VCP 필수 대상의 서명 요구 거절을 보고. 이번 직접 호출 없음 |
| T-06B | T-06A와 동일 장소·순서, 서명 전송 | VCP WAYPOINTS, PR #443 | T-02 재사용, 실차 조건부 | VCP와 화면 결과. 기존 서명 경로의 전송 횟수 Go 테스트 통과 |
| T-06C | Fleet 직접 단일 GPS, `{lat,lon,order:0}` | REST, Tesla 공식 | VCP 미필수 차량만 실차 조건부 | 수락 시 단일 목적지. 실차 미실행 |
| T-06D | 동일 GPS 위치, 서명 VCP | VCP, Teslemetry 태그 53·fixture | Custom Proxy capability 검증 후 실차 조건부 | 골든 데이터와 가상 Fleet에서 검증. 실차 미실행 |
| T-06E | 승인된 단일 GPS 위치를 Flowad 시험 전용 엔드포인트로 요청 | T-06D와 같은 서명 VCP | Custom Proxy capability 검증 후 실차 조건부. 기존 REST Dry Run은 다시 실행 | 내부 액션 상태 및 단일 목적지 화면. 실차 미실행 |
| T-07A | 태그 106 단일 좌표·목적지 | 커뮤니티 스키마 있음 | 후순위, 대상 Fleet 지원 `SOURCE_UNVERIFIED` | 실차 차단. wire 및 단일 메시지 구조 확인 |
| T-07B | 태그 106에 복수 목적지 | 커뮤니티 스키마에 단일 목적지 필드 | 다중 계약 `SOURCE_UNVERIFIED` | 실차 차단. 반복 필드와 사용 사례 미확인 |
| T-08A | 태그 69 경로 관련 액션 | 커뮤니티 스키마의 빈 메시지 | 의미·실차 지원 `SOURCE_UNVERIFIED` | 실차 차단. 경로 수정 근거 미확인 |
| T-08B | 태그 69 다중 경로 | 커뮤니티 스키마의 빈 메시지 | 다중 계약 `SOURCE_UNVERIFIED` | 실차 차단. 다중 경로를 표현할 필드 없음 |

T-02A/B와 T-02C/D는 각 쌍에서 차량·펌웨어·입력·순서·실행 전 활성경로 상태를 고정하고 옵션 포함 여부만 바꾼다. 주소·좌표·ID 증거가 바뀌면 다시 Dry Run 한다. T-03과 T-04는 문자열 생성 및 직렬화로 가설을 좁힌 뒤, 해당 환경의 실차 게이트와 승인 절차를 통과한 회차만 실행한다.

T-05 계열의 차량 관찰은 전체 경로, 단일 목적지, 일부 경유지, URL만 표시, 브라우저 열림, 알 수 없는 장소, 화면 무반응, API 오류로 구분한다. 성공 판정은 [실차 가이드](TESLA_WAYPOINTS_REAL_VEHICLE_GUIDE.md)를 따른다. Custom Payload, 이력 필터, CSV와 확장 시뮬레이터 시나리오는 최소 검증 이후로 둔다. [프로토콜 및 출처](TESLA_WAYPOINTS_PROTOCOL_RESEARCH.md)
