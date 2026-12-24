# Flowad Tesla Fleet Telemetry 연동 가이드

화면 OFF / 브라우저 종료 상태에서도 차량이 직접 전송하는 위치 스트림(`Location`, `GpsState`, `GpsAccuracyMeters`)만으로 경유지 도착(반경 250m · 연속 2회)을 감지하고 다음 경유지(`C03` 주소 우선 / `C01` GPS 폴백)를 자동 전송하는 B안 구성입니다.

> **비용 원칙:** 백그라운드 위치 추적에 `GET /vehicle_data` 폴링을 절대 사용하지 않습니다.

## 1. 아키텍처
1. Tesla 차량 → 공식 `teslamotors/fleet-telemetry` 서버 (`wss://<TELEMETRY_HOSTNAME>:443`)
2. `fleet-telemetry` → 로컬 포워더 (`http://127.0.0.1:8088/telemetry-ingest`)
3. 포워더(`main.go`)가 `Location`, `GpsState`, `GpsAccuracyMeters`만 추출 후 HMAC-SHA256 서명(`X-Flowad-Telemetry-Signature`)
4. Cloudflare Worker `POST https://ravirgo.com/flowad/api/internal/tesla/telemetry`
5. Worker `evaluateRelayPosition()` → D1 `active_relays` 확인 → 반경 250m 연속 2회 확정 시 다음 경유지 자동 전송

## 2. TLS 인증서 & 가상 키(`ravirgo.com`) 페어링
1. `TELEMETRY_HOSTNAME` (예: `telemetry.ravirgo.com`)용 공인 TLS 인증서(`server.pem`, `server.key`)를 발급하고 `config.json`의 `tls` 경로에 배치합니다.
2. Cloudflare Worker 환경변수 `TELEMETRY_CA_CERT`에 루트/중간 CA PEM(공인 CA 사용 시 생략 가능)을 등록합니다.
3. 차량에 `https://ravirgo.com/.well-known/appspecific/com.tesla.3p.public-key.pem` 공개키가 페어링되어 있어야 합니다.
   - Tesla 앱에서 가상 키 등록 링크(`https://tesla.com/_ak/ravirgo.com`)를 열어 페어링을 완료합니다.

## 3. 환경변수 설정
### Go 포워더 (`deploy/tesla-telemetry`)
- `LISTEN_ADDR`: 기본 `:8088`
- `WORKER_TELEMETRY_URL`: `https://ravirgo.com/flowad/api/internal/tesla/telemetry`
- `TELEMETRY_WEBHOOK_SECRET`: Worker와 동일한 공유 HMAC 비밀키

### Cloudflare Worker (`workers/`)
- `TELEMETRY_WEBHOOK_SECRET`: Go 포워더와 동일한 공유 비밀키 (`wrangler secret put TELEMETRY_WEBHOOK_SECRET`)
- `TELEMETRY_HOSTNAME`: 예) `telemetry.ravirgo.com`
- `TELEMETRY_PORT`: 기본 `443`
- `TELEMETRY_CA_CERT`: 선택(사설/중간 CA PEM)

## 4. D1 마이그레이션
```bash
cd workers
npx wrangler d1 migrations apply flowad-workers-stage2 --remote
```

## 5. 빌드 및 실행
```bash
cd deploy/tesla-telemetry
go test ./...
go build -o flowad-telemetry .
WORKER_TELEMETRY_URL="https://ravirgo.com/flowad/api/internal/tesla/telemetry" \
TELEMETRY_WEBHOOK_SECRET="<SECRET>" \
./flowad-telemetry
```
