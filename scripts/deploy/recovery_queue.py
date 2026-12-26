"""Wait until logs that the collectors had accepted before a moment are in ClickHouse.

A collector does not say how old the logs in its queue are, but it does say how many
bytes wait. The queue is served in order. Each time the queue gets shorter, at least
that many bytes have left. Once as much has left as waited at the start, everything
from the start has gone, also when new logs keep coming.
"""
from datetime import datetime, timezone
import re
import time

SERVICES = ('otel-collector-edge', 'otel-collector')  # The edge sends to the other one.
METRICS = 'http://127.0.0.1:8888/metrics'
LINE = re.compile(r'(otelcol_exporter_(?:queue_size|sent_[a-z_]+?))(?:_total)?\{([^}]*)\} ([0-9.e+-]+)')
SIGNALS = {'log_records': 'logs', 'metric_points': 'metrics', 'spans': 'traces'}
# A batch in memory waits up to 5 seconds before it is in a queue or on its way.
SETTLE = 6
# One of the four senders may still repeat a batch after 5 seconds of waiting and 5 of sending.
LAST_BATCH = 11


def read(text):
    """Return ({(exporter, signal): bytes waiting}, {(exporter, signal): records sent})."""
    waiting, sent = {}, {}
    for match in LINE.finditer(text):
        labels = dict(re.findall(r'(\w+)="([^"]*)"', match[2]))
        value = float(match[3])
        if match[1].endswith('queue_size'):
            waiting[labels['exporter'], labels.get('data_type', '')] = value
        else:
            signal = SIGNALS.get(match[1].split('_sent_')[1])
            if signal:
                key = (labels['exporter'], signal)
                sent[key] = sent.get(key, 0) + value
    return waiting, sent


def drain(sample, deadline, clock=time.monotonic, sleep=time.sleep):
    """Return the bytes that may still wait from before now; 0 means that all are in."""
    before, sent_before = sample()
    # What still has to leave.
    left = {key: size for key, size in before.items() if size > 0}
    passed = False
    while left:
        if clock() > deadline:
            return int(sum(before.get(key, 0) for key in left)) or 1
        sleep(0.5)
        waiting, sent = sample()
        if any(value < sent_before.get(key, 0) for key, value in sent.items()):
            raise RuntimeError('a collector restarted')
        for key in list(left):
            left[key] -= max(0, before.get(key, 0) - waiting.get(key, 0))
            if waiting.get(key, 0) == 0:
                del left[key]
            elif left[key] <= 0:
                passed = True
                del left[key]
        before, sent_before = waiting, sent
    if passed:
        sleep(LAST_BATCH)
    return 0


def ask(deployment, service):
    return read(deployment.execute(service, ['wget', '-qO-', '-T', '5', METRICS]).decode())


def can_be_asked(deployment, state, service):
    try:
        return service in state['running'] and bool(ask(deployment, service)[0])
    except RuntimeError:
        return False


def wait(deployment, state, seconds):
    start = datetime.now(timezone.utc)
    clock = time.monotonic()
    time.sleep(SETTLE)
    behind = {}
    for service in SERVICES:
        def sample(service=service):
            return ask(deployment, service)
        try:
            if service not in state['running']:
                raise RuntimeError('this collector does not run')
            size = drain(sample, clock + seconds)
            if size:
                behind[service] = str(size) + ' bytes were still waiting'
        except RuntimeError:
            behind[service] = 'it could not be seen whether logs were waiting'
    return {'start': start.strftime('%Y-%m-%dT%H:%M:%SZ'), 'behind': behind,
            'complete_up_to': None if behind else start.strftime('%Y-%m-%dT%H:%M:%SZ'),
            'waited_seconds': round(time.monotonic() - clock, 1)}
