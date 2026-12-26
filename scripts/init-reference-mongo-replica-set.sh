#!/usr/bin/env bash
set -euo pipefail

mongo_host=${REFERENCE_MONGO_HOST:-db}
mongo_port=${REFERENCE_MONGO_PORT:-27017}
replica_set=${REFERENCE_MONGO_REPLICA_SET:-clicksec-reference-rs}
mongo=(mongo --quiet --host "${mongo_host}:${mongo_port}")

ready=false
for _attempt in $(seq 1 60); do
  if "${mongo[@]}" --eval 'quit(db.adminCommand({ping: 1}).ok ? 0 : 1)' \
    >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 0.5
done
if [[ ${ready} != true ]]; then
  echo 'MongoDB did not become ready for the reference transaction prerequisite' >&2
  exit 1
fi

"${mongo[@]}" --eval "
  try {
    db.adminCommand({replSetGetStatus: 1});
  } catch (error) {
    if (error.code !== 94) throw error;
    const initiated = rs.initiate({
      _id: '${replica_set}',
      members: [{ _id: 0, host: '${mongo_host}:${mongo_port}' }]
    });
    if (!initiated.ok) {
      printjson(initiated);
      quit(1);
    }
  }
" >/dev/null

primary=false
for _attempt in $(seq 1 60); do
  if "${mongo[@]}" --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' \
    >/dev/null 2>&1; then
    primary=true
    break
  fi
  sleep 0.5
done
if [[ ${primary} != true ]]; then
  echo 'MongoDB did not elect a writable primary for the reference transaction prerequisite' >&2
  exit 1
fi

if ! "${mongo[@]}" clicksec_reference_transaction_probe --eval '
  const session = db.getMongo().startSession();
  const probeDb = session.getDatabase("clicksec_reference_transaction_probe");
  const probe = probeDb.transaction_capability;
  probe.deleteMany({});
  session.startTransaction();
  probe.insertOne({_id: "must-abort"});
  session.abortTransaction();
  const leaked = probe.countDocuments({_id: "must-abort"});
  probe.drop();
  session.endSession();
  quit(leaked === 0 ? 0 : 1);
' >/dev/null 2>&1; then
  echo 'MongoDB transaction capability probe failed; reference fleet mutation routes require transactions' >&2
  exit 1
fi

echo 'Reference MongoDB transaction prerequisite is ready'
