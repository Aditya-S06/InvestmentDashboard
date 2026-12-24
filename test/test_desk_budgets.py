"""Offline policy and actual HTTP transport tests; no credentials or live network."""
import concurrent.futures
import asyncio
import threading
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from contextlib import ExitStack

from desk_fixture_safety import ROOT
import os
import sys
def file_guard(event, args):
    if event == 'open' and isinstance(args[0], (str, bytes)):
        name = Path(os.fsdecode(args[0])).name
        if name == '.env' or name.startswith('.env.'):
            raise AssertionError('Dotenv access forbidden')
sys.addaudithook(file_guard)
from desk_policy import BUDGETS, TOOL_ROUNDS, config_policy
from desk_runtime import Runtime, DeskLimitError, NODE, transport
import httpx


class BudgetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Allow asyncio's local wakeup socketpair, but prohibit real HTTP.
        cls.network = patch.object(httpx.AsyncHTTPTransport, 'handle_async_request', side_effect=AssertionError('Network forbidden'))
        cls.network.start()

    @classmethod
    def tearDownClass(cls):
        cls.network.stop()

    def runtime(self, **kwargs):
        return Runtime('fast', time.time() + 300, **kwargs)

    def test_policy_and_checkpoint_identity(self):
        self.assertEqual(BUDGETS, {'fast': 300, 'standard': 600, 'deep': 900})
        self.assertEqual(TOOL_ROUNDS, {'fast': 2, 'standard': 5, 'deep': 8})
        import trading_desk_runner as runner
        from desk_checkpoint import effective_config, CONFIG_FIELDS, graph_settings
        with tempfile.TemporaryDirectory() as temp, patch.dict('os.environ', {
            'DESK_QUICK_MODEL': 'deepseek/deepseek-v4.1-flash',
            'DESK_DEEP_MODEL': 'google/gemini-4-hydrogen'}):
            root = Path(temp)
            config = runner.build_config('standard', True, root, root / 'memory.md', root / 'cache')
            saved = {k: config[k] for k in CONFIG_FIELDS}
            rebuilt = effective_config({'depth': 'standard'}, saved, config['backend_url'])
            for key in config_policy('standard'):
                self.assertEqual(config[key], rebuilt[key])
            saved.pop('desk_policy_version')
            with self.assertRaisesRegex(ValueError, 'older Desk'):
                graph_settings({'graphSettings': saved})

    def test_previous_manager_override_migrates_before_client_creation(self):
        import trading_desk_runner as runner
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for model, expected in [('anthropic/claude-haiku-5.5', 'google/gemini-4-hydrogen'),
                                    ('custom/other', 'custom/other')]:
                with patch.dict(os.environ, {'DESK_DEEP_MODEL': model,
                                             'DESK_QUICK_MODEL': 'deepseek/deepseek-v4.1-flash-1017'}):
                    config = runner.build_config('fast', False, root, root / 'memory.md', root / 'cache')
                    self.assertEqual(config['deep_think_llm'], expected)
                    self.assertEqual(config['quick_think_llm'], 'deepseek/deepseek-v4.1-flash-1017')

    def test_manager_404_is_specific_sanitized_and_never_replayed(self):
        from desk_policy import public_failure
        calls = []
        def respond(request):
            calls.append(True)
            return httpx.Response(404, json={'error': {'message': 'No endpoints support the requested parameters PRIVATE_TEXT'}})
        runtime = self.runtime()
        token = NODE.set('Research Manager')
        try:
            with httpx.Client(transport=transport(runtime, 'deep', httpx.MockTransport(respond))) as client:
                with self.assertRaises(DeskLimitError):
                    client.post('https://example.invalid', json={})
        finally:
            NODE.reset(token)
        self.assertEqual(len(calls), 1)
        self.assertEqual(runtime.attempts[0]['status'], 'http_404')
        self.assertEqual(public_failure(runtime.stopped),
                         'Research Manager received HTTP 404 (no endpoint matched the requested parameters). Research incomplete.')
        self.assertNotIn('PRIVATE_TEXT', json.dumps(runtime.summary()))

    def test_invalid_manager_setting_stops_before_analyst_spend(self):
        from desk_policy import MODEL_FAILURE
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'usage-NVDA.json'
            for model in ('google/gemini-4-hydrogen:batch', 'google/openai/fixture'):
                with self.assertRaises(DeskLimitError):
                    self.runtime(path=path, settings={'deep_think_llm': model})
                usage = json.loads(path.read_bytes())['desk_usage']
                self.assertEqual(usage['stop_reason'], MODEL_FAILURE)
                self.assertEqual(usage['attempts'], [])

    def test_parallel_reservations_never_exceed_allowance(self):
        runtime = self.runtime()
        def admit(_):
            try:
                return runtime.admit({'messages': 'x' * 100_000}, 'quick')
            except DeskLimitError:
                return None
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            list(pool.map(admit, range(32)))
        self.assertLessEqual(runtime.reserved, .50)
        self.assertTrue(runtime.stopped)
        count = len(runtime.attempts)
        with self.assertRaises(DeskLimitError):
            runtime.admit({}, 'quick')  # upstream fallback cannot get new credit
        self.assertEqual(len(runtime.attempts), count)

    def test_usage_reader_and_writer_coordinate_across_open_snapshot(self):
        from desk_supervisor import ExecutionWatch, read
        from desk_process import usage_lock
        with tempfile.TemporaryDirectory() as temp, concurrent.futures.ThreadPoolExecutor(1) as pool:
            path = Path(temp) / 'usage-NVDA.json'
            runtime = self.runtime(path=path)
            watch = ExecutionWatch(path.parent, 'NVDA')
            started = threading.Event()
            def tool():
                started.set()
                return runtime.tool('fixture', lambda: 'ok', (), {})
            with usage_lock(path), path.open('rb') as snapshot:
                self.assertIsNone(watch.expired())
                self.assertIsNone(watch.stamp)  # busy: poll again on next tick
                future = pool.submit(tool)
                self.assertTrue(started.wait(2))
                self.assertRaises(concurrent.futures.TimeoutError, future.result, .04)
                self.assertEqual(json.load(snapshot)['desk_usage']['tools'], [])
            self.assertEqual(future.result(timeout=2), 'ok')
            self.assertIsNone(watch.expired())
            self.assertIsNotNone(watch.stamp)
            self.assertEqual(read(path)['desk_usage']['tools'][0]['status'], 'done')

    def test_usage_retry_never_replays_request_and_persistent_failure_blocks_admission(self):
        from desk_policy import USAGE_FAILURE
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'usage-NVDA.json'
            runtime = self.runtime(path=path)
            error = PermissionError('private fixture path')
            error.winerror = 5
            replace = os.replace
            renames, requests = [], []
            def transient(src, dest):
                renames.append(src)
                if len(renames) == 2:  # response already returned
                    raise error
                replace(src, dest)
            def respond(request):
                requests.append(request)
                return httpx.Response(200, json={'choices': [], 'usage': {'cost': .001}})
            with httpx.Client(transport=transport(runtime, 'quick', httpx.MockTransport(respond))) as client:
                with patch('desk_process.os.replace', side_effect=transient):
                    client.post('https://example.invalid', json={})
                self.assertEqual(renames[1], renames[2])
                self.assertEqual(runtime.spent, .001)
                with patch('desk_process.os.replace', side_effect=error) as denied:
                    with self.assertRaises(DeskLimitError) as failure:
                        client.post('https://example.invalid', json={})
                    self.assertEqual(str(failure.exception), USAGE_FAILURE)
                    self.assertEqual(denied.call_count, 6)
                with self.assertRaises(DeskLimitError):
                    client.post('https://example.invalid', json={})
            self.assertEqual(len(requests), 1)
            self.assertFalse(list(path.parent.glob('usage-*.tmp')))

    def test_real_transport_bounds_prices_tokens_retry_and_usage(self):
        seen = []
        def respond(request):
            seen.append((json.loads(request.content), request.extensions))
            if len(seen) == 1:
                return httpx.Response(429, json={'error': {'message': 'synthetic'}})
            return httpx.Response(200, json={'choices': [{'finish_reason': 'stop', 'message': {'content': 'ok'}}],
                'usage': {'cost': .003, 'prompt_tokens': 100, 'completion_tokens': 20,
                          'completion_tokens_details': {'reasoning_tokens': 10}}})
        runtime = self.runtime()
        with httpx.Client(transport=transport(runtime, 'quick', httpx.MockTransport(respond))) as client, patch('desk_runtime.time.sleep'):
            result = client.post('https://example.invalid/chat/completions', json={'model': 'fixture', 'max_completion_tokens': 999999, 'messages': []})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][0]['max_tokens'], 4096)
        self.assertNotIn('max_completion_tokens', seen[0][0])
        self.assertEqual(seen[0][0]['provider']['max_price']['completion'], 1.5)
        self.assertLessEqual(seen[0][1]['timeout']['read'], 25)
        self.assertEqual(runtime.spent, .003)
        self.assertGreater(runtime.reserved, 0)  # 429 billing unknown, not free
        self.assertEqual(runtime.attempts[-1]['reasoning_tokens'], 10)

    def test_real_manager_structured_request_matches_realtime_route(self):
        import trading_desk_runner as runner
        from desk_execution import install_clients
        from tradingagents.graph import trading_graph
        from pydantic import BaseModel

        class ManagerDecision(BaseModel):
            summary: str

        seen = []
        async def respond(request):
            seen.append(json.loads(request.content))
            call = {'id': 'fixture', 'type': 'function', 'function': {
                'name': 'ManagerDecision', 'arguments': json.dumps({'summary': 'complete'})}}
            return httpx.Response(200, json={'id': 'fixture', 'model': 'google/gemini-4-hydrogen',
                'object': 'chat.completion', 'choices': [{'index': 0, 'finish_reason': 'tool_calls',
                    'message': {'role': 'assistant', 'content': None, 'tool_calls': [call]}}]})

        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
                'OPENROUTER_API_KEY': 'offline-sentinel', 'DESK_DEEP_MODEL': 'anthropic/claude-haiku-5.5',
                'DESK_QUICK_MODEL': 'deepseek/deepseek-v4.1-flash-1017'}), patch(
                'desk_execution.transport', side_effect=lambda rt, tier: transport(rt, tier, httpx.MockTransport(respond))):
            root = Path(temp)
            config = runner.build_config('fast', False, root, root / 'memory.md', root / 'cache')
            restore, clients = install_clients(self.runtime())
            try:
                llm = trading_graph.create_tier_client(config, 'deep').get_llm()
                result = llm.with_structured_output(ManagerDecision).invoke('Synthetic debate')
                self.assertEqual(result.summary, 'complete')
            finally:
                restore()
                for client in clients:
                    client.close()
        body, = seen
        self.assertEqual(body['model'], 'google/gemini-4-hydrogen')
        self.assertTrue(body['provider']['require_parameters'])
        self.assertNotIn('parallel_tool_calls', body)
        self.assertEqual(body['tool_choice']['function']['name'], 'ManagerDecision')
        self.assertEqual(len(body['tools']), 1)

    def test_realtime_manager_price_reservation_and_effort_at_each_depth(self):
        from desk_policy import SPEND_USD
        self.assertEqual(SPEND_USD, {'fast': .50, 'standard': 1., 'deep': 2.})
        for depth in BUDGETS:
            runtime = Runtime(depth, time.time() + BUDGETS[depth])
            seen = []
            def respond(request):
                seen.append(json.loads(request.content))
                return httpx.Response(200, json={'choices': [], 'usage': {'cost': .01}})
            with httpx.Client(transport=transport(runtime, 'deep', httpx.MockTransport(respond))) as client:
                client.post('https://example.invalid', json={'model': 'google/gemini-4-hydrogen', 'messages': []})
            body, = seen
            self.assertEqual(body['provider']['max_price'], {'prompt': 1.50, 'completion': 7.50})
            self.assertEqual(body['reasoning']['effort'], 'high' if depth == 'deep' else 'medium')
            expected = ((len(json.dumps(body).encode()) + 1024) * 1.50 + 8192 * 7.50) / 1_000_000
            self.assertAlmostEqual(runtime.attempts[0]['reserved_usd'], expected)

    def test_repeated_debates_get_concise_instructions_without_losing_evidence(self):
        from desk_policy import DEBATE_WORDS
        for depth in BUDGETS:
            runtime = Runtime(depth, time.time() + BUDGETS[depth])
            seen = []
            def respond(request):
                seen.append(json.loads(request.content))
                return httpx.Response(200, json={'choices': [{'finish_reason': 'stop', 'message': {'content': 'complete'}}]})
            token = NODE.set('Bull Researcher')
            try:
                with httpx.Client(transport=transport(runtime, 'quick', httpx.MockTransport(respond))) as client:
                    client.post('https://example.invalid', json={'messages': [{'role': 'user', 'content': 'All original evidence'}]})
            finally:
                NODE.reset(token)
            self.assertIn(f'{DEBATE_WORDS[depth]} words', seen[0]['messages'][-1]['content'])
            self.assertEqual(seen[0]['messages'][0]['content'], 'All original evidence')

    def test_truncation_stops_fallback_and_deadline_blocks_network(self):
        runtime = self.runtime()
        called = []
        def respond(request):
            called.append(True)
            return httpx.Response(200, json={'choices': [{'finish_reason': 'length'}], 'usage': {'cost': .001}})
        with httpx.Client(transport=transport(runtime, 'deep', httpx.MockTransport(respond))) as client:
            for _ in range(2):
                with self.assertRaises(DeskLimitError):
                    client.post('https://example.invalid/chat/completions', json={})
        self.assertEqual(len(called), 2)  # one recovery, no further fallback
        runtime = Runtime('fast', time.time() - 1)
        with self.assertRaises(DeskLimitError):
            runtime.admit({}, 'quick')

    def test_tool_reuse_and_explicit_evidence_limit(self):
        runtime = self.runtime()
        calls = []
        def tool(value):
            calls.append(value)
            return {'rows': [value]}
        first = runtime.tool('prices', tool, (1,), {})
        first['rows'].append(2)
        self.assertEqual(runtime.tool('prices', tool, (1,), {}), {'rows': [1]})
        self.assertEqual(calls, [1])
        self.assertTrue(runtime.tools[-1]['cached'])
        self.assertIn('DATA_UNAVAILABLE', runtime.tool('large', lambda: 'x' * 32_001, (), {}))

    def test_failed_state_keeps_curated_usage_without_payload(self):
        from desk_supervisor import attach_usage, curate_usage
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            runtime = self.runtime(path=root / 'usage-NVDA.json', settings={'quick_think_llm': 'fixture'})
            runtime.admit({'messages': 'NEVER_PERSIST_THIS'}, 'quick')
            state = {'revision': 0, 'results': [{'ticker': 'NVDA', 'status': 'failed', 'finalState': None}]}
            attach_usage(root, state)
            value = state['results'][0]['finalState']
            self.assertEqual(value['desk_usage']['attempts'][0]['status'], 'interrupted')
            self.assertIsNone(value['desk_usage']['attempts'][0]['input_tokens'])
            self.assertIsNone(value['desk_usage']['attempts'][0]['elapsed_ms'])
            self.assertNotIn('NEVER_PERSIST_THIS', (root / 'usage-NVDA.json').read_text())
            self.assertNotIn('headers', curate_usage({'headers': 'no'}))
            self.assertIsNone(curate_usage({'stop_reason': 'raw provider text'})['stop_reason'])

    def test_actual_langchain_client_preserves_reasoning_blocks(self):
        import trading_desk_runner
        from desk_execution import install_clients
        from tradingagents.graph import trading_graph
        runtime = self.runtime()
        restore, clients = install_clients(runtime)
        try:
            with patch.dict('os.environ', {'OPENROUTER_API_KEY': 'offline-sentinel'}):
                client = trading_graph.create_tier_client({'llm_provider': 'openrouter',
                    'quick_think_llm': 'deepseek/deepseek-v4.1-flash', 'llm_max_retries': 0}, 'quick').get_llm()
            response = {'choices': [{'index': 0, 'finish_reason': 'tool_calls', 'message': {
                'role': 'assistant', 'content': '', 'reasoning_details': [{'type': 'reasoning.text', 'text': 'opaque'}],
                'tool_calls': [{'id': 'one', 'type': 'function', 'function': {'name': 'prices', 'arguments': '{}'}}]}}]}
            result = client._create_chat_result(response)
            outgoing = client._get_request_payload([result.generations[0].message])
            self.assertEqual(outgoing['messages'][0]['reasoning_details'][0]['text'], 'opaque')
            self.assertEqual(client.max_retries, 0)
        finally:
            restore()
            for client in clients:
                client.close()

    def test_memory_only_exposes_one_pending_entry_and_restores_context(self):
        import trading_desk_runner
        from desk_execution import memory_step
        from desk_runtime import MEMORY
        from types import SimpleNamespace
        entries = [{'ticker': 'NVDA', 'date': '2026-09-01'}, {'ticker': 'AAPL', 'date': '2026-09-02'}]
        seen = []
        log = SimpleNamespace(get_pending_entries=lambda: entries,
            get_past_context=lambda *a, **kw: 'known as of date')
        graph = SimpleNamespace(memory_log=log, config={}, reflector=None, _memory_as_of=lambda d: d)
        def settle(ticker, view, *args, **kwargs):
            seen.extend(view.get_pending_entries())
            self.assertTrue(MEMORY.get())
            self.assertFalse(kwargs['wait'])
            return SimpleNamespace(settled=[('NVDA', '2026-09-01')])
        with patch('tradingagents.memory.settlement.settle_pending', side_effect=settle):
            result = memory_step(graph, {'company_of_interest': 'AAPL', 'trade_date': '2026-10-01'}, self.runtime())
        self.assertEqual(len(seen), 1)
        self.assertEqual(result['past_context'], 'known as of date')
        self.assertIn('deferred', result['memory_note'])
        self.assertFalse(MEMORY.get())

    def test_dripping_response_body_is_cancelled_at_elapsed_deadline_all_depths(self):
        for depth in BUDGETS:
            with self.subTest(depth=depth):
                closed = []
                class Drip(httpx.AsyncByteStream):
                    async def __aiter__(self):
                        for _ in range(50):
                            await asyncio.sleep(.01)  # activity does not reset total deadline
                            yield b' '
                        yield b'{}'
                    async def aclose(self):
                        closed.append(True)
                async def respond(request):
                    return httpx.Response(200, stream=Drip())
                runtime = Runtime(depth, time.time() + BUDGETS[depth])
                started = time.monotonic()
                with patch.object(runtime, 'request_seconds', return_value=.08), httpx.Client(
                        transport=transport(runtime, 'quick', httpx.MockTransport(respond))) as client:
                    with self.assertRaisesRegex(DeskLimitError, 'elapsed deadline'):
                        client.post('https://example.invalid', json={})
                self.assertLess(time.monotonic() - started, .5)
                self.assertTrue(closed)
                self.assertEqual(runtime.attempts[0]['status'], 'elapsed_timeout')
                self.assertEqual(len(runtime.attempts), 1)
                self.assertGreater(runtime.reserved, 0)

    def test_truncation_recovery_keeps_evidence_and_records_both_charges(self):
        runtime = self.runtime()
        seen = []
        def respond(request):
            seen.append(json.loads(request.content))
            return httpx.Response(200, json={'choices': [{'finish_reason': 'length' if len(seen) == 1 else 'stop',
                'message': {'content': 'partial' if len(seen) == 1 else 'complete'}}], 'usage': {'cost': .001}})
        with patch('desk_runtime.time.sleep'), httpx.Client(transport=transport(runtime, 'quick', httpx.MockTransport(respond))) as client:
            result = client.post('https://example.invalid', json={'messages': [{'role': 'user', 'content': 'Keep all source evidence'}]})
        self.assertEqual(result.json()['choices'][0]['message']['content'], 'complete')
        self.assertEqual([r['status'] for r in runtime.attempts], ['truncated', 'done'])
        self.assertAlmostEqual(runtime.spent, .002)
        self.assertIsNone(runtime.stopped)
        self.assertEqual(seen[0]['messages'][0], seen[1]['messages'][0])
        self.assertNotIn('partial', json.dumps(seen[1]))
        self.assertIn('250 words', seen[1]['messages'][-1]['content'])

    def test_stage_budgets_reserve_later_work_for_every_depth(self):
        from desk_policy import PHASE_SECONDS
        for depth in BUDGETS:
            with self.subTest(depth=depth):
                self.assertEqual(sum(PHASE_SECONDS[depth].values()), BUDGETS[depth] - 30)
                runtime = Runtime(depth, time.time() + BUDGETS[depth])
                runtime.begin_node('Market Analyst')
                runtime.begin_node('Fundamentals Analyst')
                self.assertEqual(runtime.node_deadlines['Market Analyst'], runtime.node_deadlines['Fundamentals Analyst'])
                self.assertLessEqual(runtime.node_deadlines['Market Analyst'] - time.monotonic(), PHASE_SECONDS[depth]['analysts'])
                runtime.begin_node('Bull Researcher')
                runtime.begin_node('Bear Researcher')
                self.assertEqual(runtime.node_deadlines['Bull Researcher'], runtime.node_deadlines['Bear Researcher'])
                future = sum(v for k, v in PHASE_SECONDS[depth].items() if k not in ('analysts', 'debate'))
                self.assertAlmostEqual(runtime.node_deadlines['Bull Researcher'], runtime.monotonic_deadline - 10 - future)
                runtime.node_deadlines['Bull Researcher'] = time.monotonic() - 1
                token = NODE.set('Bull Researcher')
                try:
                    with self.assertRaisesRegex(DeskLimitError, 'stage deadline'):
                        runtime.admit({}, 'quick')
                finally:
                    NODE.reset(token)
                self.assertEqual(runtime.attempts, [])

    def test_slow_tool_returns_gap_and_discards_late_result(self):
        from desk_policy import TOOL_SECONDS
        runtime = self.runtime()
        release, finished = threading.Event(), threading.Event()
        def slow():
            release.wait(1)
            finished.set()
            return 'late evidence'
        try:
            with patch.dict(TOOL_SECONDS, fast=.05):
                started = time.monotonic()
                result = runtime.tool('slow', slow, (), {})
                self.assertLess(time.monotonic() - started, .5)
            self.assertIn('DATA_UNAVAILABLE', result)
            self.assertEqual(runtime.tools[0]['status'], 'timeout')
            release.set()
            self.assertTrue(finished.wait(1))
            self.assertNotIn('value', next(iter(runtime.cache.values())))
            self.assertEqual(runtime.tools[0]['status'], 'timeout')
        finally:
            release.set()

    def test_pacing_asks_analyst_to_wrap_before_another_tool_cycle(self):
        import trading_desk_runner
        from desk_execution import install_pacing
        import tradingagents.graph.setup as setup
        from langchain_core.messages import HumanMessage, ToolMessage
        from tradingagents.agents.analysts.turn import WRAP_UP
        runtime = self.runtime()
        seen = []
        with patch.object(setup, 'create_market_analyst', return_value=lambda state: seen.append(state) or {'market_report': 'complete'}):
            restore = install_pacing(runtime)
            try:
                agent = setup.create_market_analyst(None)
                runtime.begin_node('Market Analyst')
                runtime.phase_deadlines['analysts'] = time.monotonic() + 40
                agent({'messages': [HumanMessage('initial ticker')]})
                agent({'messages': [ToolMessage('all evidence retained', tool_call_id='fixture')]})
            finally:
                restore()
        self.assertEqual(len(seen[0]['messages']), 1)  # never suppress initial data gathering
        self.assertEqual(seen[1]['messages'][-1].content, WRAP_UP)
        self.assertEqual(seen[1]['messages'][0].content, 'all evidence retained')

    def test_partial_reports_survive_failure_without_becoming_completed(self):
        from desk_supervisor import attach_usage
        from desk_process import atomic_json
        from desk_policy import public_failure
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            atomic_json(root / 'partial-NVDA.json', {'news_report': 'completed memo', 'messages': 'DO NOT RETAIN'})
            state = {'revision': 0, 'results': [{'ticker': 'NVDA', 'status': 'failed', 'signal': None, 'finalState': None}]}
            attach_usage(root, state)
            self.assertEqual(state['results'][0]['finalState'], {'news_report': 'completed memo'})
            self.assertEqual(state['results'][0]['status'], 'failed')
            self.assertIsNone(state['results'][0]['signal'])
        self.assertEqual(public_failure('Model output truncated; research incomplete'), 'Model output truncated; research incomplete')
        self.assertIsNone(public_failure('raw error with private host or key'))

    def test_actual_langchain_invoke_uses_metered_transport_and_no_sdk_retries(self):
        import trading_desk_runner
        from desk_execution import install_clients
        from tradingagents.graph import trading_graph
        runtime = self.runtime()
        seen = []
        async def respond(request):
            seen.append(json.loads(request.content))
            return httpx.Response(200, json={'id': 'fixture', 'model': 'fixture', 'object': 'chat.completion',
                'choices': [{'index': 0, 'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': 'Complete evidence'}}],
                'usage': {'prompt_tokens': 20, 'completion_tokens': 10, 'total_tokens': 30, 'cost': .001}})
        with patch('desk_execution.transport', side_effect=lambda rt, tier: transport(rt, tier, httpx.MockTransport(respond))):
            restore, clients = install_clients(runtime)
            try:
                with patch.dict('os.environ', {'OPENROUTER_API_KEY': 'offline-sentinel'}):
                    llm = trading_graph.create_tier_client({'llm_provider': 'openrouter', 'quick_think_llm': 'fixture', 'llm_max_retries': 9}, 'quick').get_llm()
                self.assertEqual(llm.invoke('evidence').content, 'Complete evidence')
                self.assertEqual(llm.max_retries, 0)
                self.assertEqual(len(seen), 1)
                self.assertAlmostEqual(runtime.spent, .001)
            finally:
                restore()
                for client in clients:
                    client.close()

    def test_real_workflow_completes_all_stages_at_each_depth_with_pacing(self):
        import trading_desk_runner
        import tradingagents.graph.setup as setup
        from tradingagents.graph.conditional_logic import ConditionalLogic
        from tradingagents.graph.propagation import Propagator
        from langchain_core.messages import AIMessage
        from desk_execution import install_pacing
        for depth, rounds in [('fast', 1), ('standard', 3), ('deep', 5)]:
            with self.subTest(depth=depth), ExitStack() as stack:
                runtime = Runtime(depth, time.time() + BUDGETS[depth])
                visited = []
                def report(key):
                    def node(state):
                        visited.append(NODE.get())
                        return {key: 'complete evidence', 'messages': [AIMessage('complete evidence')]}
                    return node
                for factory, key in [('create_market_analyst', 'market_report'), ('create_news_analyst', 'news_report'),
                                     ('create_fundamentals_analyst', 'fundamentals_report')]:
                    stack.enter_context(patch.object(setup, factory, return_value=report(key)))
                def debate(speaker, key):
                    def node(state):
                        visited.append(NODE.get())
                        debate = dict(state[key])
                        debate.update(count=debate['count'] + 1, current_response=speaker, latest_speaker=speaker)
                        return {key: debate}
                    return node
                for factory, speaker in [('create_bull_researcher', 'Bull'), ('create_bear_researcher', 'Bear')]:
                    stack.enter_context(patch.object(setup, factory, return_value=debate(speaker, 'investment_debate_state')))
                for factory, speaker in [('create_aggressive_debator', 'Aggressive'), ('create_conservative_debator', 'Conservative'), ('create_neutral_debator', 'Neutral')]:
                    stack.enter_context(patch.object(setup, factory, return_value=debate(speaker, 'risk_debate_state')))
                def decision(key):
                    def node(state):
                        visited.append(NODE.get())
                        return {key: 'complete proposal', 'final_rating': 'REVIEW'} if key == 'final_trade_decision' else {key: 'complete proposal'}
                    return node
                for factory, key in [('create_research_manager', 'investment_plan'), ('create_trader', 'trader_investment_plan'), ('create_portfolio_manager', 'final_trade_decision')]:
                    stack.enter_context(patch.object(setup, factory, return_value=decision(key)))
                restore = install_pacing(runtime)
                try:
                    graph = setup.GraphSetup(None, None, ConditionalLogic(rounds, rounds), TOOL_ROUNDS[depth]).setup_graph(['market', 'news', 'fundamentals']).compile()
                finally:
                    restore()
                result = graph.invoke(Propagator().create_initial_state('NVDA', '2026-10-14'), {'recursion_limit': 100})
                self.assertEqual(result['investment_debate_state']['count'], rounds * 2)
                self.assertEqual(result['risk_debate_state']['count'], rounds * 3)
                self.assertEqual(result['final_rating'], 'REVIEW')
                self.assertEqual(visited[-1], 'Portfolio Manager')
                self.assertEqual(set(runtime.phase_deadlines), {'analysts', 'debate', 'research_manager', 'trader', 'risk', 'portfolio_manager'})

    def test_abandoned_data_worker_cannot_begin_more_work(self):
        from desk_runtime import bounded_tool_call, DeskWorkTimeout
        runtime = self.runtime()
        release, finished = threading.Event(), threading.Event()
        observed = []
        def worker():
            release.wait(1)
            try:
                runtime.check()
                observed.append('bad: continued work')
            except DeskWorkTimeout:
                observed.append('deadline enforced')
            finally:
                finished.set()
        try:
            with self.assertRaises(DeskWorkTimeout):
                bounded_tool_call(worker, .03)
            release.set()
            self.assertTrue(finished.wait(1))
            self.assertEqual(observed, ['deadline enforced'])
            self.assertIsNone(runtime.stopped)
        finally:
            release.set()

    def test_watchdog_clears_completed_requests_and_ignores_unknown_error_text(self):
        from desk_supervisor import ExecutionWatch
        from desk_process import atomic_json, usage_lock
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            runtime = self.runtime(path=root / 'usage-NVDA.json')
            watch = ExecutionWatch(root, 'NVDA')
            index = runtime.admit({}, 'quick', time.monotonic() + 1)
            self.assertIsNone(watch.expired())
            with patch('desk_supervisor.time.time', return_value=time.time() + 4):
                with usage_lock(runtime.path):
                    self.assertIsNone(watch.expired())
                self.assertIn('model elapsed deadline', watch.expired())
            runtime.finish(index, 'done', .01, {'cost': .001})
            self.assertIsNone(watch.expired())
            atomic_json(root / 'usage-NVDA.json', {'watchdog': {'at': 1, 'reason': 'private host/key'}})
            self.assertIsNone(watch.expired())


if __name__ == '__main__':
    unittest.main()
