"""Pure review rules. A matching declaration is not proof of who issued it.

No authority store, live grants, execution backend or CLI. A future trusted
service would have to authenticate the independent issuers outside the repo.
"""
from common import require
from history_scope import PACKS, digest

DECISIONS = {
    'business': 'accepted-and-released',
    'engineering': 'cold-rebuild-verified',
    'reviewer': 'independent-review-passed',
    'user': 'only-listed-files-authorized',
}


def check_decisions(plan, statements, requested, now):
    scope = plan['scope']
    targets = [r['path'] for r in scope['files']]
    require(targets == [scope['cache']+'/'+name for name in PACKS]
            and requested == targets, 'scope-mismatch')
    require(set(statements) == set(DECISIONS), 'missing-decision')
    require(plan['issued'] <= now < plan['issued'] + plan['lifetimeSeconds'], 'expired')
    issuers = set()
    for role, decision in DECISIONS.items():
        s = statements[role]
        require(s['decision'] == decision and s['role'] == role and s['issuer']
                and s['planId'] == plan['planId'] and s['paths'] == targets
                and s['scopeDigest'] == digest(scope)
                and plan['issued'] <= s['issued'] <= now < s['until']
                <= plan['issued'] + plan['lifetimeSeconds'], 'decision-mismatch')
        issuers.add(s['issuer'])
    require(len(issuers) == len(DECISIONS), 'independent-review-required')
    return digest(statements)
