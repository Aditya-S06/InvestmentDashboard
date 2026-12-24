import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from desk_report_limits import REPORT_BYTES, ReportTooLarge, bound_results, check_json_budget, read_bounded_json


class ReportLimitTests(unittest.TestCase):
    def test_utf8_boundary_and_overflow(self):
        self.assertEqual(check_json_budget('€', 5), 5)
        with self.assertRaises(ReportTooLarge):
            check_json_budget('€', 4)

    def test_bounded_read_preserves_original(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'synthetic.json'
            path.write_bytes(b'{"report":"' + b'x' * 32 + b'"}')
            original = path.read_bytes()
            with self.assertRaises(ReportTooLarge):
                read_bounded_json(path, 16)
            self.assertEqual(path.read_bytes(), original)
            self.assertEqual(read_bounded_json(path, len(original)), json.loads(original))

    def test_large_report_is_explicitly_unavailable(self):
        state = {'status': 'completed', 'results': [
            {'ticker': 'AAPL', 'status': 'completed', 'finalState': {'report': 'valid'}},
            {'ticker': 'MSFT', 'status': 'completed', 'finalState': {'report': 'x' * REPORT_BYTES}},
        ]}
        bound_results(state)
        self.assertEqual(state['status'], 'review')
        self.assertEqual(state['results'][0]['finalState'], {'report': 'valid'})
        self.assertEqual(state['results'][1]['status'], 'unavailable')
        self.assertIsNone(state['results'][1]['finalState'])


if __name__ == '__main__':
    unittest.main()
