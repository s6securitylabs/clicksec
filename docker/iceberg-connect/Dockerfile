FROM apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837

LABEL io.clicksec.iceberg.source="6976e020b894f6a6777704df2b8c4458cb291ae9" \
      io.clicksec.iceberg.distribution-sha256="01cece11fc34030b7ca8d0ef1a3caf7487c82dac93916c8929195aba05cc7360"

USER root
COPY iceberg-kafka-connect-runtime-1.11.0/lib/ /opt/kafka/plugins/iceberg/
COPY iceberg-kafka-connect-runtime-1.11.0/doc/LICENSE /opt/kafka/licenses/iceberg/LICENSE
COPY iceberg-kafka-connect-runtime-1.11.0/doc/NOTICE /opt/kafka/licenses/iceberg/NOTICE
RUN test -s /opt/kafka/licenses/iceberg/LICENSE \
    && test -s /opt/kafka/licenses/iceberg/NOTICE \
    && test -s /opt/kafka/plugins/iceberg/iceberg-kafka-connect-1.11.0.jar
USER appuser
