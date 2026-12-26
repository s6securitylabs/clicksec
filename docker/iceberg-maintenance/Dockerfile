FROM eclipse-temurin:21.0.11_10-jdk-jammy@sha256:dbfd085220ae632a0830166e443747d1ee89e9038d92e3b48c3e5e9d8292b9a7 AS build
COPY iceberg-kafka-connect-runtime-1.11.0/ /dist/
COPY hadoop-mapreduce-client-core-3.4.3.jar /maintenance-deps/hadoop-mapreduce-client-core-3.4.3.jar
COPY MaintenanceAdmissionProbe.java /src/MaintenanceAdmissionProbe.java
COPY MaintenanceCommand.java /src/MaintenanceCommand.java
RUN mkdir -p /out/classes \
    && javac -cp '/dist/lib/*' -d /out/classes /src/*.java \
    && jar --create --date=2026-09-03T00:00:00Z --file /out/clicksec-iceberg-maintenance.jar -C /out/classes io \
    && mkdir -p /out/lib \
    && find /dist/lib -maxdepth 1 -type f -name '*.jar' ! -iname '*kafka*' -exec cp '{}' /out/lib/ ';' \
    && cp /maintenance-deps/hadoop-mapreduce-client-core-3.4.3.jar /out/lib/ \
    && mkdir -p /out/hadoop-doc \
    && cd /out/hadoop-doc \
    && jar -xf /maintenance-deps/hadoop-mapreduce-client-core-3.4.3.jar META-INF/LICENSE.txt META-INF/NOTICE.txt

FROM eclipse-temurin:21.0.11_10-jdk-jammy@sha256:dbfd085220ae632a0830166e443747d1ee89e9038d92e3b48c3e5e9d8292b9a7
COPY --from=build /out/clicksec-iceberg-maintenance.jar /opt/clicksec/maintenance.jar
COPY --from=build /out/lib/ /opt/clicksec/lib/
COPY --from=build /dist/doc/LICENSE /opt/clicksec/LICENSE
COPY --from=build /dist/doc/NOTICE /opt/clicksec/NOTICE
COPY --from=build /out/hadoop-doc/META-INF/LICENSE.txt /opt/clicksec/HADOOP-LICENSE.txt
COPY --from=build /out/hadoop-doc/META-INF/NOTICE.txt /opt/clicksec/HADOOP-NOTICE.txt
COPY entrypoint.sh /opt/clicksec/entrypoint.sh
RUN test -s /opt/clicksec/LICENSE \
    && test -s /opt/clicksec/NOTICE \
    && test -s /opt/clicksec/HADOOP-LICENSE.txt \
    && test -s /opt/clicksec/HADOOP-NOTICE.txt \
    && ! find /opt/clicksec -iname '*kafka*' -print -quit | grep -q .
USER 65532:65532
ENTRYPOINT ["/opt/clicksec/entrypoint.sh"]
