"""Offline broker-boundary tests. No SDK client, credential or network is used."""
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import webull_client as client


class HttpError(Exception):
    def __init__(self, status):
        super().__init__('synthetic')
        self.http_status = status


def environment(value=None, **extra):
    values = {'WEBULL_APP_KEY': 'fixture', 'WEBULL_APP_SECRET': 'fixture', **extra}
    if value is not None:
        values['WEBULL_ENVIRONMENT'] = value
    return patch.dict(os.environ, values, clear=True)


class WebullSafetyTests(unittest.TestCase):
    def test_environment_never_guesses_live(self):
        cases = {None: 'sandbox', '': 'sandbox', ' SANDBOX ': 'sandbox', 'uat': 'sandbox', 'test': 'sandbox',
                 'prod': 'prod', 'production': 'prod', 'live': 'prod', 'sandbx': 'invalid', 'paper': 'invalid'}
        for value, expected in cases.items():
            with self.subTest(value=value), environment(value):
                self.assertEqual(client._environment(), expected)

    def test_invalid_environment_blocks_everything_even_with_flags_and_force(self):
        flags = {'WEBULL_TRADING_ENABLED': 'true', 'WEBULL_LIVE_TRADING_ENABLED': 'true'}
        with environment('sandbx', **flags), patch.object(client, 'get_trade_client') as trade:
            self.assertFalse(client.is_configured())
            result = client.place_order('acct', {}, force_cli=True)
            self.assertEqual((result['error'], result['orderOutcome']), ('invalid_environment', 'not_sent'))
            self.assertEqual(client.cancel_order('acct', 'id')['error'], 'not_configured')
            trade.assert_not_called()
        with environment('sandbx'), self.assertRaises(RuntimeError):
            client._build_api_client()

    def place(self, failure):
        order = MagicMock()
        order.place_order.side_effect = failure
        with environment('sandbox', WEBULL_TRADING_ENABLED='true'), \
                patch.object(client, 'get_trade_client', return_value=SimpleNamespace(order_v3=order)):
            return client.place_order('acct', {})['orderOutcome']

    def test_only_definite_client_errors_are_rejections(self):
        for status in (400, 401, 403, 422, 429):
            self.assertEqual(self.place(HttpError(status)), 'rejected')
        for failure in (HttpError(408), HttpError(409), HttpError(500), HttpError(503), HttpError(None), TimeoutError()):
            self.assertEqual(self.place(failure), 'unknown')

    def test_failure_before_sending_is_not_sent(self):
        with environment('sandbox', WEBULL_TRADING_ENABLED='true'), \
                patch.object(client, 'get_trade_client', side_effect=RuntimeError('token')):
            self.assertEqual(client.place_order('acct', {})['orderOutcome'], 'not_sent')


if __name__ == '__main__':
    unittest.main()
