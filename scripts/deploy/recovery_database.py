"""Everything recovery knows about the application database, which is MongoDB today.

When PostgreSQL replaces MongoDB (#29), replace this file and recovery_dump.cjs, which
copies the database while it runs. The rest of recovery uses only what is public here.
"""
import json

SERVICE = 'db'
DATA = '/data/db'
# Old versions of records, which MongoDB keeps while a dump reads one moment.
HISTORY = 'WiredTigerHS.wt'

# Which collections hold what the restore check reports on.
GROUPS = {
    'users': ['users'],
    'team settings': ['teams'],
    'sources': ['sources', 'connections'],
    'saved searches': ['savedsearches'],
    'dashboards': ['dashboards'],
    'detections': ['alerts'],
    'cases': ['cases'],
    'encrypted secrets': ['pipelinesecrets'],
    'collector records': ['agents', 'enrollmenttokens'],
}

CONNECT = 'const d = connect(process.env.CLICKSEC_DATABASE_URI);'

# dbHash is MongoDB's own hash of every document in _id order.
CONTENTS = CONNECT + '''
const hashes = d.runCommand({dbHash: 1});
if (!hashes.ok) throw new Error('hash failed');
const result = {};
for (const name of Object.keys(hashes.collections).sort())
  result[name] = {rows: Number(d.getCollection(name).countDocuments({})),
                  hash: hashes.collections[name]};
print(JSON.stringify(result));
'''

SECRETS = CONNECT + '''
print(JSON.stringify(d.pipelinesecrets.find({}, {ciphertext: 1, keyId: 1}).toArray()
  .map(row => ({keyId: row.keyId, ciphertext: row.ciphertext.toString('base64')}))));
'''


# MongoDB deletes expired records, such as old sessions, once a minute.
EXPIRY = CONNECT + '''
const answer = d.adminCommand({setParameter: 1, ttlMonitorEnabled: ENABLED});
if (!answer.ok) throw new Error('could not change the expiry of records');
print(JSON.stringify(true));
'''


def _run(execute, uri, script):
    if not uri:
        raise ValueError('the app has no MONGO_URI setting, so its database cannot be read')
    output = execute(SERVICE, ['mongosh', '--nodb', '--norc', '--quiet', '--eval', script],
                     {'CLICKSEC_DATABASE_URI': uri})
    return json.loads(output.decode().strip().splitlines()[-1])


def contents(execute, app_environment):
    """Return {name: {rows, hash}} for everything the application stores."""
    return _run(execute, app_environment.get('MONGO_URI'), CONTENTS)


def stored_secrets(execute, app_environment):
    """Return [{keyId, ciphertext}] with the encrypted bytes in base64."""
    return _run(execute, app_environment.get('MONGO_URI'), SECRETS)


def hold_expiry(execute, app_environment, hold=True):
    """Keep expired records while they are counted. MongoDB forgets this when it restarts."""
    _run(execute, app_environment.get('MONGO_URI'), EXPIRY.replace('ENABLED', 'false' if hold else 'true'))


def without_expiry(command):
    """The start command of a restored database that keeps its expired records."""
    return [*(command or ['mongod']), '--setParameter', 'ttlMonitorEnabled=false']


def dump_request(app_environment):
    """Settings for recovery_dump.cjs, to copy the running database as it is at one moment."""
    return _request(app_environment, {'do': 'dump'})


def check_request(app_environment):
    """Settings for recovery_dump.cjs, to see whether a dump would work. It changes nothing."""
    return _request(app_environment, {'do': 'check'})


def replica_set(command):
    command = command or []
    if '--replSet' not in command[:-1]:
        raise ValueError('this backup needs a database that runs as a replica set')
    return command[command.index('--replSet') + 1]


def load_request(app_environment, saved, command):
    """Settings for recovery_dump.cjs, to fill an empty database."""
    name = replica_set(command)
    return _request(app_environment, {'do': 'load', 'set': name, 'host': SERVICE + ':27017',
                                      'collections': saved['collections']})


def contents_request(app_environment):
    return _request(app_environment, {'do': 'contents'})


def _request(app_environment, request):
    return {'CLICKSEC_DATABASE_URI': app_environment.get('MONGO_URI', ''),
            'CLICKSEC_REQUEST': json.dumps(request)}
