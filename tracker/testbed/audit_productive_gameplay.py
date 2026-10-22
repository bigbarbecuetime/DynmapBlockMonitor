"""Audit a predeclared TRAIN productive pilot against passive server truth.

Protocol: docs/research/2026-10-15-productive-gameplay.md. No tracking accuracy
claim. Existing reports/captures are never overwritten; reserved truth rejected.
"""
import argparse
from collections import Counter,defaultdict
import csv
from datetime import datetime
import hashlib
import json
from pathlib import Path
import zlib
from crowd_turnover_v1 import plan_policy


def sha(file):return hashlib.sha256(file.read_bytes()).hexdigest()
def rows(file):
    if not file.exists():return []
    with file.open(encoding='utf-8-sig',newline='') as stream:return list(csv.DictReader(stream))
def stamp(value):return datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()
def inside(root,relative):
    path=(root/relative).resolve()
    if not path.is_relative_to(root.resolve()):raise ValueError('Capture path escapes root')
    return path


def verify_image_archives(run,images,metadata):
    # Receipt metadata and archive publication are distinct processing stages.
    # See research/2026-10-15-image-stage-provenance.md. Never rewrite their times.
    key=lambda row:(row['tile_ts'],row['tile'],row['sha256'])
    grouped=defaultdict(list)
    for row in metadata:grouped[key(row)].append(row)
    if len(images)!=len(metadata):raise ValueError('Archive/metadata row counts differ')
    seen=set();delays=[]
    for row in images:
        identity=key(row);matches=grouped.get(identity,[])
        if len(matches)!=1 or identity in seen:raise ValueError('Missing or ambiguous image body metadata')
        seen.add(identity);record=matches[0]
        file=inside(run/'data/chunks',row['file']);body=file.read_bytes()
        if hashlib.sha256(body).hexdigest()!=row['sha256'] or len(body)!=int(row['bytes']) or not body.startswith(b'\x89PNG\r\n\x1a\n'):
            raise ValueError('Archive image differs')
        length=record.get('http_content_length')
        if length and int(length)!=len(body):raise ValueError('HTTP/archive body length differs')
        delay=stamp(row['time'])-stamp(record['time'])
        if delay<0:raise ValueError('Archive publication precedes response metadata')
        delays.append(delay)
    return dict(verifiedArchivedPngs=len(images),uniqueBodyMetadataMatches=len(seen),
        timestampMeaning='HTTP metadata receipt precedes archive-index publication; neither is player action time',
        delayedArchiveRows=sum(delay>0 for delay in delays),maximumArchivePublicationDelaySeconds=max(delays,default=0),
        archivePublicationDelayHistogram=dict(Counter(delays)))


def audit(run,plan):
    manifest=json.loads((run/'manifest.json').read_text(encoding='utf8'))
    if manifest.get('splitRole')!='train' or plan.get('role')!='train':raise ValueError('TRAIN only; reserved truth not opened')
    policy=plan_policy(plan)
    if manifest.get('cohortMode','legacy')!=policy['mode']:raise ValueError('Predeclared cohort mode differs')
    for key in ('seed','behavior','seconds','players','layout','statusCap','hiddenPlayers','ambient','saveImages'):
        if manifest.get(key)!=plan.get(key):raise ValueError('Predeclared plan differs: '+key)
    if manifest.get('worldSeeds',{}).get('world')!=plan['worldSeed']:raise ValueError('World seed differs')
    for relative,expected in plan['sources'].items():
        name=Path(relative).name
        if name in manifest['sources']:
            if manifest['sources'][name]!=expected or sha(run/'sources'/name)!=expected:raise ValueError('Captured source differs: '+name)
    clients=[json.loads(line) for line in (run/'harness/client.jsonl').read_text(encoding='utf8').splitlines() if line]
    events=rows(run/'harness/truth_events.csv');edits=[row for row in events if row['event'] in ('mine','build')]
    if not events or stamp(events[0]['time'])<stamp(plan['declaredUtc']):raise ValueError('Plan was not declared before capture')
    actor_edits=Counter(row['player'] for row in edits);event_kinds=Counter(row['event'] for row in events)
    operations=[row for row in clients if row.get('phase')=='productive-operation']
    key=lambda row:(row['player'],row['cycle'],row['kind'],row['index'])
    starts={key(row):row for row in operations if row.get('state')=='start'}
    completed=[row for row in operations if row.get('state')=='client-completed']
    available=defaultdict(list)
    for index,row in enumerate(edits):
        location=tuple(map(int,row['detail'].split()))
        available[(row['player'],row['event'],*location)].append((index,stamp(row['time'])))
    used=set();matched=Counter();unmatched=[]
    for row in completed:
        first=starts.get(key(row));target=row['target'];kind='mine' if row['kind']=='dig' else 'build'
        candidates=available[(row['player'],kind,target['x'],target['y'],target['z'])]
        choices=[(index,t) for index,t in candidates if index not in used and first and stamp(first['time'])-1<=t<=stamp(row['time'])+2.5]
        if choices:
            chosen=min(choices,key=lambda item:abs(item[1]-stamp(row['time'])));used.add(chosen[0]);matched[kind]+=1
        else:unmatched.append({name:row[name] for name in ('time','player','cycle','kind','index','target')})
    failures=dict(invalidPhysics=sum(row.get('phase')=='invalid-physics' for row in clients),
        unexpectedDisconnects=sum(row.get('phase')=='connection-ended' and not row.get('intentional') for row in clients),
        abortedActors=sum(row.get('phase')=='actor-aborted' for row in clients),fatal=sum(bool(row.get('fatal')) for row in clients))
    checks={name:count==plan['acceptance'][name] for name,count in failures.items()}
    checks.update(minimumServerEdits=len(edits)>=plan['acceptance']['minimumServerEdits'],
        minimumEditingActors=len(actor_edits)>=plan['acceptance']['minimumEditingActors'],
        clientsCompleted=(run/'harness/done.marker').exists(),allActorsStarted=sum(row.get('phase')=='start' for row in clients)==plan['players'],
        plannedReconnect=sum(row.get('phase')=='rejoined' for row in clients)==policy['plannedReconnects'],
        anonymousPhase=sum(row.get('phase')=='anonymous-status' for row in clients)==1,
        balancedLifecycles=event_kinds['join']==event_kinds['leave'])
    metadata=rows(run/'data/image_metadata.csv')
    images=rows(run/'data/image_observations.csv')
    stages=verify_image_archives(run,images,metadata)
    initial=json.loads((run/'public-baseline-index.json').read_text(encoding='utf8'));baselines=0
    for row in initial['rows']:
        if 'error' in row:continue
        cache=inside(run/'initial-baselines',row['cache'])
        if sha(cache.with_suffix('.source.png'))!=row['pngSha256']:raise ValueError('Initial PNG differs')
        if hashlib.sha256(zlib.decompress(cache.with_suffix('.rgba.z').read_bytes())).hexdigest()!=row['rgbaSha256']:raise ValueError('Initial RGBA differs')
        if cache.with_suffix('.stamp').read_text(encoding='utf8')!=row['time']:raise ValueError('Initial time differs')
        baselines+=1
    chunks=rows(run/'data/chunks.csv');polls=rows(run/'data/feed_polls.csv');collection=rows(run/'data/collection.csv')
    clean=bool(chunks and chunks[-1].get('event')=='tracker stopped');checks['collectorStopped']=clean
    report=dict(scope='Productive TRAIN pilot collection quality, not tracking accuracy',capture=str(run),seed=plan['seed'],
        acceptancePassed=all(checks.values()),checks=checks,failures=failures,serverActions=dict(event_kinds),serverEditsByActor=dict(actor_edits),
        routes=dict(total=sum(r.get('phase')=='route-end' for r in clients),reached=sum(r.get('phase')=='route-end' and r.get('reached',False) for r in clients),errors=sum(bool(r.get('routeError')) for r in clients)),
        operations=dict(started=len(starts),clientCompleted=len(completed),serverMatched=dict(matched),unmatchedClientCompletions=unmatched,
            errors=dict(Counter(row.get('error') for row in operations if row.get('state')=='failed')),
            skipped=sum(row.get('state')=='skipped' for row in operations)),
        publicProvenance=dict(**stages,verifiedInitialPublicBaselinePngs=baselines,
            allArchiveHashesHaveSameResponseMetadata=True,publicPolls=len(polls),fetchErrors=sum(bool(r.get('error')) for r in polls),
            imageMetadataRows=len(metadata),withETag=sum(bool(r['http_etag']) for r in metadata),withLastModified=sum(bool(r['http_last_modified']) for r in metadata),
            collectionEvents=collection,collectorStopped=clean),
        sourceHashes={str(file.relative_to(run)):sha(file) for file in sorted(run.glob('sources/*')) if file.is_file()},
        inputHashes={name:sha(run/name) for name in ('manifest.json','harness/client.jsonl','harness/truth_events.csv',
            'data/chunks.csv','data/image_observations.csv','data/image_metadata.csv','public-baseline-index.json')},
        limitations=['Server event timestamps are quantized; operation pairing uses one-to-one coordinate/player/type and start-1s through completion+2.5s.',
            'Receipt and archive-publication times are distinct stages. Body/key/source agreement is not exact network packet identity or player action time.',
            'Actual server edits are authoritative; client completion alone is not. Unmatched server edits are retained.',
            'Different seeds, work protocol and duration prevent a causal old/new accuracy claim.'])
    return report


def main():
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('run',type=Path);ap.add_argument('--plan',type=Path,required=True);ap.add_argument('--out',type=Path,required=True)
    args=ap.parse_args()
    if args.out.exists():ap.error('Refusing to overwrite evidence')
    plan=json.loads(args.plan.read_text(encoding='utf8'));report=audit(args.run,plan)
    report['planHash']=sha(args.plan);report['auditSourceHash']=sha(Path(__file__))
    args.out.parent.mkdir(parents=True,exist_ok=True);args.out.write_text(json.dumps(report,indent=2),encoding='utf8')
    print(json.dumps({key:report[key] for key in ('acceptancePassed','checks','serverActions','serverEditsByActor','routes','publicProvenance')},indent=2))


if __name__=='__main__':main()
