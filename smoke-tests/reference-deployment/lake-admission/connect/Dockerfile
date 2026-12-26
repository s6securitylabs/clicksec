FROM apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837

USER root
COPY iceberg-kafka-connect-runtime/lib/ /opt/kafka/plugins/iceberg/
COPY iceberg-kafka-connect-runtime/doc/LICENSE /opt/kafka/licenses/iceberg/LICENSE
COPY iceberg-kafka-connect-runtime/doc/NOTICE /opt/kafka/licenses/iceberg/NOTICE
RUN test -s /opt/kafka/licenses/iceberg/LICENSE \
    && test -s /opt/kafka/licenses/iceberg/NOTICE \
    && test -s /opt/kafka/plugins/iceberg/iceberg-kafka-connect.jar
USER appuser
