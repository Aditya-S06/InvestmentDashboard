"""Byte budgets for research reports, independent of model token guidance."""
import json

REPORT_BYTES = 4 * 1024 * 1024
RUN_BYTES = 12 * 1024 * 1024
SNAPSHOT_BYTES = 13 * 1024 * 1024
REPORT_LIMIT_MESSAGE = 'Report exceeds the display byte limit. Original artifacts are retained; this report is unavailable and has not been truncated.'


class ReportTooLarge(ValueError):
    pass


def check_json_budget(value, limit=REPORT_BYTES):
    used = 0
    for chunk in json.JSONEncoder(ensure_ascii=False).iterencode(value):
        used += len(chunk.encode('utf-8'))
        if used > limit:
            raise ReportTooLarge(REPORT_LIMIT_MESSAGE)
    return used


def read_bounded_json(path, limit):
    # Caller applies safe_path; cap actual bytes even if the file grows.
    with path.open('rb') as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ReportTooLarge(REPORT_LIMIT_MESSAGE)
    return json.loads(data)


def bound_results(state):
    used = 0
    for row in state['results']:
        try:
            size = check_json_budget(row)
            if used + size > RUN_BYTES:
                raise ReportTooLarge(REPORT_LIMIT_MESSAGE)
            used += size
        except ReportTooLarge:
            row.update(status='unavailable', signal=None, finalState=None, error=REPORT_LIMIT_MESSAGE)
            if state['status'] in ('completed', 'review'):
                state.update(status='review', error=REPORT_LIMIT_MESSAGE)
