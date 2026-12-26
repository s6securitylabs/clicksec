#!/usr/bin/env sh
set -eu

exec java -cp '/opt/clicksec/maintenance.jar:/opt/clicksec/lib/*' \
  io.clicksec.lake.admission.MaintenanceAdmissionProbe "$@"
