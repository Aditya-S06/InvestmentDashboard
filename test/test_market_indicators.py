"""Offline indicator tests on synthetic prices. The provider is always mocked."""
from pathlib import Path
import json
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import market_data as md
import pandas as pd


def bars(closes):
    return pd.DataFrame({'Close': closes, 'High': [c + 1 for c in closes], 'Low': [c - 1 for c in closes],
                         'Volume': [1000.0] * len(closes)})


WAVY = [100 + i * 0.1 + (i % 7) - (i % 3) * 1.5 for i in range(250)]
EMPTY = pd.DataFrame()


class IndicatorTests(unittest.TestCase):
    def test_rsi_matches_a_published_wilder_example(self):
        # Widely published 14-period worked example; the first value is about 70.5.
        closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00]
        series = md.rsi_series(closes)
        self.assertAlmostEqual(series[0], 70.46, delta=0.1)
        self.assertAlmostEqual(series[1], 66.25, delta=0.1)

    def test_rsi_edges(self):
        self.assertEqual(md.rsi_series([1.0] * 14), [])
        self.assertEqual(md.rsi_series([1.0] * 20)[-1], 50)
        self.assertEqual(md.rsi_series(list(range(1, 30)))[-1], 100)
        self.assertEqual(md.rsi_series(list(range(30, 1, -1)))[-1], 0)

    def test_every_view_reports_the_same_rsi(self):
        hist = bars(WAVY)
        self.assertAlmostEqual(md.compute_technicals('X', hist)['rsi'], md.compute_technical_indicators(hist)['rsi_14'], delta=0.06)
        self.assertAlmostEqual(md.compute_technicals('X', hist)['macdHist'], md.compute_technical_indicators(hist)['macd_histogram'], places=3)

    def test_divergence_needs_a_higher_high_and_a_lower_rsi(self):
        closes = [10.0] * 20
        closes[5], closes[15] = 20.0, 21.0
        rsi = [50.0] * 20
        rsi[5], rsi[15] = 75.0, 60.0
        self.assertTrue(md.bearish_divergence(closes, rsi))
        rsi[15] = 76.0
        self.assertFalse(md.bearish_divergence(closes, rsi))  # RSI confirmed the high
        rsi[15] = 74.0
        self.assertFalse(md.bearish_divergence(closes, rsi))  # within noise
        rsi[15], closes[15] = 60.0, 19.0
        self.assertFalse(md.bearish_divergence(closes, rsi))  # no higher high

    def test_missing_data_is_never_neutral(self):
        self.assertIsNone(md.compute_technicals('X', EMPTY)['rsi'])
        self.assertEqual(md._sentiment_from(EMPTY, [])['label'], 'Unavailable')
        self.assertIsNone(md._sentiment_from(EMPTY, [])['score'])
        self.assertIsNone(md._risk_from(EMPTY, {})['score'])
        self.assertIsNone(md._risk_from(bars(WAVY), {})['score'])  # one input is not a composite
        with patch.object(md, 'yf', SimpleNamespace(Ticker=lambda s: SimpleNamespace(history=lambda **k: EMPTY))):
            self.assertIsNone(md.compute_position_sizing('X')['suggestedPercent'])

    def test_partial_risk_and_sentiment_reweight_present_inputs(self):
        risk = md._risk_from(EMPTY, {'beta': 1.0, 'debtToEquity': 100})
        self.assertEqual(risk['score'], round((50 * 0.4 + 50 * 0.25) / 0.65))
        self.assertIsNone(risk['components']['volRank'])
        self.assertNotIn('ivRank', risk['components'])
        sentiment = md._sentiment_from(bars(WAVY), [])
        self.assertIsNone(sentiment['components']['newsSentiment'])
        self.assertIsInstance(sentiment['score'], int)

    def test_quote_carries_its_own_time_and_honest_gaps(self):
        quote = md._quote_from_info('x', {'currentPrice': 10, 'regularMarketTime': 1766606400})
        self.assertEqual(quote['asOf'], '2025-12-24T20:00:00Z')
        for field in ('beta', 'trailingPE', 'debtToEquity', 'change', 'changePercent'):
            self.assertIsNone(quote[field])
        self.assertIsNone(md._quote_from_info('x', {})['asOf'])
        json.dumps(quote, allow_nan=False)

    def test_macro_uses_a_live_short_rate(self):
        info = {'regularMarketPrice': 3.5, 'regularMarketChangePercent': 0.2, 'previousClose': 3.4}
        with patch.object(md, 'yf', SimpleNamespace(Ticker=lambda s: SimpleNamespace(info=info))):
            macro = md.get_macro_data()
        self.assertEqual(macro['treasury3m'], {'value': 3.5, 'change': 0.2})
        self.assertNotIn('fedFunds', macro)


if __name__ == '__main__':
    unittest.main()
