ARG BASE_APP_IMAGE
ARG COLLECTOR_IMAGE
FROM ${COLLECTOR_IMAGE} AS collector
FROM ${BASE_APP_IMAGE}
ARG CLICKSEC_RELEASE_REVISION
ARG COMPILED_MANIFEST_SHA256
ARG CLICKSEC_RELEASE_VERSION=0.2.0-dev.3
ENV CODE_VERSION=${CLICKSEC_RELEASE_REVISION}
ENV OTEL_RESOURCE_ATTRIBUTES="service.version=${CLICKSEC_RELEASE_REVISION}"
LABEL io.clicksec.product-proof.api-source="" \
      io.clicksec.application-proof.source="" \
      org.opencontainers.image.revision="${CLICKSEC_RELEASE_REVISION}" \
      org.opencontainers.image.version="${CLICKSEC_RELEASE_VERSION}" \
      io.clicksec.build.compiled-manifest="${COMPILED_MANIFEST_SHA256}" \
      io.clicksec.build.runtime-reuse="Pinned f8 dependencies; current API and rebuilt UI; pinned Collector"
COPY --chown=node:node api-build/ /app/packages/api/build/
USER root
RUN rm -rf /app/packages/app /app/packages/common-utils/dist
USER node
COPY --chown=node:node common-dist/ /app/packages/common-utils/dist/
COPY --chown=node:node app-standalone/ /app/packages/app/
COPY --chown=node:node app-static/ /app/packages/app/packages/app/.next/static/
COPY --chown=node:node app-public/ /app/packages/app/packages/app/public/
COPY --from=collector --chmod=0555 /otelcontribcol /opt/clicksec/bin/otelcol-hyperdx
