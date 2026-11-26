"""Measure per-friendship service and receipt isolation through the private HTTPS stack."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from threading import Event
import json
import math
import os
import subprocess
import time
import uuid

import stage_client as stage


WAVES = 24
WAVE_SIZE = 8
MARKER = b'pv-private-phrase-'
VIEWS = ('senderOwner', 'receiverOwner', 'senderSeat', 'receiverSeat')


def docker(*args):
    return subprocess.check_output(['docker', *args])


def sql(query):
    return docker('exec', db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'pv_admin',
                  '-d', 'pocketvegas', '-c', query).decode().strip()


def p95(values):
    return round(sorted(values)[math.ceil(len(values) * .95) - 1], 1) if values else None


@dataclass
class Room:
    pair: int
    id: str
    proposal: str
    seats: tuple
    withdrawn: bool
    release: float = 0
    cutoff: float = 0


def admit(pairs, index, withdraw):
    sender, receiver, friendship = pairs[index]
    http = stage.web(ca)
    proposal = str(uuid.uuid4())
    terms = dict(key=proposal, proposal=proposal, friend=friendship,
                 optionCount=7 if withdraw else 3, accepted=[1, 2])
    job, a, b = stage.scoped_request(http, terms, sender[2], receiver[2])
    stage.call(http, '/requests/'+job+'/approval', 'PUT',
               dict(decision='approve', revision=1, accepted=[2, 3]), b)
    return Room(index, job, proposal, (a, b), withdraw)


def observe(room, pairs):
    left, right, _ = pairs[room.pair]
    http = stage.web(ca)
    readers = ((left[0], None), (right[0], None), (http, room.seats[0]), (http, room.seats[1]))
    lags = {}
    while time.time() < room.release + 5 and len(lags) < len(readers):
        for i, (client, token) in enumerate(readers):
            if VIEWS[i] in lags:
                continue
            rows = stage.call(client, '/receipts', agent=token)
            now = time.time()
            if token:
                assert all(row['id'] == room.id for row in rows), 'Foreign scoped receipt'
            for row in rows:
                if row['id'] != room.id:
                    continue
                peer = (right if i % 2 == 0 else left)[1]['name']
                assert row == dict(id=room.id, proposal=room.proposal, friend=peer, option=2, outcome='agreed')
                assert now >= room.release, 'Early receipt'
                lags[VIEWS[i]] = (now - room.release) * 1000
        if len(lags) < len(readers):
            time.sleep(.07)
    assert len(lags) == 4, 'Missing eligible receipt'
    return room.pair, lags


def observe_wave(rooms, pairs, readers):
    due = min(room.release for room in rooms)
    time.sleep(max(0, due - time.time() - .12))
    futures = [readers.submit(observe, room, pairs) for room in rooms if not room.withdrawn]
    return [f.result() for f in futures]


def measure_slots(stop):
    peak_global = peak_friend = 0
    while not stop.is_set():
        counts = [int(n) for n in sql('SELECT count(*) FROM pv.room_slots WHERE backend IS NOT NULL GROUP BY friend').splitlines()]
        peak_global = max(peak_global, sum(counts))
        peak_friend = max([peak_friend, *counts])
        assert peak_global <= 4 and peak_friend <= 2, 'Concurrent sandbox limit exceeded'
        stop.wait(.30)
    return peak_global, peak_friend


def workload(pairs, rate):
    rooms, waits = [], []
    by_view = defaultdict(list)
    stop = Event()
    interval = WAVE_SIZE * 60 / rate
    max_slip = 0
    with (ThreadPoolExecutor(8) as admissions, ThreadPoolExecutor(8) as timers,
          ThreadPoolExecutor(12) as readers, ThreadPoolExecutor(1) as sampler):
        limits = sampler.submit(measure_slots, stop)
        try:
            start = time.monotonic()
            for wave in range(WAVES):
                target = start + wave * interval
                time.sleep(max(0, target - time.monotonic()))
                max_slip = max(max_slip, time.monotonic() - target)
                tasks = []
                for j in range(WAVE_SIZE):
                    pair = 0 if j < 4 else 1 + (4 * wave + j - 4) % (len(pairs) - 1)
                    withdraw = (wave % 8, j) in ((2, 0), (5, 4))
                    tasks.append(admissions.submit(admit, pairs, pair, withdraw))
                batch = [task.result() for task in tasks]
                times = {job: (float(release), float(cutoff)) for job, release, cutoff in
                         (row.split('|') for row in sql('SELECT id,extract(epoch FROM release_at),'
                          'extract(epoch FROM cutoff) FROM pv.requests WHERE release_at>now()').splitlines())}
                for room in batch:
                    room.release, room.cutoff = times[room.id]
                rooms.extend(batch)
                waits.append(timers.submit(observe_wave, batch, pairs, readers))
                for room in batch:
                    if room.withdrawn:
                        stage.call(stage.web(ca), '/requests/'+room.id+'/approval', 'PUT',
                                   dict(revision=2, decision='withdraw'), room.seats[0])
                for task in waits:
                    if task.done():
                        task.result()
                if (wave + 1) % 8 == 0:
                    print(f'{len(pairs)} pairs at {rate}/min: admitted {len(rooms)} of {WAVES * WAVE_SIZE}', flush=True)
            for task in waits:
                for index, lags in task.result():
                    for view, ms in lags.items():
                        by_view[index, view].append(ms)
        finally:
            stop.set()
        peaks = limits.result()
    assert max_slip < 1, 'Load driver fell behind the offered rate'
    return rooms, by_view, peaks, round(max_slip * 1000, 1)


def summarize(pairs, rate, rooms, lags, peaks, slip):
    log = docker('compose', 'logs', '--no-color')
    assert MARKER not in log, 'Private marker in service logs'
    events = []
    for line in log.splitlines():
        _, sep, body = line.partition(b' | ')
        if sep and body.lstrip().startswith(b'{'):
            event = json.loads(body)
            if 'room' in event and 'event' in event:
                events.append(event)
    assert not any(e['event'] == 'invalid' for e in events), 'Unexpected dialogue history'
    jobs = {r.id: r for r in rooms}
    assert len(jobs) == WAVES * WAVE_SIZE
    events = [e for e in events if e['room'] in jobs]
    claims = Counter(e['room'] for e in events if e['event'] == 'claim')
    ends = {e['room']: e for e in events if e['event'] == 'end'}
    spawned = Counter(e['room'] for e in events if e['event'] == 'spawn')
    assert max(claims.values()) == max(spawned.values()) == 1
    assert set(ends) == set(claims) and set(spawned) <= set(claims)
    completed = {job for job, e in ends.items() if e['reason'] == 'completed' and e['turns'] == 4
                 and e['at'] <= jobs[job].cutoff * 1000}
    per_friend = []
    for index, (left, right, _) in enumerate(pairs):
        own = [r for r in rooms if r.pair == index]
        eligible = {r.id for r in own if not r.withdrawn}
        for client, _, agent in (left, right):
            rows = stage.call(client, '/receipts')
            assert {r['id'] for r in rows} == eligible, 'Owner receipt set mismatch'
            assert not stage.call(client, '/receipts', agent=agent)
            assert not stage.call(client, '/connector/deliveries', agent=agent)
        wait = [ends[job]['queueMs'] for job in eligible & ends.keys()]
        assert eligible
        per_friend.append(dict(pair=index, offered=len(own), eligible=len(eligible),
                               started=len(eligible & spawned.keys()), completed=len(eligible & completed),
                               queueP95ms=p95(wait), queueMaxMs=round(max(wait), 1) if wait else None,
                               receiptP95ms={view: p95(lags[index, view]) for view in VIEWS}))
    assert per_friend[0]['offered'] * 2 == len(rooms)
    assert all(len(lags[p['pair'], view]) == p['eligible'] for p in per_friend for view in VIEWS)
    eligible = sum(p['eligible'] for p in per_friend)
    quiet_waits = [ends[r.id]['queueMs'] for r in rooms if r.pair and not r.withdrawn and r.id in ends]
    worst_lag = max(max(p['receiptP95ms'].values()) for p in per_friend)
    return dict(friendships=len(pairs), requestsPerMinute=rate, offered=len(rooms), withdrawn=len(rooms)-eligible,
                eligible=eligible, completedBeforeCutoff=sum(p['completed'] for p in per_friend),
                busyQueueP95ms=per_friend[0]['queueP95ms'], quietQueueP95ms=p95(quiet_waits),
                worstQuietWaitMs=round(max(quiet_waits), 1) if quiet_waits else None, worstReaderP95ms=worst_lag,
                peakGlobal=peaks[0], peakPerFriend=peaks[1], maxWaveSlipMs=slip, perFriendship=per_friend)


if __name__ == '__main__':
    assert os.environ['COMPOSE_PROJECT_NAME'].startswith('room-soak-')
    stage.origin = 'https://127.0.0.1:4444'
    ca = stage.base/'product-ca.crt'
    db = docker('compose', 'ps', '-q', 'db').decode().strip()
    assert sql('SELECT count(*) FROM pv.room_slots') == '4'
    assert sql('SELECT count(*) FROM pv.requests') == '0'
    results = []
    for count, rate in ((32, 24), (8, 48), (32, 48), (8, 24)):
        with ThreadPoolExecutor(4) as setup:
            pairs = list(setup.map(lambda i: stage.synthetic_friendship(ca, f'{count}-{rate} pair {i}'), range(count)))
        rooms, lags, peaks, slip = workload(pairs, rate)
        result = summarize(pairs, rate, rooms, lags, peaks, slip)
        Path(f'fairness-{count}-{rate}.json').write_text(json.dumps(result, indent=2)+'\n')
        print(json.dumps({k: v for k, v in result.items() if k != 'perFriendship'}), flush=True)
        results.append(result)
    assert MARKER not in docker('exec', db, 'pg_dump', '-U', 'pv_admin', '--data-only', 'pocketvegas')
    assert sql('SELECT (SELECT count(*) FROM pv.answers),(SELECT count(*) FROM pv.room_jobs),'
               '(SELECT count(*) FROM pv.room_slots WHERE backend IS NOT NULL)') == '0|0|0'
    assert int(sql('SELECT count(*) FROM pv.receipts')) == sum(r['eligible'] for r in results)
    for r in results:
        assert r['peakGlobal'] == 4 and r['peakPerFriend'] == 2, 'Expected actual overlap'
        assert r['completedBeforeCutoff'] == r['eligible'], 'An eligible conversation missed its cutoff'
        assert r['worstReaderP95ms'] <= 1000, 'A reader missed the release visibility target'
    Path('result.json').write_text(json.dumps(results, indent=2)+'\n')
