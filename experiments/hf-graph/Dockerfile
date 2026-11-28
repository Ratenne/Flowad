# Build context: this directory plus a pinned input named korea.osm.pbf.
FROM ghcr.io/project-osrm/osrm-backend@sha256:855614a38f464b0558a2ad6eaa7cb8c139f39887da9b38b485ce453c6e6e6124 AS build
WORKDIR /graph
COPY korea.osm.pbf .
ARG PBF_SHA256
RUN echo "$PBF_SHA256  korea.osm.pbf" | sha256sum -c - \
 && osrm-extract -t 2 -p /opt/car.lua korea.osm.pbf \
 && osrm-partition -t 2 korea.osrm \
 && osrm-customize -t 2 korea.osrm \
 && rm korea.osm.pbf \
 && sha256sum korea.osrm.* > SHA256SUMS

FROM ghcr.io/project-osrm/osrm-backend@sha256:855614a38f464b0558a2ad6eaa7cb8c139f39887da9b38b485ce453c6e6e6124
COPY --chown=1000:1000 --from=build /graph /graph
USER 1000:1000
EXPOSE 7860
ENTRYPOINT ["osrm-routed","--algorithm","mld","--mmap=1","--threads","1","--verbosity","WARNING","--max-viaroute-size","20","--max-table-size","32","--max-nearest-size","1","--port","7860","/graph/korea.osrm"]
