"""Bounded public PNG stability evidence for the localhost quiet crossing.

No server truth or player coordinates are read. Identical missing/blank-storage
responses are not counted as existing unchanged terrain.
"""
from datetime import datetime,timezone
import hashlib
import json
from pathlib import Path
import urllib.request


def capture(folder):
    folder=Path(folder);folder.mkdir()
    rows=[]
    for tx in range(-4,4):
        for ty in range(-4,4):
            url=f'http://127.0.0.1:8124/tiles/world/flat2/{tx>>5}_{ty>>5}/{tx}_{ty}.png'
            row=dict(tile=[tx,ty],url=url,time=datetime.now(timezone.utc).isoformat())
            try:
                with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'DynmapBlockMonitor-local-QA'}),timeout=2) as response:
                    body=response.read();row.update(sha256=hashlib.sha256(body).hexdigest(),bytes=len(body),
                        etag=response.headers.get('ETag',''),lastModified=response.headers.get('Last-Modified',''))
                if not body.startswith(b'\x89PNG\r\n\x1a\n'):raise ValueError('not a PNG response')
                (folder/f'{tx}_{ty}.png').write_bytes(body)
            except Exception as error:row['error']=type(error).__name__+': '+str(error)
            rows.append(row)
    (folder/'index.json').write_text(json.dumps(rows,indent=2),encoding='utf8')
    return rows


def compare(before,after):
    left={tuple(r['tile']):r for r in before};right={tuple(r['tile']):r for r in after}
    comparable=same=changed=unavailable=0
    for tile in sorted(set(left)|set(right)):
        a,b=left.get(tile,{}),right.get(tile,{})
        if any(r.get('error') or not r.get('sha256') or not r.get('lastModified') for r in [a,b]):
            unavailable+=1;continue
        comparable+=1
        if a['sha256']==b['sha256']:same+=1
        else:changed+=1
    return dict(requested=len(set(left)|set(right)),existingComparable=comparable,
        unchanged=same,changed=changed,missingOrFailed=unavailable,
        scope='Public before/after tile snapshots only; no player/actor attribution and no claim about unobserved intervals.')
