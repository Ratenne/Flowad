# HF 전국 MLD 재시작 실험

운영 Worker 설정과 분리된 실험이다. Gradio 후보는 기존 Space 커밋 `9ab77e6`에 패치를 적용한다. OSRM v5.27.1, car.lua, 전국 PBF의 조합별로 그래프를 한 번 생성한다. 입력을 갱신하면 별도 버전으로 다시 빌드한다.

## 재현

1. Geofabrik South Korea PBF를 임시 Docker 빌드 컨텍스트에 `korea.osm.pbf`로 저장하고 SHA-256을 기록한다. 이 폴더의 Dockerfile과 .dockerignore를 같은 위치에 복사한다.
2. `docker build --build-arg PBF_SHA256=<확인한 해시> -t flowad-graph:candidate <컨텍스트>`를 실행한다. 최종 이미지에는 MLD 산출물과 체크섬이 포함된다. 컨테이너 시작 명령은 osrm-routed 하나다.
3. `python3 bench-local.py`는 새 로컬 컨테이너 시작부터 첫 정상 Route까지 측정한 뒤 해당 컨테이너를 제거한다. 이미지 다운로드·이미지 빌드·HF 스케줄링은 이 수치에 포함되지 않는다.
4. `./stage-gradio.sh <새 디렉터리>`는 그래프와 Linux x64 실행 파일을 포함하는 별도 Gradio 후보를 생성한다. 배포나 기존 Space 재시작은 수행하지 않는다. 공개 데이터 출처는 © OpenStreetMap contributors, ODbL, 배포처는 Geofabrik이다. 배포 시 고정한 PBF의 날짜와 해시, 데이터 라이선스를 함께 제공한다.
5. 별도 후보가 SLEEPING인 것을 Hub runtime API에서 확인한 후 `python3 probe.py https://<후보>.hf.space`를 한 번 실행한다. 절전 시각·원인을 별도 기록한다. 47시간 자체 요청은 이 후보에서 기본적으로 꺼져 있다. 자연 절전 실험 중 외부 가용성 프로브도 보내지 않는다.
6. `python3 compare.py <기준 OSRM origin> <후보 OSRM origin>`은 공개 서울·부산·제주 좌표를 같은 순서로 보내고 각 스냅, 구간 수, 거리와 100m 검증을 비교한다. 불일치나 서버 오류는 실패로 보고한다.

## 그래프 보관 선택

Space 저장소에 graph/를 포함하면 실행 시 외부 그래프 다운로드가 없고 앱·데이터 버전을 함께 고정할 수 있다. 최초 이미지 생성과 새 머신 배치에는 전송 비용과 시간이 든다. 이 실험의 무료 Space는 1GB 제한으로 원본 그래프 전체를 수용하지 못했다. 별도 공개 데이터셋에 약 904MB의 압축 그래프를 두는 방식도 구현했다. 시작 시 고정 커밋의 압축 파일들을 Hub 캐시에서 찾고, 캐시가 비어 있으면 내려받는다. 각 파일의 해시를 검증하고 압축을 푼 뒤 osrm-routed를 실행한다. 새 머신에서는 다운로드와 압축 해제 시간이 포함된다. 빌드에서 풀어둔 그래프를 제공하는 환경이라면 `FLOWAD_GRAPH_DIR`로 지정할 수 있다.

압축 후보는 `tar -cf - -C <후보-디렉터리> <graph/ 아래 파일 목록> | zstd -3 -o graph-1.tar.zst`를 파일 그룹마다 실행해서 만든다. 각 그래프 구성 파일과 체크섬 목록이 정확히 한 압축 파일에 포함되도록 구성한다. Space 앱과 같은 위치에 `graph-release.json`을 두고 `repository`, `revision`, `archives`를 채운다. 각 `archives` 항목은 `filename`과 `sha256`을 포함한다. Gradio 환경에는 `zstandard==0.25.0`을 설치한다.

[HF Space 빌드 시 파일 준비](https://huggingface.co/docs/hub/spaces-config-reference#reference) · [Geofabrik 대한민국](https://download.geofabrik.de/asia/south-korea.html) · [OSM 라이선스](https://www.openstreetmap.org/copyright)

## 2026-11-28~29 검증 결과

입력 PBF SHA-256은 `7f9deb852c60495fa3049a48747192ac41bab60d4a968c8ab6679a48f82f3de7`이다. 26개 그래프 파일의 SHA-256을 검증하고 약 1.7 GiB를 준비했다.

| 검증 | 결과 |
| --- | --- |
| 기존 HF에서 절전 상태를 관측한 뒤 첫 경로 | HTTPS 측정 구간 234.15초. 자동 절전에 들어간 이유와 시각은 미확인 |
| 로컬 ARM Docker에서 첫 경로, 3회 | 0.396초, 0.163초, 0.143초. 이미 내려받은 이미지 기준 |
| 로컬 전국 표본 | 6개 지역 Route 및 Table, 22점 Table 포함 13건 통과 |
| 기존 HF와 로컬 후보·테스트 Space 비교 | 서울 2,977.9m, 부산 18,481.6m, 제주 3,393.2m. 세 왕복 모두 100m 스냅 검증 통과, 스냅 좌표와 총거리 차이 0 |
| 운영 Worker readiness | HTTP 503 `INVALID_PROVIDER_RESPONSE`. 현재 HF 공급자의 Nearest는 직접 요청에서 HTTP 404 |
| 로컬 Worker와 실제 OSRM·테스트 Space | 각각 readiness·verify·resolve HTTP 200. 로컬 서명 테스트 코스의 출발·풍경 경유지·목적지·복귀 순서 보존 |
| 테스트 Space 최초 배포 | 빌드 중 프로브 시작부터 첫 정상 Route까지 93.41초 |
| 테스트 Space 수동 재시작 | 재시작 클릭 26.13초 후 HTTP 오류 관측, 30.04초 후 `RUNNING` 및 정상 Route 확인 |
| 테스트 Space HTTP | Route, Nearest, 22×22 Table 통과 |
| Flowad CI | Worker 테스트 238건과 프런트엔드 검사 통과 |

배포한 Space 커밋은 `5326e0274e0dbdf41a4828aa078658fe9dcbf322`이다. 사용한 그래프 파일은 데이터셋 커밋 `3ddce7a8eb939c338e200e7958eaf79c83b97432`에 고정했다. [테스트 Space](https://huggingface.co/spaces/Ratenne/flowad-osrm-prebuilt) · [그래프 데이터셋](https://huggingface.co/datasets/Ratenne/flowad-south-korea-mld)

로컬 압축 파일 네 개의 해시 검증과 압축 해제에는 4.75초가 걸렸다. 로컬 시간에는 Space 스케줄링과 다운로드가 제외된다. 과거 Render는 비교 요청에서 HTTP 403 또는 타임아웃을 반환해 결과 대조를 완료하지 못했다. 기존 운영 HF 공급자와는 세 왕복의 순서와 거리를 비교했다.

자연 절전 후 복구는 별도 기록이 필요하다. 마지막 테스트 후 자체 요청을 끈 상태에서 Hub 런타임 API로 `SLEEPING`만 관찰한다. 절전 상태를 확인한 시점에 `probe.py`를 한 번 실행한다. 수동 재시작 실측은 자연 절전 결과에 포함하지 않는다.
