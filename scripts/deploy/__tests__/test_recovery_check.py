import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import recovery_check


class ContentTest(unittest.TestCase):
    before = {'sources': [{'_id': 'a', 'name': 'Logs', 'updatedAt': 1},
                          {'_id': 'b', 'name': 'Traces'}]}

    def compare(self, after):
        return recovery_check.content_differences(
            recovery_check.fingerprint(self.before), recovery_check.fingerprint(after), ['sources'])

    def test_equal_content_ignores_order_and_fields_that_change_by_themselves(self):
        self.assertEqual(self.compare({'sources': [
            {'name': 'Traces', '_id': 'b'}, {'_id': 'a', 'name': 'Logs', 'updatedAt': 2}]}), [])

    def test_a_detection_inside_a_saved_search_may_change_state_but_nothing_else(self):
        def search(**alert):
            return recovery_check.fingerprint({'saved searches': [{'_id': 'a', 'alerts': [alert]}]})
        before = search(threshold=3, state='OK')
        for after, count in ((search(threshold=3, state='ALERT'), 0), (search(threshold=4, state='OK'), 1)):
            self.assertEqual(len(recovery_check.content_differences(
                before, after, ['saved searches'])), count)

    def test_names_what_changed_without_showing_values(self):
        lines = self.compare({'sources': [{'_id': 'a', 'name': 'private-value'}, {'_id': 'c'}]})
        self.assertEqual(lines, ['sources a differs in name', 'sources b is missing',
                                 'sources c is extra'])

    def test_a_whole_missing_kind_is_a_difference(self):
        self.assertEqual(len(self.compare({})), 2)

    def test_fingerprint_holds_no_values(self):
        self.assertNotIn('Logs', str(recovery_check.fingerprint(self.before)))


class ReportTest(unittest.TestCase):
    def run_check(self, check):
        report = recovery_check.Report()
        with contextlib.redirect_stdout(io.StringIO()) as output:
            report.run('events', check)
        return report.checks[0], output.getvalue()

    def test_a_check_that_breaks_is_a_failure(self):
        result, output = self.run_check(mock.Mock(side_effect=RuntimeError('no answer')))
        self.assertEqual(result['result'], 'FAIL')
        self.assertIn('FAIL  events: no answer', output)

    def test_a_failure_lists_its_differences(self):
        result, output = self.run_check(lambda: (False, 'different', ['otel_logs: 2 rows, not 3']))
        self.assertEqual(result['differences'], ['otel_logs: 2 rows, not 3'])
        self.assertIn('otel_logs: 2 rows, not 3', output)


class TimeTest(unittest.TestCase):
    def test_reads_docker_and_application_times(self):
        first = recovery_check.parse_time('2026-01-31T02:00:00.123456789Z')
        self.assertLess(first, recovery_check.parse_time('2026-01-31T02:00:00.124Z'))
        self.assertLess(recovery_check.parse_time('2026-01-31T02:00:00Z'), first)


if __name__ == '__main__':
    unittest.main()
