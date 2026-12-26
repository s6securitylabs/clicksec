# A synthetic ClickSec demo

[Home](../README.md) · [Get started](getting-started.md) ·
[Limitations](known-limitations.md)

Send twelve made-up log events, find them in Search, and see an alert fire. It
takes about ten minutes. You need the installation from
[Get started](getting-started.md), with both Collectors healthy in **Fleet**.

## Send twelve events

Paste this in a terminal. It asks for the ingestion API key from **Team
settings**, under **API & Agents**, and does not show it. Do not use your
password or an enrollment token here.

```bash
python3 - <<'PYDEMO'
import getpass, json, time, urllib.request, uuid
key = getpass.getpass('Team ingestion API key: ').strip()
run = 'clicksec-demo-' + uuid.uuid4().hex
records = []
for i in range(12):
    failed = i in (3, 9)
    records.append({
        'timeUnixNano': str(time.time_ns()),
        'severityNumber': 17 if failed else 9,
        'severityText': 'ERROR' if failed else 'INFO',
        'body': {'stringValue': f'checkout {i:02d} ' + ('failed' if failed else 'completed') + f' ({run})'},
        'attributes': [
            {'key': 'demo.run', 'value': {'stringValue': run}},
            {'key': 'demo.event_id', 'value': {'stringValue': f'{run}-{i:02d}'}},
        ],
    })
payload = {'resourceLogs': [{
    'resource': {'attributes': [
        {'key': 'service.name', 'value': {'stringValue': 'clicksec-demo-checkout'}}
    ]},
    'scopeLogs': [{'scope': {'name': 'clicksec-synthetic-demo'}, 'logRecords': records}],
}]}
request = urllib.request.Request(
    'http://127.0.0.1:4318/v1/logs',
    data=json.dumps(payload).encode(),
    headers={'Content-Type': 'application/json', 'Authorization': key}, method='POST',
)
with urllib.request.urlopen(request, timeout=15) as response:
    result = json.loads(response.read() or b'{}')
    print('HTTP', response.status, 'OTLP response:', json.dumps(result))
print('Sent 12 made-up events of the run', run)
PYDEMO
```

`HTTP 200` means that the Collector took the events. The next step shows whether
they reached the database. If the answer has `rejectedLogRecords`, some were
refused. Running the script again sends twelve new events.

## Find them in Search

1. Open `http://127.0.0.1:8080`, sign in and open **Search**. The source at the
   top left is **Logs**.
2. Type `ServiceName:"clicksec-demo-checkout"` in the search box and click
   **Run**. The time box may stay on **Live Tail**, which covers the last 15
   minutes.
3. Within half a minute you see twelve events, two of them errors. Click one to
   see all its fields.

## Make an alert and see it fire

1. Change the search to
   `ServiceName:"clicksec-demo-checkout" AND SeverityText:"error"` and click
   **Run**. Only the errors are left.
2. Click **Save**, name it `Demo checkout failures` and save it.
3. Open **Detections** and click **Create detection**. Type a name and choose
   the saved search `Demo checkout failures`. Set **Threshold** to `1`: "above"
   means "this many or more", so 0 would fire all the time. Leave the interval
   at `1m` and **Notification destination** at `No notification destination`, so
   nothing is sent to anybody.
4. Click **Save disabled draft**, then **Test detection** near the bottom, then
   **Enable detection** at the top.
5. Run the script again to send twelve new events.
6. ClickSec checks each minute one minute after it has ended. Wait three
   minutes, reload the page and open **Findings and delivery**. A box marked
   **ALERT** shows the value 2: the two errors. If you were quick, there is
   already one for the events you sent first.

From there, **Investigate finding** puts the alert in a case. When you have
finished, click **Disable detection**.

To be told about alerts, add a webhook in **Team settings**. An address inside
your own network has to be allowed first: see
[Messages about alerts](clicksec/alert-messages.md).

## Search from a terminal

This is optional. The command line tool is still called `hdx` and runs from the
source, so it needs Node 22.16 or later and Yarn 4.13.0. In the ClickSec folder:

```bash
yarn install --immutable
yarn build:common-utils
yarn cli:dev auth login --app-url http://127.0.0.1:8080
yarn cli:dev sources --json
yarn cli:dev tui --source Logs --query checkout --follow
```

The saved sign-in is as good as your password: run `yarn cli:dev auth logout`
when you have finished. There is no published ClickSec package of this tool.
