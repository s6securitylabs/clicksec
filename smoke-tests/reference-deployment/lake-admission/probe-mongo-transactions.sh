#!/usr/bin/env bash
set -euo pipefail

container="clicksec-p8-admission-mongo"

cleanup() {
    docker rm -f "${container}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if docker container inspect "${container}" >/dev/null 2>&1; then
    echo "BLOCKED scratch container already exists: ${container}" >&2
    exit 1
fi

docker run -d --name "${container}" --hostname "${container}" \
    mongo:5.0.32-focal@sha256:3b6c281e1c0825d34b28e503b0bc97174132a283eeb79d402bd3893944cf9fd7 mongod --replSet clicksec-p8-admission \
    --bind_ip_all --port 27017 >/dev/null

ready=0
for _ in $(seq 1 60); do
    if docker exec "${container}" mongo --quiet --eval 'db.runCommand({ping:1}).ok' \
        2>/dev/null | grep -qx 1; then
        ready=1
        break
    fi
    sleep 1
done
[ "${ready}" -eq 1 ] || {
    echo "BLOCKED MongoDB did not accept a local connection" >&2
    exit 1
}

docker exec "${container}" mongo --quiet --eval \
    'rs.initiate({_id:"clicksec-p8-admission",members:[{_id:0,host:"clicksec-p8-admission-mongo:27017"}]})' \
    >/dev/null

primary=0
for _ in $(seq 1 60); do
    if docker exec "${container}" mongo --quiet --eval \
        'db.isMaster().ismaster ? 1 : 0' 2>/dev/null | grep -qx 1; then
        primary=1
        break
    fi
    sleep 1
done
[ "${primary}" -eq 1 ] || {
    echo "BLOCKED MongoDB replica set did not elect a primary" >&2
    exit 1
}

transaction_result="$(docker exec "${container}" mongo --quiet --eval '
const session = db.getMongo().startSession();
const control = session.getDatabase("clicksec_phase8_admission");
session.startTransaction();
control.operations.insertOne({_id:"operation-a",teamId:"team-a",state:"requested",stateVersion:1});
control.history.insertOne({_id:"history-a",teamId:"team-a",operationId:"operation-a",stateVersion:1});
control.outbox.insertOne({_id:"command-a",teamId:"team-a",operationId:"operation-a",kind:"quiesce",status:"intent"});
session.commitTransaction();

session.startTransaction();
control.history.insertOne({_id:"history-aborted",teamId:"team-a",operationId:"operation-a",stateVersion:2});
control.outbox.insertOne({_id:"command-aborted",teamId:"team-a",operationId:"operation-a",kind:"apply",status:"intent"});
session.abortTransaction();

const committed = control.operations.countDocuments({_id:"operation-a"}) === 1 &&
  control.history.countDocuments({_id:"history-a"}) === 1 &&
  control.outbox.countDocuments({_id:"command-a"}) === 1;
const aborted = control.history.countDocuments({_id:"history-aborted"}) === 0 &&
  control.outbox.countDocuments({_id:"command-aborted"}) === 0;
print(committed && aborted ? "PASS" : "FAIL");
session.endSession();
')"

[ "${transaction_result}" = "PASS" ] || {
    echo "BLOCKED MongoDB atomic history/outbox contract failed: ${transaction_result}" >&2
    exit 1
}

echo "PASS MongoDB replica-set transaction atomically commits operation/history/pre-call intent"
echo "PASS abort leaves neither history nor command intent"
