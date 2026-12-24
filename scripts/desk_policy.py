"""Versioned, non-secret Desk execution policy (stdlib only)."""
VERSION = 4
# Existing Desk installations can still supply the previous default explicitly.
# Resolve this migration before checkpoint identity and client creation.
LEGACY_DEEP_MODEL = 'anthropic/claude-haiku-5.5'
REALTIME_DEEP_MODEL = 'google/gemini-4-hydrogen'
USAGE_FAILURE_EXIT = 74
USAGE_FAILURE = 'Desk could not save run usage. Check local storage and file access before retrying.'
MODEL_FAILURE = 'Desk requires a real-time model ID. Check the quick and deep model settings.'
BUDGETS = {'fast': 300, 'standard': 600, 'deep': 900}
TOOL_ROUNDS = {'fast': 2, 'standard': 5, 'deep': 8}
SPEND_USD = {'fast': .50, 'standard': 1., 'deep': 2.}
MAX_ATTEMPTS = {'fast': 32, 'standard': 56, 'deep': 80}
OUTPUT_TOKENS = {'quick': 4096, 'deep': 8192, 'memory': 1024}
REQUEST_SECONDS = {'quick': 45, 'deep': 90, 'memory': 20}
# Quick/deep values are planning estimates for reserving a writing turn.
# Required model calls share their stage's elapsed deadline; they are not
# cancelled at these estimates. Optional memory work keeps a request ceiling.
# Ordered phase allocations leave 30 seconds for startup/finalization. Later
# stages reuse earlier savings; the analyst stage retains its own ceiling.
# An early finish immediately starts the next node.
PHASE_SECONDS = {
    'fast': dict(analysts=90, debate=30, research_manager=35, trader=20, risk=60, portfolio_manager=35),
    'standard': dict(analysts=180, debate=90, research_manager=55, trader=30, risk=145, portfolio_manager=70),
    'deep': dict(analysts=240, debate=150, research_manager=80, trader=40, risk=260, portfolio_manager=100),
}
FINALIZE_SECONDS = 10
FAST_REQUEST_SECONDS = {'quick': 25, 'deep': 35, 'memory': 15}
TOOL_SECONDS = {'fast': 12, 'standard': 20, 'deep': 25}
REPORT_WORDS = {'fast': 450, 'standard': 800, 'deep': 1200}
# Repeated debate turns should address the previous argument, not reprint a
# whole analyst report. Keep full evidence in the input at every depth.
DEBATE_WORDS = {'fast': 180, 'standard': 220, 'deep': 260}
NODE_PHASE = {
    **dict.fromkeys(('Market Analyst', 'Sentiment Analyst', 'News Analyst', 'Fundamentals Analyst', 'Memory Log'), 'analysts'),
    **dict.fromkeys(('Bull Researcher', 'Bear Researcher'), 'debate'),
    'Research Manager': 'research_manager', 'Trader': 'trader',
    **dict.fromkeys(('Aggressive Analyst', 'Conservative Analyst', 'Neutral Analyst'), 'risk'),
    'Portfolio Manager': 'portfolio_manager',
}

ROUTE_FAILURES = (
    'no endpoint matched the data policy',
    'no endpoint matched the requested parameters',
    'no endpoint matched the price limits',
    'no matching model endpoint',
    'model route unavailable',
)


def route_failure(node, body):
    """Translate a 404 into a fixed diagnostic without storing provider text."""
    error = body.get('error') if isinstance(body, dict) else None
    message = error.get('message') if isinstance(error, dict) else None
    text = message.lower() if isinstance(message, str) else ''
    reason = 'model route unavailable'
    if 'no endpoint' in text:
        reason = 'no matching model endpoint'
        if 'data policy' in text or 'privacy' in text:
            reason = 'no endpoint matched the data policy'
        elif 'parameter' in text or 'tool use' in text or 'structured output' in text:
            reason = 'no endpoint matched the requested parameters'
        elif 'price' in text or 'pricing' in text:
            reason = 'no endpoint matched the price limits'
    name = node if node in NODE_PHASE else 'graph'
    return f'{name} received HTTP 404 ({reason}). Research incomplete.'


def public_failure(reason):
    """Only application-authored messages may replace the generic failure."""
    if not isinstance(reason, str):
        return None
    known = {
        USAGE_FAILURE,
        MODEL_FAILURE,
        'Report exceeds the display byte limit. Original artifacts are retained; this report is unavailable and has not been truncated.',
        'Desk ticker deadline reached', 'Desk cost or attempt budget reached',
        'Desk cost budget reached', 'Desk tool call budget reached',
        'Desk input budget reached; reduce evidence or analyst depth',
        'Model output truncated; research incomplete',
        'Model network request failed; research incomplete',
    }
    for name in (*NODE_PHASE, 'graph'):
        if 'HTTP 404 (' in reason:
            known.update(f'{name} received HTTP 404 ({detail}). Research incomplete.' for detail in ROUTE_FAILURES)
        known.add(f'{name} stage deadline reached; research incomplete')
        known.add(f'{name} model elapsed deadline reached; research incomplete')
    for status in range(400, 600):
        known.add(f'Model provider returned HTTP {status}; research incomplete')
    return reason if reason in known else None
# Router-enforced ceilings, NOT claimed current model prices ($ / million).
PRICE_CEILINGS = {'quick': (.40, 1.50), 'deep': (1.50, 7.50), 'memory': (.40, 1.50)}
MAX_INPUT_BYTES = 128_000
MAX_EVIDENCE_BYTES = 32_000  # conservative token ceiling; no silent table truncation


def config_policy(depth):
    return {'desk_policy_version': VERSION, 'max_tool_rounds': TOOL_ROUNDS[depth],
            'llm_max_retries': 0, 'max_tokens': OUTPUT_TOKENS['quick']}
