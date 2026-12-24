"""Offline policy tests: execute the actual chart function without provider imports."""
import ast
from datetime import datetime, timedelta
import math
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock


source = Path(__file__).resolve().parents[1] / 'scripts' / 'market_data.py'
tree = ast.parse(source.read_text(encoding='utf-8'))
names = {'safe_float', 'get_historical', 'HISTORICAL_PERIODS', 'MAX_HISTORICAL_BARS', 'MAX_ACCOUNTING_DAYS', 'MAX_ACCOUNTING_BARS', 'get_historical_range'}
nodes = [node for node in tree.body if
         isinstance(node, ast.FunctionDef) and node.name in names or
         isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in node.targets)]
namespace = {'math': math, 'datetime': datetime, 'timedelta': timedelta}
exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source), 'exec'), namespace)


class HistoricalPolicyTests(unittest.TestCase):
    def setUp(self):
        self.ticker = MagicMock()
        self.factory = MagicMock(return_value=self.ticker)
        namespace['yf'] = SimpleNamespace(Ticker=self.factory)

    def test_unsupported_periods_never_contact_provider(self):
        for period in ('max', 'MAX', '20y', '', '1m'):
            self.assertEqual(namespace['get_historical']('AAPL', period)['code'], 'HISTORICAL_PERIOD_UNSUPPORTED')
        self.factory.assert_not_called()

    def test_every_supported_period_requests_daily_bars(self):
        history = MagicMock()
        history.__len__.return_value = 0
        history.empty = True
        self.ticker.history.return_value = history
        for period in namespace['HISTORICAL_PERIODS']:
            namespace['get_historical']('BTC-USD', period)
            self.ticker.history.assert_called_with(period=period, interval='1d')

    def test_oversize_rejected_before_iteration(self):
        history = MagicMock()
        history.__len__.return_value = namespace['MAX_HISTORICAL_BARS'] + 1
        self.ticker.history.return_value = history
        self.assertEqual(namespace['get_historical']('BTC-USD', '10y')['code'], 'HISTORICAL_BAR_LIMIT')
        history.iterrows.assert_not_called()

    def test_boundary_preserves_all_rows_including_crypto(self):
        history = MagicMock()
        history.empty = False
        count = namespace['MAX_HISTORICAL_BARS']
        self.assertGreaterEqual(count, 3660)
        history.__len__.return_value = count
        history.iterrows.return_value = iter((datetime(2026, 1, 1), {'Close': 42}) for _ in range(count))
        self.ticker.history.return_value = history
        result = namespace['get_historical']('BTC-USD', '10y')
        self.assertEqual(len(result), count)
        self.assertEqual(result[-1]['close'], 42)

    def test_accounting_range_anchors_old_dates_and_includes_close_day(self):
        history = MagicMock()
        history.__len__.return_value = 1
        history.iterrows.return_value = iter([(datetime(2010, 1, 4), {'High': 101, 'Low': 99})])
        self.ticker.history.return_value = history
        result = namespace['get_historical_range']('AAPL', '2010-01-04', '2020-01-03')
        self.ticker.history.assert_called_once_with(start='2010-01-04', end='2020-01-04', interval='1d')
        self.assertEqual(result, [{'date': '2010-01-04', 'high': 101, 'low': 99}])

    def test_invalid_accounting_dates_never_contact_provider(self):
        for start, end in [('1900-01-01', '2020-01-01'), ('2020-1-1', '2020-01-02'), ('2020-02-01', '2020-01-01'), ('bad', '2020-01-01'), ('2020-01-01', '2999-01-01')]:
            self.assertEqual(namespace['get_historical_range']('AAPL', start, end)['code'], 'ACCOUNTING_RANGE_LIMIT')
        self.factory.assert_not_called()

    def test_accounting_bar_limit_precedes_iteration(self):
        history = MagicMock()
        history.__len__.return_value = namespace['MAX_ACCOUNTING_BARS'] + 1
        self.ticker.history.return_value = history
        self.assertEqual(namespace['get_historical_range']('AAPL', '2010-01-04', '2020-01-03')['code'], 'ACCOUNTING_BAR_LIMIT')
        history.iterrows.assert_not_called()

    def test_empty_history_remains_empty(self):
        history = MagicMock()
        history.__len__.return_value = 0
        history.empty = True
        self.ticker.history.return_value = history
        self.assertEqual(namespace['get_historical']('AAPL'), [])
        self.ticker.history.assert_called_with(period='6mo', interval='1d')


if __name__ == '__main__':
    unittest.main()
