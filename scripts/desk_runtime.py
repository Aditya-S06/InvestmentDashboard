"""Per-ticker admission and numeric telemetry. No provider/config file loading.

Reservations precede network work under a lock. Unknown/broken responses retain
their reservation. The supervisor remains the authoritative hard wall deadline.
"""
import copy
import asyncio
import json
import math
import threading
import time
from contextvars import ContextVar, copy_context
from queue import Queue, Empty
from contextlib import contextmanager

from desk_policy import (VERSION, USAGE_FAILURE, MODEL_FAILURE, SPEND_USD, MAX_ATTEMPTS, OUTPUT_TOKENS,
                         REQUEST_SECONDS, PRICE_CEILINGS, MAX_INPUT_BYTES,
                         MAX_EVIDENCE_BYTES, route_failure)
from desk_policy import (PHASE_SECONDS, FINALIZE_SECONDS, FAST_REQUEST_SECONDS,
                         TOOL_SECONDS, NODE_PHASE, REPORT_WORDS, DEBATE_WORDS)
from desk_process import atomic_json, usage_lock

NODE = ContextVar('desk_node', default='graph')
MEMORY = ContextVar('desk_memory_work', default=False)
TASK_DEADLINE = ContextVar('desk_data_deadline', default=None)


class DeskLimitError(RuntimeError):
    pass


class DeskWorkTimeout(DeskLimitError):
    pass


def bounded_tool_call(func, seconds):
    """Return at the deadline; never join an uncooperative vendor thread.

    Read-only vendor work runs in a daemon under the graph process's existing
    supervisor containment. Its context retains the deadline; subsequent data
    calls are rejected. Late results cannot enter reports or usage accounting.
    """
    result = Queue(maxsize=1)
    context = copy_context()
    deadline = time.monotonic() + max(0, seconds)
    def execute():
        previous = TASK_DEADLINE.get()
        TASK_DEADLINE.set(min(previous, deadline) if previous is not None else deadline)
        return func()
    def run():
        try:
            result.put((True, context.run(execute)))
        except BaseException as exc:
            result.put((False, exc))
    threading.Thread(target=run, daemon=True).start()
    try:
        ok, value = result.get(timeout=max(0, seconds))
    except Empty:
        raise DeskWorkTimeout('Data request elapsed deadline reached') from None
    if not ok:
        raise value
    return value


@contextmanager
def timed_lock(lock, seconds):
    acquired = lock.acquire(timeout=max(0, seconds))
    try:
        yield acquired
    finally:
        if acquired:
            lock.release()


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0 else None


class Runtime:
    def __init__(self, depth, deadline, path=None, settings=None):
        self.depth, self.deadline, self.path = depth, deadline, path
        self.settings = settings or {}
        self.lock = threading.RLock()
        self.attempts, self.tools = [], []
        self.spent = self.reserved = 0.
        self.stopped = None
        self.stop_at = None
        self.cache, self.evidence = {}, {}
        self.memory_deadline = None
        self.monotonic_deadline = time.monotonic() + max(0, deadline - time.time())
        self.phase_deadlines, self.node_deadlines = {}, {}
        self.tool_slots = threading.BoundedSemaphore(12)
        # Reject batch-only or double-prefixed model IDs before analysts
        # spend credits on a run whose manager configuration cannot work.
        for field in ('quick_think_llm', 'deep_think_llm'):
            model = self.settings.get(field)
            if isinstance(model, str) and (model.lower().endswith(':batch') or model.count('/') > 1):
                self.stop(MODEL_FAILURE)
        self.publish()

    def remaining(self):
        return min(self.deadline - time.time(), self.monotonic_deadline - time.monotonic())

    def request_seconds(self, tier):
        return (FAST_REQUEST_SECONDS if self.depth == 'fast' else REQUEST_SECONDS)[tier]

    def begin_node(self, name):
        phase = NODE_PHASE.get(name)
        if phase is None:
            return
        with self.lock:
            schedule = PHASE_SECONDS[self.depth]
            phases = list(schedule)
            future = sum(schedule[p] for p in phases[phases.index(phase) + 1:])
            if phase not in self.phase_deadlines:
                latest = self.monotonic_deadline - FINALIZE_SECONDS - future
                # Keep the advertised analyst ceiling. Subsequent stages may
                # reuse saved time, but never consume later stages' allocation.
                self.phase_deadlines[phase] = (min(time.monotonic() + schedule[phase], latest)
                                               if phase == 'analysts' else latest)
            deadline = self.phase_deadlines[phase]
            self.node_deadlines[name] = deadline

    def work_remaining(self):
        deadline = self.node_deadlines.get(NODE.get(), self.monotonic_deadline - FINALIZE_SECONDS)
        remaining = min(self.remaining(), deadline - time.monotonic())
        if MEMORY.get() and self.memory_deadline is not None:
            remaining = min(remaining, self.memory_deadline - time.monotonic())
        if TASK_DEADLINE.get() is not None:
            remaining = min(remaining, TASK_DEADLINE.get() - time.monotonic())
        return remaining

    def check(self):
        if self.stopped:
            raise DeskLimitError(self.stopped)
        if self.remaining() <= 0:
            self.stop('Desk ticker deadline reached')
        if TASK_DEADLINE.get() is not None and time.monotonic() >= TASK_DEADLINE.get():
            raise DeskWorkTimeout('Data worker elapsed deadline reached')
        if self.work_remaining() <= 0:
            if MEMORY.get():
                raise DeskWorkTimeout('Memory maintenance deadline reached')
            self.stop(f'{NODE.get()} stage deadline reached; research incomplete')

    def stop(self, reason):
        with self.lock:
            self.stopped = self.stopped or reason
            self.publish()
        raise DeskLimitError(reason)

    def summary(self):
        return {'policy_version': VERSION, 'budget_usd': SPEND_USD[self.depth],
                'spent_usd': round(self.spent, 8), 'reserved_usd': round(self.reserved, 8),
                'attempts': copy.deepcopy(self.attempts), 'tools': copy.deepcopy(self.tools),
                'stop_reason': self.stopped}

    def publish(self):
        if self.path:
            if self.stopped == USAGE_FAILURE:
                raise DeskLimitError(USAGE_FAILURE)
            # The process supervisor is the backstop if DNS/native cleanup
            # ignores coroutine cancellation. Never infer a completed request.
            from desk_policy import public_failure
            pending = [r for r in self.attempts if r['status'] == 'pending'
                       and r['tier'] != 'memory' and r.get('deadline_at') is not None]
            first = min(pending, key=lambda r: r['deadline_at']) if pending else None
            reason = public_failure(self.stopped)
            if reason and self.stop_at is None:
                self.stop_at = time.time() + 2
            watchdog = {'at': self.stop_at, 'reason': reason} if reason else (
                {'at': first['deadline_at'] + 2, 'reason': public_failure(
                    f'{first["node"]} model elapsed deadline reached; research incomplete')} if first else None)
            snapshot = {'run_settings': self.settings, 'desk_usage': self.summary(), 'watchdog': watchdog}
            try:
                until = time.monotonic() + self.work_remaining()
                with usage_lock(self.path, wait=max(0, min(.5, self.work_remaining()))):
                    atomic_json(self.path, snapshot, retry_until=until)
            except (OSError, ValueError):
                # Fail closed under the runtime lock. No other analyst may
                # submit a request after a failed accounting write.
                self.stopped = USAGE_FAILURE
                raise DeskLimitError(USAGE_FAILURE) from None

    def admit(self, payload, tier, deadline=None):
        # Requests are in-memory only. Persist no payload, headers or raw errors.
        size = len(json.dumps(payload, ensure_ascii=False, default=str).encode('utf-8'))
        price_in, price_out = PRICE_CEILINGS[tier]
        reservation = ((size + 1024) * price_in + OUTPUT_TOKENS[tier] * price_out) / 1_000_000
        with self.lock:
            self.check()
            if tier == 'memory' and (self.memory_deadline is None or time.monotonic() >= self.memory_deadline):
                raise DeskLimitError('Memory work deferred')
            if size > MAX_INPUT_BYTES:
                self.stop('Desk input budget reached; reduce evidence or analyst depth')
            if len(self.attempts) >= MAX_ATTEMPTS[self.depth] or self.spent + self.reserved + reservation > SPEND_USD[self.depth]:
                self.stop('Desk cost or attempt budget reached')
            row = {'tier': tier, 'node': NODE.get(), 'status': 'pending',
                   'started_at': time.time(),
                   'deadline_at': time.time() + max(0, deadline - time.monotonic()) if deadline is not None else None,
                   'reserved_usd': reservation, 'elapsed_ms': None,
                   'input_tokens': None, 'output_tokens': None, 'reasoning_tokens': None,
                   'cached_tokens': None, 'cost_usd': None}
            self.attempts.append(row)
            self.reserved += reservation
            self.publish()  # durable reservation before sending
            return len(self.attempts) - 1

    def finish(self, index, status, elapsed, usage=None):
        with self.lock:
            row = self.attempts[index]
            row.update(status=status, elapsed_ms=round(elapsed * 1000))
            usage = usage if isinstance(usage, dict) else {}
            cost = number(usage.get('cost'))
            for source, target in [('prompt_tokens', 'input_tokens'), ('completion_tokens', 'output_tokens')]:
                row[target] = number(usage.get(source))
            for source, detail, target in [('completion_tokens_details', 'reasoning_tokens', 'reasoning_tokens'),
                                           ('prompt_tokens_details', 'cached_tokens', 'cached_tokens')]:
                details = usage.get(source)
                row[target] = number(details.get(detail)) if isinstance(details, dict) else None
            if cost is not None:
                self.reserved -= row['reserved_usd']
                self.spent += cost
                row['cost_usd'] = cost
            # Unknown billing, including network errors, retains the reservation.
            if not self.stopped and self.spent + self.reserved > SPEND_USD[self.depth]:
                self.stopped = 'Desk cost budget reached'
            self.publish()

    def tool(self, name, func, args, kwargs):
        key = (name, json.dumps([args, kwargs], sort_keys=True, default=str))
        # Serialize identical calls only; unrelated analysts continue in parallel.
        with self.lock:
            self.check()
            slot = self.cache.setdefault(key, {'lock': threading.Lock()})
        with timed_lock(slot['lock'], min(TOOL_SECONDS[self.depth], self.work_remaining())) as acquired:
            if not acquired:
                return 'DATA_UNAVAILABLE: Identical data request is still busy; disclose this gap.'
            start = time.monotonic()
            cached = 'value' in slot
            row = {'name': name, 'node': NODE.get(), 'cached': cached, 'status': 'pending',
                   'started_at': time.time(), 'elapsed_ms': None}
            with self.lock:
                if len(self.tools) >= 160:
                    self.stop('Desk tool call budget reached')
                self.tools.append(row)
                self.publish()
            try:
                self.check()
                reserve = self.request_seconds('quick') if NODE_PHASE.get(NODE.get()) == 'analysts' else 0
                seconds = min(TOOL_SECONDS[self.depth], self.work_remaining() - reserve)
                if seconds <= 0:
                    row['status'] = 'deferred'
                    return 'DATA_UNAVAILABLE: Data gathering time is spent; disclose this gap in the report.'
                if cached:
                    value = copy.deepcopy(slot['value'])
                else:
                    # A timed-out worker holds its slot until it actually exits.
                    if not self.tool_slots.acquire(timeout=max(0, min(seconds, 1))):
                        row['status'] = 'deferred'
                        return 'DATA_UNAVAILABLE: Data workers are busy; disclose this gap.'
                    def execute():
                        try:
                            return func(*args, **kwargs)
                        finally:
                            self.tool_slots.release()
                    try:
                        value = bounded_tool_call(execute, seconds)
                    except DeskWorkTimeout:
                        row['status'] = 'timeout'
                        return 'DATA_UNAVAILABLE: Data request exceeded its elapsed-time limit; disclose this gap.'
                # Refuse oversized evidence explicitly, never silently cut tables.
                size = len(json.dumps(value, ensure_ascii=False, default=str).encode('utf-8'))
                with self.lock:
                    owner = NODE.get()
                    total = self.evidence.get(owner, 0) + size
                    if total > MAX_EVIDENCE_BYTES:
                        value = 'DATA_UNAVAILABLE: Desk evidence budget reached; report this data gap.'
                    else:
                        self.evidence[owner] = total
                    if not cached:
                        slot['value'] = copy.deepcopy(value)
                    row['status'] = 'done'
                return value
            except Exception:
                row['status'] = 'failed'
                raise
            finally:
                with self.lock:
                    row['elapsed_ms'] = round((time.monotonic() - start) * 1000)
                    self.publish()


def transport(runtime, tier, inner=None):
    """OpenRouter JSON transport with bounded, individually metered attempts."""
    import httpx

    class BudgetTransport(httpx.BaseTransport):
        def handle_request(self, request):
            selected = 'memory' if MEMORY.get() else tier
            payload = json.loads(request.content)
            if payload.get('stream'):
                raise DeskLimitError('Desk requires accounted non-streaming model responses')
            payload['max_tokens'] = OUTPUT_TOKENS[selected]
            payload.pop('max_completion_tokens', None)
            # LangChain adds this OpenAI flag for structured output. Gemini's
            # routes support the forced schema tool but do not advertise the
            # flag. Preserve strict routing and the required function choice.
            if (selected == 'deep' and payload.get('parallel_tool_calls') is False
                    and len(payload.get('tools') or []) == 1 and isinstance(payload.get('tool_choice'), dict)):
                payload.pop('parallel_tool_calls')
            # Both managers use the deep tier even in Fast and Standard runs.
            manager_effort = 'high' if runtime.depth == 'deep' else 'medium'
            payload['reasoning'] = {'effort': manager_effort if selected == 'deep' else 'low'}
            payload['provider'] = {'require_parameters': True, 'max_price': {
                'prompt': PRICE_CEILINGS[selected][0], 'completion': PRICE_CEILINGS[selected][1]}}
            words = (DEBATE_WORDS if NODE_PHASE.get(NODE.get()) in ('debate', 'risk') else REPORT_WORDS)[runtime.depth]
            guidance = (f'Keep this response concise: target at most {words} words of prose. '
                'Retain material figures, source dates, supporting evidence, risks, uncertainty and data gaps. '
                'Avoid repeating evidence already stated. Batch independent data tool calls when possible. '
                'If a structured output schema is required, satisfy that schema completely.')
            payload['messages'] = [*payload.get('messages', []), {'role': 'user', 'content': guidance}]
            # Required calls use the shared stage budget, not a short per-turn
            # estimate. Keep the same request alive rather than replaying paid
            # work when it crosses that estimate. Body reads/recovery/backoff
            # all share this deadline; the supervisor contains stuck cleanup.
            seconds = runtime.work_remaining()
            if selected == 'memory' or NODE.get() not in runtime.node_deadlines:
                seconds = min(runtime.request_seconds(selected), seconds)
            request_deadline = time.monotonic() + seconds
            last_reason = 'Model request failed; research incomplete'
            for attempt in range(2):
                runtime.check()
                seconds = min(request_deadline - time.monotonic(), runtime.work_remaining())
                if seconds <= 0:
                    runtime.stop(f'{NODE.get()} model elapsed deadline reached; research incomplete')
                index = runtime.admit(payload, selected, request_deadline)
                # Publication can briefly wait for storage. Do not reset that
                # time or start a paid call if a parallel write failed.
                runtime.check()
                seconds = min(request_deadline - time.monotonic(), runtime.work_remaining())
                if seconds <= 0:
                    runtime.stop(f'{NODE.get()} model elapsed deadline reached; research incomplete')
                start = time.monotonic()
                headers = dict(request.headers)
                headers.pop('content-length', None)
                bounded = httpx.Request(request.method, request.url, headers=headers,
                    json=payload, extensions={**request.extensions, 'timeout': dict(connect=min(10., seconds),
                        read=seconds, write=seconds, pool=seconds)})
                try:
                    async def send():
                        # asyncio cancels the network operation, including a
                        # trickling response body. Socket inactivity is separate.
                        async with asyncio.timeout(seconds):
                            async def read_response(adapter):
                                runtime.check()
                                response = await adapter.handle_async_request(bounded)
                                try:
                                    content = await response.aread()
                                    headers = {k: v for k, v in response.headers.items()
                                               if k.lower() not in ('content-encoding', 'content-length', 'transfer-encoding')}
                                    return httpx.Response(response.status_code, headers=headers,
                                        content=content, request=bounded)
                                finally:
                                    await response.aclose()
                            if inner is not None:
                                return await read_response(inner)
                            async with httpx.AsyncHTTPTransport(retries=0) as adapter:
                                return await read_response(adapter)
                    response = asyncio.run(send())
                    try:
                        body = response.json()
                    except (ValueError, UnicodeError):
                        body = {}
                    usage = body.get('usage') if isinstance(body, dict) else None
                    choices = body.get('choices', []) if isinstance(body, dict) else []
                    truncated = any(isinstance(c, dict) and c.get('finish_reason') == 'length' for c in choices)
                    status = 'truncated' if truncated else 'done' if response.is_success else f'http_{response.status_code}'
                    runtime.finish(index, status, time.monotonic() - start, usage)
                    if not truncated and response.is_success:
                        return response
                    last_reason = ('Model output truncated; research incomplete' if truncated
                                   else f'Model provider returned HTTP {response.status_code}; research incomplete')
                    response.close()
                    if response.status_code == 404:
                        runtime.stop(route_failure(NODE.get(), body))
                    if not truncated and response.status_code not in (429, 500, 502, 503, 504):
                        runtime.stop(last_reason)
                    if truncated:
                        # Retry from the original evidence, never from a partial
                        # tool call/JSON or a cut-off recommendation.
                        payload['messages'][-1] = {'role': 'user', 'content': guidance +
                            ' The previous attempt exceeded its output limit. Produce a fresh complete response '
                            'in at most 250 words of prose, retaining all required schema fields.'}
                except TimeoutError:
                    runtime.finish(index, 'elapsed_timeout', time.monotonic() - start)
                    if selected == 'memory':
                        raise DeskWorkTimeout('Memory model elapsed deadline reached') from None
                    runtime.stop(f'{NODE.get()} model elapsed deadline reached; research incomplete')
                except httpx.TransportError:
                    runtime.finish(index, 'network_error', time.monotonic() - start)
                    last_reason = 'Model network request failed; research incomplete'
                if selected == 'memory':
                    raise DeskWorkTimeout('Memory model request deferred')
                # Never stack another SDK retry or spend the next stage's time.
                if attempt or request_deadline - time.monotonic() < 10:
                    runtime.stop(last_reason)
                time.sleep(1)
            raise DeskLimitError('Desk retry budget reached')

        def close(self):
            pass  # each production async transport is closed on its own loop

    return BudgetTransport()
