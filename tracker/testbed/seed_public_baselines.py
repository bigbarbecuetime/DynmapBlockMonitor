"""Seed QA image cache from bounded PUBLIC localhost HTTP responses only.

No terrain files, player positions or truth are read. The area is centred on
the public map configuration. Research: independent-world-data note.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime,timezone
from email.utils import parsedate_to_datetime
import hashlib
import io
import json
import math
from pathlib import Path
import time
import urllib.error
import urllib.request
import zlib

LOCAL='http://127.0.0.1:8124'


def tile_names(x,z,radius):
    if not all(math.isfinite(v) for v in (x,z,radius)) or not 0<=radius<=256:raise ValueError('Bounded public prefetch radius0..256 required')
    for tx in range(math.floor((x-radius)/8),math.floor((x+radius)/8)+1):
        for ty in range(-math.floor((z+radius)/8)-1,-math.floor((z-radius)/8)):
            yield f'flat2/{tx>>5}_{ty>>5}/{tx}_{ty}.png'


def encoded_pixels(body):
    import numpy as np
    from PIL import Image
    if not body.startswith(b'\x89PNG\r\n\x1a\n'):raise ValueError('Expected PNG')
    with Image.open(io.BytesIO(body)) as image:
        if image.size!=(128,128):raise ValueError('Expected128px flat-map tiles')
        rgba=image.convert('RGBA').tobytes()
    pixels=np.frombuffer(rgba,dtype=np.uint8).reshape(8,16,8,16,4)
    cells=(pixels.sum(axis=(1,3),dtype=np.uint32)//256).astype(np.uint8).tobytes()
    return cells,rgba


def cache_response(name,body,headers,cache_dir,observed):
    headers={key.lower():value for key,value in headers.items()}
    modified=headers.get('last-modified','')
    if not modified or parsedate_to_datetime(modified).timestamp()<=0:raise ValueError('Missing actual stored-tile timestamp')
    cells,rgba=encoded_pixels(body)
    cache=cache_dir/(name.replace('/','_')+'.bin')
    cache.write_bytes(cells);cache.with_suffix('.rgba.z').write_bytes(zlib.compress(rgba,3))
    cache.with_suffix('.stamp').write_text(observed,encoding='utf8')
    cache.with_suffix('.source.png').write_bytes(body)
    return dict(tile=name,time=observed,pngSha256=hashlib.sha256(body).hexdigest(),rgbaSha256=hashlib.sha256(rgba).hexdigest(),
        etag=headers.get('etag',''),lastModified=modified,bytes=len(body),cache=cache.name)


def seed(cache_dir,index_file,radius=192):
    cache_dir=Path(cache_dir);index_file=Path(index_file)
    if index_file.exists():raise ValueError('Refusing to overwrite baseline evidence')
    with urllib.request.urlopen(LOCAL+'/up/configuration',timeout=5) as response:cfg=json.load(response)
    world=next(w for w in cfg['worlds'] if w['name']=='world')
    mp=next(m for m in world['maps'] if m.get('prefix',m.get('name'))=='flat2')
    matrix=mp.get('worldtomap',[])
    if len(matrix)<6 or int(mp.get('tilescale',0))!=0 or any(abs(a-b)>1e-7 for a,b in zip(matrix[:6],[16,0,0,0,0,-16])):
        raise ValueError('Unsupported public flat-map geometry')
    centre=world['center'];names=list(tile_names(float(centre['x']),float(centre['z']),radius));cache_dir.mkdir(parents=True,exist_ok=True)
    started=time.monotonic();rows=[]
    def fetch(name):
        try:
            req=urllib.request.Request(LOCAL+'/tiles/world/'+name,headers={'User-Agent':'DynmapBlockMonitor-local-public-baseline-QA'})
            with urllib.request.urlopen(req,timeout=5) as response:
                body=response.read(2**20+1)
                if len(body)>2**20:raise ValueError('Oversized public PNG')
                headers=dict(response.headers)
            observed=datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z')
            return cache_response(name,body,headers,cache_dir,observed)
        except (OSError,ValueError) as e:return dict(tile=name,error=type(e).__name__+': '+str(e))
    with ThreadPoolExecutor(max_workers=4) as pool:
        for i,row in enumerate(pool.map(fetch,names)):
            rows.append(row)
            if (i+1)%256==0:print(json.dumps(dict(stage='public-baseline',finished=i+1,total=len(names))),flush=True)
    summary=dict(scope='Pre-game PUBLIC HTTP cache bootstrap; no actor/truth/terrain input',publicCentre=centre,radius=radius,
        requested=len(names),stored=sum('error' not in r for r in rows),missingOrFailed=sum('error' in r for r in rows),
        seconds=round(time.monotonic()-started,3),configurationHash=hashlib.sha256(json.dumps(cfg,sort_keys=True).encode()).hexdigest(),
        codeHash=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),rows=rows)
    index_file.parent.mkdir(parents=True,exist_ok=True);index_file.write_text(json.dumps(summary,indent=2),encoding='utf8')
    if summary['stored']<max(1,int(len(names)*.9)):raise RuntimeError('Insufficient existing public baseline coverage; retained index')
    return {k:v for k,v in summary.items() if k!='rows'}
