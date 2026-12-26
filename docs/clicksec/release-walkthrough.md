# Check a release before calling it accepted

Follow these steps after installing a release. They take about 15 minutes. A
person or a browser tool can do them without knowing the code.

A release is accepted only when every check below has passed. On 18 October 2026
a release was recorded as accepted although nobody had signed in with a password
or followed a detection into a case. The command in step 1 now works out the
answer from the results, so that cannot be written by hand.

| Check                         | State           | Steps   |
| ----------------------------- | --------------- | ------- |
| `installed-version`           | Installed       | 2       |
| `api-health`                  | Backend checked | 2       |
| `record-intake`               | Backend checked | 3       |
| `password-sign-in`            | Browser checked | 4 and 5 |
| `search-old-records`          | Browser checked | 6       |
| `search-new-records`          | Browser checked | 7       |
| `open-event`                  | Browser checked | 8       |
| `scheduled-detection-to-case` | Browser checked | 9 to 14 |

The list the command uses is `REQUIRED_CHECKS` in
`scripts/clicksec/release-acceptance.mjs`.

## Before you start

You need:

- the address of the ClickSec web page, written `ADDRESS` below;
- the email and password of an account that may edit detections and
  investigations. Do not create an account or change a password for this check.
  If there is no password you may use, leave `password-sign-in` as `not-run`;
- the address and key of the normal log intake (OTLP over HTTP), and a Linux
  terminal with Bash that can reach it;
- a copy of this repository with Node.js, for the command in step 1;
- nothing left from an earlier run. If a detection, case or saved search named
  `Release walk-through` is still there, remove it first with steps 15 to 17.

Rules for pictures and notes:

- Picture only the page, not the browser's address bar.
- Take a picture only where a step asks for one. Its page then holds only test
  data, or times and severities. Step 5 opens a page of real records first: do
  not picture that one.
- Look at every picture before sharing it. If it shows a password, an address or
  a real log line, delete it and take it again.
- Never write a password, key or address in the results file.

If a step fails, take a picture if it is safe, write `failed` for its check and
carry on where you can. **Always do the clean-up in steps 15 to 18**, even after
a failure. Do not repeat a failed check until it passes without writing down
that it failed first.

## Installed and backend

**1. Make a results file.** In the repository, run:

```sh
node scripts/clicksec/release-acceptance.mjs --new > results.json
```

Put the version and commit you meant to install in `release`. Every check starts
as `not-run`. As you go, change `result` to `passed` or `failed`, and use `note`
for anything worth knowing.

**2. Check the version and the API.** Open `ADDRESS/api/health`.

- Must be seen: `"data":"OK"`, and `"version"` equal to the version you
  installed. On the server, also compare the commit of the running image:
  `docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' APP_CONTAINER`
- Picture: none. This page shows a network address, so write down only the
  version and commit.
- Failure: for `api-health`, an error or no answer. For `installed-version`, a
  different version or commit.

**3. Send one harmless test record.** In a Bash terminal, paste this. It asks
for the intake address (without `/v1/logs`) and the key, and does not show the
key.

```bash
read -rp 'Intake address: ' INTAKE_URL
read -rsp 'Intake key: ' INTAKE_KEY; echo
RUN=$(date +%Y%m%d-%H%M%S)
send() {
  for i in $(seq "$1"); do
    [ "$i" = 1 ] || sleep 15
    curl -sS -w ' HTTP %{http_code}\n' "$INTAKE_URL/v1/logs" \
      -H 'Content-Type: application/json' \
      -H @<(printf 'Authorization: %s' "$INTAKE_KEY") \
      -d '{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"release-walkthrough"}}]},"scopeLogs":[{"logRecords":[{"timeUnixNano":"'"$(date +%s%N)"'","severityText":"INFO","body":{"stringValue":"harmless test record '"$RUN"'"}}]}]}]}'
  done
}
echo "This run is $RUN"; send 1
```

- Must be seen: `HTTP 200`, with no `rejectedRecords`. Keep the terminal open
  for step 12, and note the run number.
- Picture: none.
- Failure: any other answer. Step 7 checks that the record really arrived.

## Signing in and searching

**4. Open the sign-in page.** Open a new private window, so that an earlier
sign-in does not count and is not disturbed. Make it at least 1,000 pixels wide.
Open `ADDRESS/`.

- Must be seen: the page moves to `/login` by itself and shows **Email**,
  **Password** and **Login**.
- Picture `01-sign-in-page`: before typing anything.
- Failure: an error such as "500 Internal Server Error", or no password box.

**5. Sign in with the password.** Type the email and password and click
**Login**. The Search page opens with real records; do not picture it. Click the
small arrow at the top of the left menu (**Collapse/Expand Navigation**) to fold
the menu, which hides the account name. Open `ADDRESS/detections/new`, then
reload the page.

- Must be seen: an empty form that starts with **Detection name**, still there
  after the reload. That shows the sign-in is remembered.
- Picture `02-signed-in`: the empty form with the folded menu.
- Failure: a message such as "Email or password is invalid", a return to the
  sign-in page, or using another way to sign in. "Continue with ..." is not a
  password sign-in.

**6. Search old records.** Open `ADDRESS/search`. In the source box at the top
left, choose the main log source. Then:

1. If the **Filters** list is showing, click **Hide filters**, the small arrow
   beside **Analysis Mode**.
2. Click in the **SELECT** box, select everything in it and type
   `Timestamp, SeverityText`. This keeps real log text off the screen.
3. Click in the time box, which says **Live Tail**. Replace its text with half
   an hour from at least a day before this release was installed, in this form:
   `Dec 20 10:00:00 - Dec 20 10:30:00`. Press Enter. Times are in your own time
   zone.
4. Click **Run**.

- Must be seen: a result count above 0, and rows whose times are all inside that
  half hour. Only the time and severity columns may show.
- Picture `03-old-records`. Do not open a row.
- Failure: an error, no rows for a time when logs were arriving, or rows from
  another time.

**7. Search new records.** Open `ADDRESS/search` again and choose the same
source. In the search box type `ServiceName:"release-walkthrough"` and click
**Run**. Leave the time box on **Live Tail**, which covers the last 15 minutes.

- Must be seen: `harmless test record` with this run's number, no more than two
  minutes after step 3. Every row must have the service `release-walkthrough`.
- Picture `04-new-records`: only once the rows are all test records.
- Failure: the record has not arrived after two minutes, or other records show.

**8. Open an event.** Click the text of this run's test record.

- Must be seen: a panel with the same text, time and service as the row, and an
  **Overview** tab with its details.
- Picture `05-event`. Then close the panel with the cross at its top right.
- Failure: the panel does not open, stays empty, shows an error or shows another
  record.

## A scheduled detection, followed into a case

The test detection matches only the test records and has no notification
destination, so it sends nothing to anyone.

**9. Save the search.** With the search from step 7 still showing, click
**Save** at the top right. Type the name `Release walk-through` and click
**Save**.

Do not picture the next page: it shows the email of the account that saved it.
Open `ADDRESS/search/list` instead and type `Release walk-through` in **Search
by name**.

- Must be seen: one saved search with that name.
- Picture `06-saved-search`, with the name still typed in the box.
- Failure: an error, or the saved search is not in the list.

**10. Make the detection.** Open `ADDRESS/detections/new`. Fill in:

- **Detection name**: `Release walk-through`
- **Saved search**: `Release walk-through`. This fills in the language and
  condition.
- **Threshold**: `1`. Do not leave it at 0. "Above" here means "this many or
  more", so 0 would report a finding even when there are no records.

Leave **Evaluation interval** at `1m`, **Threshold comparison** at `above` and
**Notification destination** at `No notification destination`.

- Must be seen: the condition `ServiceName:"release-walkthrough"`.
- Picture `07-detection-draft`. Then click **Save disabled draft**. The page
  must show **Disabled**. Keep its address for step 15.
- Failure: the saved search is not offered, or the draft cannot be saved.

**11. Test it and turn it on.** Click **Test detection** near the bottom. Then
go to the top and click **Enable detection**.

- Must be seen: a line such as "5 windows evaluated · 1 would fire", then
  **Enabled** at the top. "0 would fire" is fine here. If every window would
  fire, the threshold is wrong: go back to step 10.
- Picture `08-detection-enabled`. Note the time.
- Failure: the test shows an error, or **Enable detection** cannot be clicked
  after a successful test.

**12. Send records and wait for the schedule.** In the terminal from step 3, run
`send 5`. It takes one minute, so it always covers the end of a minute. The
schedule runs at the start of every minute and looks at the minute before. Do
nothing to start it. When the command ends, reload the detection page and open
**Findings and delivery**. The page does not update by itself, so reload it
every 15 seconds.

- Must be seen, normally within two minutes: a box marked **ALERT** with a value
  of 1 or more and a time after you turned the detection on. Under **Checks**,
  the same time must be marked **Completed**. "No message about it" is right,
  because there is no destination.
- Picture `09-finding`.
- Failure: no **ALERT** five minutes after `send 5` started, an "Evaluation
  requires attention" message, or a finding that somebody started by hand.

**13. Put the finding in a case.** In the **ALERT** box, click **Investigate
finding**. In **New case name**, keep or type `Release walk-through`. Leave
**Existing case** empty: its list can show the names of real cases.

- Picture `10-add-to-case`. Then click **Create case and add finding**, and
  click **Open investigation**.
- Must be seen: a case with the finding, the condition
  `ServiceName:"release-walkthrough"`, "Threshold: above 1", and the same
  measured value as in step 12.
- Picture `11-case`. Keep its address for step 16.
- Failure: an error, a case without the finding, or a different value.

**14. Go from the case to the records.** Click **Search finding events**.

- Must be seen: only test records, as many as the measured value, all within the
  minute named in the case.
- Picture `12-finding-events`.
- Failure: an error, no records, or a different number.

## Put everything back

**15. Remove the detection.** Open its address from step 10. Click **Disable
detection**, then **Delete detection**, then **Confirm deletion**. Open the same
address again.

- Must be seen: "Could not load detection", after about 15 seconds of loading.
  `Release walk-through` must also be gone from the **Detections** list; do not
  picture that list, as it names real detections.
- Picture `13-detection-gone`.

**16. Remove the case.** There is no delete button for a case. Open its address
from step 13. Set **Status** to **Closed** and click **Save investigation**.
Then open the browser's developer tools (F12), choose **Console** and paste this
line. It deletes the open case only if it has the test name. If the browser
refuses the paste, type `allow pasting` first, as it asks.

```js
fetch('/api' + location.pathname)
  .then(r => r.json())
  .then(({ data }) =>
    data.name === 'Release walk-through'
      ? fetch('/api' + location.pathname, { method: 'DELETE' }).then(
          r => r.status,
        )
      : 'Wrong case: nothing deleted',
  )
  .then(console.log);
```

- Must be seen: `200`. After a reload, "Could not load this investigation" with
  "404".
- Picture `14-case-gone`, without the developer tools.
- If you cannot use the console, leave the case closed and say so in the notes.

**17. Remove the saved search.** Do this after step 15. Open
`ADDRESS/search/list` and type `Release walk-through` in **Search by name**. On
its card, click the three dots, then **Delete**, and confirm. A red bell on the
card is left over from the deleted detection and goes with it.

- Must be seen: no saved search with that name.
- Picture `15-saved-search-gone`, with the name still typed in the box.

**18. Sign out.** Click the round button at the bottom of the folded menu, then
**Logout**, and close the private window. In the terminal, run
`unset INTAKE_URL INTAKE_KEY`.

The six test records stay in the logs until they expire like any others. Do not
delete them by hand. The deleted detection keeps its version history and check
results, as every deleted detection does. Nothing else is left behind.

If anything could not be removed, write down what it was. The checks can still
pass, but somebody must finish the clean-up.

## Get the answer

**19.** Mark `scheduled-detection-to-case` as `passed` only if steps 9 to 14 all
passed. Then run:

```sh
node scripts/clicksec/release-acceptance.mjs results.json
```

It shows Installed, Backend checked and Browser checked separately, keeps every
result that passed, and ends with `ACCEPTED` or `NOT ACCEPTED` and the reason.
Keep the results file, this output and the 15 pictures together. If the answer
is `NOT ACCEPTED`, report the release as installed or backend checked if that is
what it says, but not as accepted.
