"""The program that keeps encrypted copies on the other machine."""
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SOURCE = Path(__file__).parents[1] / 'clicksec-backup-receiver.py'
spec = importlib.util.spec_from_file_location('clicksec_backup_receiver', SOURCE)
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)
NOW = datetime(2026, 3, 30, 4, tzinfo=timezone.utc)


def name(text):
    return hashlib.sha256(text.encode()).hexdigest()


def line(**value):
    return json.dumps(value).encode() + b'\n'


def piece(text, data, checksum=None):
    return (line(do='put', name=name(text)) + len(data).to_bytes(4, 'big') + data + bytes(4)
            + (checksum or hashlib.sha256(data).hexdigest()).encode())


def finished(pieces):
    data = json.dumps({'pieces': {name(key): hashlib.sha256(value).hexdigest()
                                  for key, value in pieces.items()}, 'about': 'sealed'}).encode()
    return line(do='finish', size=len(data)) + data


class ReceiverTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = receiver.Store(folder.name)
        self.store.prepare()
        self.said = []

    def receive(self, data, limit=1000, spare=0):
        target = io.BytesIO()
        receiver.receive(self.store, io.BytesIO(data), target, limit, spare)
        return target.getvalue()

    def refused(self, data, reason, **options):
        with self.assertRaisesRegex(receiver.Refused, reason):
            self.receive(data, **options)

    def add_copy(self, moment, *pieces):
        """Put a finished copy in place, with pieces as old as the copy."""
        lists = {}
        for text in pieces:
            path = self.store.path(name(text))
            path.parent.mkdir(exist_ok=True)
            if not path.exists():
                path.write_bytes(text.encode())
                path.with_name(path.name + '.sha256').write_text(name(text) + '\n')
                os.utime(path, (moment.timestamp(),) * 2)
            lists[name(text)] = name(text)
        copy = self.store.copies / (moment.strftime(receiver.TIME) + '.json')
        copy.write_text(json.dumps({'pieces': lists, 'about': ''}))
        return copy

    def clear(self, moment=NOW, days=7, weeks=4):
        return receiver.clear(self.store, days, weeks, moment, self.said.append)

    def here(self):
        return {path.name for path in self.store.all_pieces()}

    def test_a_copy_exists_only_after_its_list_arrived(self):
        self.receive(piece('a', b'one'))
        self.assertEqual(self.store.all_copies(), [])
        self.receive(finished({'a': b'one'}))
        self.assertEqual(len(self.store.all_copies()), 1)
        self.assertEqual(receiver.check(self.store, self.said.append), 0)

    def test_what_is_here_can_be_asked_for(self):
        answer = self.receive(piece('a', b'one') + line(do='have')).splitlines()
        self.assertIn((name('a') + ' ' + hashlib.sha256(b'one').hexdigest()).encode(), answer)

    def test_a_piece_is_never_replaced(self):
        self.receive(piece('a', b'one'))
        self.refused(piece('a', b'two'), 'already here')
        self.assertEqual(self.store.path(name('a')).read_bytes(), b'one')

    def test_nothing_else_can_be_asked(self):
        for request in ('delete', 'get', 'clear', 'give'):
            self.refused(line(do=request, name=name('a')), 'unknown request')
        self.refused(line(do='put', name='../copies/x'), 'no proper name')

    def test_damage_and_a_lost_connection_leave_no_piece(self):
        self.refused(piece('a', b'one', checksum=name('wrong')), 'damaged on the way')
        self.refused(piece('a', b'one')[:-70], 'connection ended')
        self.assertEqual(self.here(), set())
        self.receive(piece('a', b'one'))  # The leftover does not stand in the way.
        self.assertEqual(self.here(), {name('a')})

    def test_a_list_needs_all_its_pieces(self):
        self.receive(piece('a', b'one'))
        self.refused(finished({'a': b'one', 'b': b'two'}), 'is not here')
        self.refused(finished({'a': b'other'}), 'another checksum')
        self.refused(finished({}), 'names no pieces')
        self.assertEqual(self.store.all_copies(), [])

    def test_one_day_cannot_add_more_than_the_limit(self):
        self.receive(piece('a', b'x' * 600))
        self.refused(piece('b', b'x' * 600), 'allows for one day')
        self.assertEqual(self.here(), {name('a')})
        path = self.store.path(name('a'))
        os.utime(path, (path.stat().st_mtime - 90000,) * 2)
        self.receive(piece('b', b'x' * 600))

    def test_a_nearly_full_disk_is_refused_and_the_copies_stay(self):
        self.receive(piece('a', b'one') + finished({'a': b'one'}))
        self.refused(piece('b', b'two'), 'nearly full', spare=2**60)
        self.assertEqual(receiver.check(self.store, self.said.append), 0)

    def test_only_one_at_a_time(self):
        with self.store.lock():
            self.refused(b'', 'busy')

    def test_pieces_that_newer_copies_need_stay(self):
        self.add_copy(NOW - timedelta(days=60), 'old', 'shared')
        for day in range(3):
            self.add_copy(NOW - timedelta(days=2 - day), 'shared', 'day' + str(day))
        self.assertEqual(self.clear(), 0)
        self.assertEqual(self.here(), {name(text) for text in ('shared', 'day0', 'day1', 'day2')})
        self.assertEqual(receiver.check(self.store, self.said.append), 0)

    def test_seven_days_and_the_first_copy_of_each_week_stay(self):
        copies = [self.add_copy(NOW - timedelta(days=day), 'shared', 'day' + str(day))
                  for day in range(70)]
        self.clear()
        left = {(NOW - receiver.made(path)).days for path in self.store.all_copies()}
        # 30 March 2026 is a Monday, so the first copies of the weeks are 7 days apart.
        self.assertEqual(left, {0, 1, 2, 3, 4, 5, 6, 7, 14, 21, 28, 35})
        self.assertEqual(len(copies), 70)
        self.assertEqual(self.here(), {name('shared'), *(name('day' + str(day)) for day in left)})

    def test_bad_copies_sent_all_day_do_not_push_out_the_weekly_ones(self):
        for day in range(1, 30):
            self.add_copy(NOW - timedelta(days=day), 'good' + str(day))
        for minute in range(200):
            self.add_copy(NOW - timedelta(minutes=minute), 'bad')
        self.clear()
        self.assertTrue({name('good' + str(day)) for day in (7, 14, 21, 28)} <= self.here())

    def test_nothing_goes_while_no_new_copy_arrives(self):
        for day in range(40):
            self.add_copy(NOW - timedelta(days=day + 2), 'day' + str(day))
        self.assertEqual(self.clear(), 1)
        self.assertEqual(len(self.store.all_copies()), 40)
        self.assertIn('nothing was cleared', self.said[0])

    def test_interrupted_clearing_never_breaks_a_copy(self):
        real = Path.unlink
        for stop_after in range(12):
            with self.subTest(stop_after=stop_after):
                self.setUp()
                for day in (60, 50, 40, 1, 0):
                    self.add_copy(NOW - timedelta(days=day), 'shared', 'day' + str(day))
                calls = iter(range(stop_after))

                def unlink(path, *args, **kwargs):
                    if next(calls, None) is None:
                        raise KeyboardInterrupt
                    return real(path, *args, **kwargs)
                with mock.patch.object(Path, 'unlink', unlink):
                    try:
                        self.clear()
                    except KeyboardInterrupt:
                        pass
                self.assertEqual(receiver.check(self.store, self.said.append), 0)
                self.assertEqual(self.clear(), 0)
                self.assertEqual(self.here(), {name(text) for text in ('shared', 'day1', 'day0')})

    def spoil(self, copy, how):
        """Damage a list so that it cannot be read, in one of the ways a disk can."""
        copy.unlink()
        if how == 'the disk gives an error':
            copy.mkdir()  # Reading a folder gives an OSError, as a bad block does.
        else:
            copy.write_bytes(how)

    WAYS = (b'', b'{"pieces": {"x": 1}}', b'[]', b'{"about": ""}', b'\xff\x00\xfe',
            'the disk gives an error')

    def test_a_list_that_cannot_be_read_does_not_stop_new_copies(self):
        for how in self.WAYS:
            for damaged_piece in (False, True):
                with self.subTest(how=how, damaged_piece=damaged_piece):
                    self.setUp()
                    self.spoil(self.add_copy(NOW - timedelta(days=2), 'a'), how)
                    self.add_copy(NOW - timedelta(days=1), 'b')
                    if damaged_piece:
                        (self.store.damaged / name('gone')).write_bytes(b'x')
                    answer = self.receive(piece('c', b'one') + finished({'c': b'one'})).splitlines()
                    self.assertEqual(json.loads(answer[0])['damagedCopies'], ['20260328T040000Z'])
                    self.assertEqual(json.loads(answer[-1])['damagedCopies'], ['20260328T040000Z'])
                    self.assertEqual(len(self.store.all_copies()), 3)

    def test_check_names_a_list_that_cannot_be_read_and_goes_on(self):
        for how in self.WAYS:
            with self.subTest(how=how):
                self.setUp()
                self.spoil(self.add_copy(NOW - timedelta(days=2), 'a'), how)
                self.add_copy(NOW - timedelta(days=1), 'b')
                self.add_copy(NOW, 'c')
                self.store.path(name('c')).write_bytes(b'other')
                self.assertEqual(receiver.check(self.store, self.said.append), 1)
                self.assertIn('set aside 1 damaged', self.said[0])
                self.assertIn('20260328T040000Z is DAMAGED: its list cannot be read', self.said[1])
                self.assertIn('20260329T040000Z is whole', self.said[2])
                self.assertIn('20260330T040000Z is DAMAGED: 1 pieces', self.said[3])

    def test_nothing_is_cleared_while_a_list_that_should_stay_cannot_be_read(self):
        for how in self.WAYS:
            with self.subTest(how=how):
                self.setUp()
                self.add_copy(NOW - timedelta(days=60), 'old')
                copy = self.add_copy(NOW - timedelta(days=4), 'a')
                self.spoil(copy, how)
                self.add_copy(NOW, 'new')
                self.assertEqual(self.clear(), 1)
                self.assertEqual(self.here(), {name('old'), name('a'), name('new')})
                self.assertEqual(len(self.store.all_copies()), 3)
                self.assertIn('20260326T040000Z is DAMAGED', self.said[0])
                self.assertIn('move copies/20260326T040000Z.json out', self.said[1])
                # What the message says to do lets the clearing go on.
                copy.rename(self.store.folder / 'moved-away')
                self.assertEqual(self.clear(), 0)
                self.assertEqual(self.here(), {name('new')})

    def test_an_old_list_that_cannot_be_read_goes_with_its_time(self):
        self.spoil(self.add_copy(NOW - timedelta(days=60), 'old'), b'')
        self.add_copy(NOW, 'new')
        self.assertEqual(self.clear(), 0)
        self.assertEqual(self.here(), {name('new')})
        self.assertEqual(len(self.store.all_copies()), 1)

    def test_the_first_whole_copy_of_a_week_stays_beside_a_damaged_one(self):
        # 9 March 2026 is a Monday. The first two copies of that week lack a piece.
        copies = [self.add_copy(NOW - timedelta(days=21 - day), 'day' + str(day))
                  for day in range(5)]
        for day in range(2):
            self.store.path(name('day' + str(day))).unlink()
        self.add_copy(NOW, 'new')
        self.assertEqual(self.clear(), 0)
        self.assertEqual(set(self.store.all_copies()) & set(copies), {copies[0], copies[2]})
        self.assertEqual(self.here(), {name('day2'), name('new')})
        # The piece is sent again: both are whole, and the first one alone stays.
        self.add_copy(NOW - timedelta(days=21), 'day0')
        self.assertEqual(self.clear(), 0)
        self.assertEqual(set(self.store.all_copies()) & set(copies), {copies[0]})

    def test_a_checksum_that_cannot_be_read_does_not_stop_new_copies(self):
        self.receive(piece('a', b'one') + finished({'a': b'one'}))
        path = self.store.path(name('a'))
        path.with_name(path.name + '.sha256').write_bytes(b'\xff\xfe')
        self.assertNotIn(name('a').encode(), self.receive(line(do='have')))
        self.assertEqual(receiver.check(self.store, self.said.append), 1)
        self.receive(piece('a', b'one'))
        self.assertEqual(receiver.check(self.store, self.said.append), 0)

    def test_pieces_of_an_unfinished_copy_wait_for_the_next_try(self):
        self.add_copy(NOW, 'new')
        self.add_copy(NOW - timedelta(hours=5), 'half').unlink()
        self.clear()
        self.assertIn(name('half'), self.here())
        self.add_copy(NOW + timedelta(days=4), 'new')
        self.clear(NOW + timedelta(days=4))
        self.assertNotIn(name('half'), self.here())

    def test_a_damaged_piece_is_set_aside_and_can_be_sent_again(self):
        self.add_copy(NOW - timedelta(days=1), 'a')
        self.add_copy(NOW, 'a', 'b')
        self.store.path(name('b')).write_bytes(b'other')
        self.assertEqual(receiver.check(self.store, self.said.append), 1)
        self.assertIn('set aside 1 damaged', self.said[0])
        self.assertIn('20260329T040000Z is whole', self.said[1])
        self.assertIn('20260330T040000Z is DAMAGED', self.said[2])
        answer = self.receive(line(do='have')).splitlines()
        self.assertEqual(json.loads(answer[0])['damagedCopies'], ['20260330T040000Z'])
        self.assertNotIn(name('b').encode(), b''.join(answer))
        self.receive(piece('b', b'sent again, so encrypted differently'))
        self.assertEqual(receiver.check(self.store, self.said.append), 0)
        self.assertEqual(json.loads(self.receive(b''))['damagedCopies'], [])

    def test_a_damaged_newest_copy_does_not_let_old_ones_go(self):
        self.add_copy(NOW - timedelta(days=60), 'old')
        self.add_copy(NOW, 'new')
        self.store.path(name('new')).unlink()
        self.assertEqual(self.clear(), 1)
        self.assertIn(name('old'), self.here())

    def test_a_person_can_get_a_copy_back(self):
        self.receive(piece('a', b'one') + finished({'a': b'one'}))
        target = io.BytesIO()
        receiver.give(self.store, io.BytesIO(b'last\n' + name('a').encode() + b'\n'), target)
        self.assertTrue(target.getvalue().endswith(b'"size": 3}\none'))
        with self.assertRaises(receiver.Refused):
            receiver.give(self.store, io.BytesIO(b'../../etc/passwd\n'), target)

    def test_selftest(self):
        self.assertEqual(receiver.selftest(self.store, None, self.said.append), 0)
        self.assertEqual(receiver.selftest(self.store, 10**9, self.said.append), 1)
        self.assertEqual(self.here(), set())


if __name__ == '__main__':
    unittest.main()
