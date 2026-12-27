"""No writes, continuation or transcript access. Only an explicitly linked task may warn."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import DIRECTORY, ID, below, context, read_json, session_file


def notice(event):
    if event.get('hook_event_name') != 'Stop' or event.get('stop_hook_active') is not False:
        return None
    key = os.environ.get('PHOENIX_TASK_ID', '')
    main, cwd = context()
    store = below(os.open(main, DIRECTORY), '.phoenix-maintenance')
    if not key:
        name = session_file(event.get('session_id'))
        key = read_json(below(store, 'sessions'), name)['taskId']
    if not ID.fullmatch(key):
        return None
    t = read_json(below(store, 'tasks'), key + '.json')
    if t['worktree'] != str(cwd) or t['taskId'] != key or t['status'] != 'completed':
        return None
    if not (t['report'] and t['verified'] and t['evidence'] and t['acceptance'] == 'accepted') or any(
            not r['released'] and r['kind'] not in ('report', 'evidence') for r in t['resources']):
        return {'systemMessage': f'任务 {key} 有待核对的验证、归档或资源，请运行 pnpm maintenance:task check --task-id {key}。'}


if __name__ == '__main__':
    try:
        print(json.dumps(notice(json.loads(sys.stdin.buffer.read(262145))) or {}))
    except Exception:
        print('{}')
