FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/workers
COPY workers/package.json workers/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY workers/wrangler.simulator.jsonc ./
COPY workers/src ./src
COPY workers/data/google-place-mappings.json ./data/
COPY backend/src/main/resources/anchors.json backend/src/main/resources/courses.json ../backend/src/main/resources/
COPY workers/migrations ./migrations
COPY workers/simulator-migrations ./simulator-migrations
COPY deploy/tesla-waypoints-proxy/config ../deploy/tesla-waypoints-proxy/config
COPY dist ../dist
ENV WRANGLER_SEND_METRICS=false
CMD ["sh","-ec","npx --no-install wrangler d1 migrations apply TESLA_SIMULATOR_DB --local --config wrangler.simulator.jsonc && exec npx --no-install wrangler dev --local --ip 0.0.0.0 --port 8787 --config wrangler.simulator.jsonc --log-level error"]
