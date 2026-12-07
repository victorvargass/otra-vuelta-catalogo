FROM node:22-bookworm-slim

# Import during the build so a sleeping service keeps its catalog in the image.
COPY server/import-catalog.py server/refresh-catalog.sh /app/server/
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl python3 util-linux \
    && CATALOG_DATA_DIR=/data CATALOG_IMPORT_ONLY=1 bash /app/server/refresh-catalog.sh \
    && chmod 0444 /data/musicbrainz.sqlite \
    && rm -f /app/server/import-catalog.py /app/server/refresh-catalog.sh /data/refresh.lock \
    && rm -rf /var/lib/apt/lists/*

COPY server/catalog-service.mjs /app/server/catalog-service.mjs
ENV CATALOG_HOST=0.0.0.0 CATALOG_DB=/data/musicbrainz.sqlite PORT=10000
USER node
EXPOSE 10000
CMD ["node", "/app/server/catalog-service.mjs"]
