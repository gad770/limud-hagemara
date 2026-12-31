#!/usr/bin/env python3
"""Mark sugyot as reviewed by a rabbi: python3 tools/mark-rabbi-approved.py sugya1 hz_sugya13 ...
Use --undo to remove the mark. Bump sw.js (cacheName + previousCurriculumCache) afterwards."""
import json, sys, glob, os
undo = '--undo' in sys.argv
ids = {a for a in sys.argv[1:] if not a.startswith('--')}
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'content')
found = set()
for path in glob.glob(os.path.join(root, '*.json')):
    data = json.load(open(path, encoding='utf8'))
    changed = False
    for sid, s in data.get('sugyas', {}).items():
        if sid in ids:
            found.add(sid)
            if undo:
                changed |= s.pop('rabbiApproved', None) is not None
            elif s.get('rabbiApproved') is not True:
                s['rabbiApproved'] = True; changed = True
    if changed:
        open(path, 'w', encoding='utf8').write(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
missing = ids - found
print('updated', len(found), 'sugyot' + (('; not found: ' + ', '.join(sorted(missing))) if missing else ''))
