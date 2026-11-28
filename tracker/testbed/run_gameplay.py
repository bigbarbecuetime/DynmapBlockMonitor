"""Run real client gameplay and record passive server truth, on localhost only."""
import argparse
import csv
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import signal
import re

from run import dynmap_up, port_in_use, wait_for, drain
from liveness import HeartbeatWatchdog
from quiet_images import capture as capture_quiet_images,compare as compare_quiet_images
from seed_public_baselines import seed as seed_public_baselines
from prepared_collection_resources_v1 import PreparedCollectionResources, ResourcePressure
from crowd_turnover_v1 import validate_cohort, operator_names

HERE = Path(__file__).resolve().parent


def heap_limit(value):
    match=re.fullmatch(r'([1-9]\d*)([MG])',value.upper())
    if not match:raise ValueError('Heap must be a single Java memory size, e.g.2G')
    megabytes=int(match[1])*(1024 if match[2]=='G' else 1)
    if not 1024<=megabytes<=3072:raise ValueError('QA heap must be1–3GiB')
    return value.upper()


def scene_origin(x,z,profile):
    if x is None and z is None:return None
    if profile not in ('varied','varied-terrain') or any(type(v) is not int or abs(v)>8000 for v in (x,z)):
        raise ValueError('Paired integer scene coordinates within8000 require a varied profile')
    return dict(x=x,z=z)


def gameplay_behavior(value,profile):
    if value not in ('legacy','productive') or (value=='productive' and profile!='varied-terrain'):
        raise ValueError('Productive behavior requires varied-terrain; legacy remains the default')
    return value


def set_status_cap(file,cap):
    if not isinstance(cap,int) or not 1<=cap<=30:raise ValueError('status sample cap must be 1..30')
    original=file.read_text(encoding='utf8')
    pattern=r'(?m)^([ \t]*sample-count:)[ \t]*\d+[ \t]*$'
    if len(re.findall(pattern,original))!=1:raise ValueError('expected one existing Spigot sample-count setting')
    changed=re.sub(pattern,lambda match:match[1]+' '+str(cap),original)
    file.write_text(changed,encoding='utf8')


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--name', default='accuracy')
    ap.add_argument('--seconds', type=int, default=480)
    ap.add_argument('--portal-warmup',type=int,choices=(0,90,120),default=0,help='seconds per staggered-join stage before the physical portal scenario; default0')
    ap.add_argument('--profile', choices=['crowd', 'terrain', 'varied', 'varied-terrain','quiet','portals'], default='crowd')
    ap.add_argument('--behavior',choices=['legacy','productive'],default='legacy')
    ap.add_argument('--ambient', action='store_true', help='enable normal random ticking and day/weather cycles for environmental-noise QA')
    ap.add_argument('--split-role',choices=['train','validation','test','stress'],default='train')
    ap.add_argument('--disconnect-at',type=int,default=0,help='seconds after Alpha starts to inject one real transport disconnect for recovery QA')
    ap.add_argument('--players',type=int,default=5,choices=range(3,25))
    ap.add_argument('--cohort-mode',choices=['legacy','crowd-turnover-v1'],default='legacy')
    ap.add_argument('--layout',choices=['fixed','randomized','dense'],default='fixed')
    ap.add_argument('--status-cap',type=int,choices=range(1,31),help='explicitly exercise a capped Minecraft status name sample')
    ap.add_argument('--seed', type=int, default=10215)
    ap.add_argument('--save-images', action='store_true', help='archive raw returned images for offline spatial models')
    ap.add_argument('--visible-players', action='store_true', help='publish account names with redacted positions; default hides them like Elgeis')
    ap.add_argument('--java', help=r'default C:\Program Files\Java\jdk-21\bin\java.exe; a Purpur 26.3 slot needs Java 25+')
    ap.add_argument('--heap',default='3G',help='maximum QA server heap,1–3GiB; legacy default3G')
    ap.add_argument('--plugin-jar',help='QA plugin; default cache/PhantomTestbed.jar, or cache/PhantomTestbed-purpur.jar on a setup.py --server purpur slot')
    ap.add_argument('--scene-x',type=int);ap.add_argument('--scene-z',type=int)
    ap.add_argument('--prepared-resource-guard',action='store_true',help='bounded resource admission/pressure checks for completed productive TRAIN worlds')
    args = ap.parse_args()
    try:
        validate_cohort(args.cohort_mode,players=args.players,seconds=args.seconds,layout=args.layout,
            profile=args.profile,behavior=args.behavior,role=args.split_role,status_cap=args.status_cap,
            ambient=args.ambient,save_images=args.save_images,hidden_players=not args.visible_players)
    except ValueError as error:ap.error(str(error))
    if args.seconds < 360:
        ap.error('--seconds must be at least 360 to exercise all scheduled players')
    if args.disconnect_at and not 0<args.disconnect_at<args.seconds-30:
        ap.error('--disconnect-at must leave at least 30 seconds for recovery')
    if (args.players!=5 or args.layout!='fixed') and args.profile not in ('varied','varied-terrain','quiet','portals'):
        ap.error('variable player counts/layouts require a varied profile')
    if args.players!=5 and args.layout=='fixed' and args.profile not in ('quiet','portals'):
        ap.error('variable player counts require a randomized layout')
    if args.profile=='quiet' and (args.players!=3 or args.layout!='fixed' or args.ambient or args.disconnect_at):
        ap.error('quiet observability diagnostic requires three fixed actors, no ambient ticking or injected disconnect')
    if args.portal_warmup and args.profile!='portals':
        ap.error('--portal-warmup requires the portals profile')
    if args.profile=='portals' and (args.players!=3 or args.layout!='fixed' or args.disconnect_at or args.behavior!='legacy'):
        ap.error('Physical portal pilot requires three fixed actors and legacy behavior without injected disconnects')
    run = HERE / 'run' / args.name
    # Slots from setup.py --server purpur say so; older slots are Paper 1.21.4.
    slot_server=run/'testbed-server.json'
    server=json.loads(slot_server.read_text(encoding='utf8'))['server'] if slot_server.exists() else 'paper'
    purpur=server=='purpur'
    if purpur and not args.java:ap.error('a Purpur 26.3 slot needs Java 25+: pass --java')
    args.java=args.java or r'C:\Program Files\Java\jdk-21\bin\java.exe'
    try:
        args.heap=heap_limit(args.heap);origin=scene_origin(args.scene_x,args.scene_z,args.profile)
        gameplay_behavior(args.behavior,args.profile)
    except ValueError as e:ap.error(str(e))
    preparation=run/'world-preparation.json'
    prepared=json.loads(preparation.read_text(encoding='utf8')) if preparation.exists() else None
    if prepared and prepared.get('kind')=='independent-generated-world':
        if not prepared.get('completed'):ap.error('Independent world preparation is incomplete')
        if origin is None:origin=scene_origin(prepared['sceneX'],prepared['sceneZ'],args.profile)
    resource_guard=None
    if args.prepared_resource_guard:
        try:
            resource_guard=PreparedCollectionResources(run,prepared,args.split_role,args.profile,args.behavior)
            resource_guard.admit()
        except (ValueError,ResourcePressure) as error:ap.error(str(error))
    if any(port_in_use(p) for p in (25566, 8124)):
        raise SystemExit('QA ports already occupied')
    slot = run / 'runs' / ('gameplay-' + time.strftime('%Y%m%d-%H%M%S'))
    truth = slot / 'harness'
    data = slot / 'data'
    truth.mkdir(parents=True)
    data.mkdir()
    if resource_guard:resource_guard.attach(slot/'resource_observations.jsonl')
    if args.status_cap is not None:set_status_cap(run/'spigot.yml',args.status_cap)
    plugin_jar=Path(args.plugin_jar or HERE/'cache'/('PhantomTestbed-purpur.jar' if purpur else 'PhantomTestbed.jar'))
    shutil.copy2(plugin_jar, run / 'plugins' / 'PhantomTestbed.jar')
    props = run / 'server.properties'
    props.write_text(props.read_text() + '\nserver-ip=127.0.0.1\n')
    if args.cohort_mode=='crowd-turnover-v1':
        props.write_text(props.read_text()+'\nmax-players=32\n')
    # Offline QA accounts may issue initial placement/inventory commands.
    import uuid
    import hashlib
    names = operator_names(args.players)
    ops = []
    for name in names:
        digest = bytearray(hashlib.md5(('OfflinePlayer:' + name).encode()).digest())
        digest[6] = (digest[6] & 15) | 48
        digest[8] = (digest[8] & 63) | 128
        ops.append(dict(uuid=str(uuid.UUID(bytes=bytes(digest))), name=name, level=4, bypassesPlayerLimit=False))
    (run / 'ops.json').write_text(json.dumps(ops))
    manifest = dict(server=server,profile=args.profile,portalWarmupSeconds=args.portal_warmup,seconds=args.seconds,seed=args.seed,splitRole=args.split_role,ambient=args.ambient,saveImages=args.save_images,hiddenPlayers=not args.visible_players,
                    disconnectAt=args.disconnect_at,players=args.players,layout=args.layout,statusCap=args.status_cap,
                    sceneOrigin=origin,serverHeap=args.heap,behavior=args.behavior,cohortMode=args.cohort_mode,sources={})
    if resource_guard:manifest['collectionResourcePolicy']=resource_guard.policy()
    if prepared:manifest['worldPreparation']=prepared
    manifest['binaries']={str(p.relative_to(run)):hashlib.sha256(p.read_bytes()).hexdigest()
                          for p in [run/'paper.jar',*sorted((run/'plugins').glob('*.jar'))]}
    snapshot = slot / 'sources'
    snapshot.mkdir()
    if preparation.exists():
        body=preparation.read_bytes();(snapshot/preparation.name).write_bytes(body)
        manifest['sources'][preparation.name]=hashlib.sha256(body).hexdigest()
    for source in [HERE.parent / 'tracker.py', HERE / 'gameplay' / 'play.js', HERE / 'gameplay' / 'portal_play.cjs', HERE/'portal_fixture.py', HERE / 'gameplay' / 'plan.js', HERE / 'gameplay' / 'crowd_plan_v1.js', HERE / 'crowd_turnover_v1.py', HERE / 'gameplay' / 'health.js',HERE/'gameplay'/'productive.js',
                   HERE/'gameplay'/'protocol_compat.js',
                   HERE/'run_gameplay.py',HERE/'liveness.py',
                   HERE/'prepared_collection_resources_v1.py',HERE/'run.py',HERE/'setup.py',
                   HERE/'quiet_images.py',
                   HERE/'seed_public_baselines.py',
                   HERE / 'gameplay' / 'package.json', HERE / 'gameplay' / 'package-lock.json',
                   HERE / 'harness' / 'src' / 'phantom' / 'testbed' / 'TestbedPlugin.java',
                   HERE / 'harness' / 'src' / 'plugin.yml', HERE/'harness/src/phantom/testbed/TransferRecorder.java',
                   HERE / 'scenarios' / 'gameplay.yml', plugin_jar,
                   run / 'server.properties', run / 'plugins' / 'dynmap' / 'worlds.txt',
                   run / 'plugins' / 'dynmap' / 'configuration.txt']:
        body = source.read_bytes()
        (snapshot / source.name).write_bytes(body)
        manifest['sources'][source.name] = hashlib.sha256(body).hexdigest()
    (slot / 'manifest.json').write_text(json.dumps(manifest,indent=2))
    if resource_guard:resource_guard.check('before-server-start',force=True)
    log = (slot / 'server.log').open('w', encoding='utf-8')
    server = subprocess.Popen([args.java, '-Xms1G', '-Xmx'+args.heap,
        '-Dphantom.testbed.scenario=' + str(snapshot / 'gameplay.yml'),
        '-Dphantom.testbed.out=' + str(truth), '-jar', 'paper.jar', '--nogui'],
        cwd=run, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True)
    tracker = clients = None
    logs = []
    collection_completed=False
    try:
        def up():
            if resource_guard:resource_guard.check('server-startup')
            if server.poll() is not None:
                raise RuntimeError('server exited; see ' + str(slot / 'server.log'))
            return dynmap_up(8124)()
        wait_for(up, 300, 'Paper and Dynmap')
        world_metadata=truth/'world_metadata.csv'
        if prepared and prepared.get('kind')=='independent-generated-world':
            wait_for(world_metadata.exists,30,'QA actual world seed metadata')
        if world_metadata.exists():
            with world_metadata.open(encoding='utf8',newline='') as metadata_file:
                seeds={r['world']:int(r['seed']) for r in csv.DictReader(metadata_file)}
            manifest['worldSeeds']=seeds;manifest['worldMetadataHash']=hashlib.sha256(world_metadata.read_bytes()).hexdigest()
            shutil.copy2(world_metadata,snapshot/'world_metadata.csv')
            if prepared:
                expected=prepared.get('declaredSeed',prepared.get('seed'))
                if expected is not None and seeds.get('world')!=int(expected):raise RuntimeError('Prepared world seed changed')
        elif prepared and prepared.get('kind')=='independent-generated-world':
            raise RuntimeError('Actual seed metadata missing; rebuild QA plugin')
        runtime_configs=[('spigot.yml','spigot'),('bukkit.yml','bukkit'),('config/paper-global.yml','global'),
                         ('config/paper-world-defaults.yml','defaults'),('world/paper-world.yml','world')]
        manifest['runtimeConfigurations']={}
        for relative,label in runtime_configs:
            file=run/relative
            if not file.exists():continue
            body=file.read_bytes();saved='runtime-'+label+'.yml';(snapshot/saved).write_bytes(body)
            manifest['runtimeConfigurations'][relative]=dict(sha256=hashlib.sha256(body).hexdigest(),snapshot=saved)
        (slot/'manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf8')
        commands = ['gamerule doDaylightCycle '+str(args.ambient).lower(), 'time set day',
                    'gamerule doWeatherCycle '+str(args.ambient).lower(), 'weather clear',
                    'gamerule randomTickSpeed '+('3' if args.ambient else '0')]
        # 26.x (Purpur slots) renamed these rules; each server rejects the
        # other's names, so both are sent.
        commands += ['gamerule advance_time '+str(args.ambient).lower(),'gamerule advance_weather '+str(args.ambient).lower(),
                     'gamerule random_tick_speed '+('3' if args.ambient else '0')]
        if args.profile=='quiet':
            commands += ['gamerule doMobSpawning false','gamerule mobGriefing false','kill @e[type=!minecraft:player]']
            commands += ['gamerule spawn_mobs false','gamerule mob_griefing false']
        if not args.visible_players:
            commands += ['dynmap hide ' + name for name in names]
        if args.profile=='portals':
            from portal_fixture import commands as fixture_commands
            commands += fixture_commands()
            manifest['portalFixtureCommands']=fixture_commands()
            manifest['portalProtocol']='physical-portals-v1'
            (slot/'manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf8')
        for command in commands:
            server.stdin.write(command + '\n')
        server.stdin.flush()
        if prepared and prepared.get('kind')=='independent-generated-world':
            if resource_guard:resource_guard.check('before-public-baselines',force=True)
            manifest['publicBaselinePrefetch']=seed_public_baselines(run/'image-baselines',slot/'public-baseline-index.json')
            if resource_guard:resource_guard.check('after-public-baselines',force=True)
            (slot/'manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf8')
        # Snapshot only after optional public bootstrap, before collector/clients.
        if args.save_images and (run/'image-baselines').exists():
            if resource_guard:resource_guard.check('before-baseline-snapshot',force=True)
            shutil.copytree(run/'image-baselines',slot/'initial-baselines')
            if resource_guard:resource_guard.check('after-baseline-snapshot',force=True)
        quiet_before=capture_quiet_images(slot/'public-tiles-before') if args.profile=='quiet' else None
        if args.profile=='portals':
            time.sleep(15)
        env = dict(os.environ, DYNMAP_URL='http://127.0.0.1:8124', WORLD_NAME='world',
            MAP_TYPE='flat2', MC_HOST='127.0.0.1', MC_PORT='25566', POLL_INTERVAL='2',
            OUT_DIR=str(data), DIFF_MAP='flat2', CLOCK_SYNC='true', SAVE_IMAGES=str(args.save_images), TILE_CACHE_DIR=str(run / 'image-baselines'))
        logs.append((slot / 'tracker.log').open('w', encoding='utf-8'))
        tracker = subprocess.Popen([sys.executable, '-u', str(snapshot / 'tracker.py')], env=env,
            stdout=logs[-1], stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0)
        env.update(GAMEPLAY_OUT=str(truth), GAMEPLAY_SECONDS=str(args.seconds),GAMEPLAY_PORTAL_WARMUP=str(args.portal_warmup), GAMEPLAY_PROFILE=args.profile,GAMEPLAY_BEHAVIOR=args.behavior,GAMEPLAY_SEED=str(args.seed),GAMEPLAY_DROP_AT=str(args.disconnect_at),GAMEPLAY_PLAYERS=str(args.players),GAMEPLAY_LAYOUT=args.layout,GAMEPLAY_COHORT_MODE=args.cohort_mode)
        if origin:env.update(GAMEPLAY_SCENE_X=str(origin['x']),GAMEPLAY_SCENE_Z=str(origin['z']))
        else:
            env.pop('GAMEPLAY_SCENE_X',None);env.pop('GAMEPLAY_SCENE_Z',None)
        if purpur:env['GAMEPLAY_TICK_END']='1'
        else:env.pop('GAMEPLAY_TICK_END',None)
        env['NODE_PATH'] = str(HERE / 'gameplay' / 'node_modules')
        logs.append((slot / 'clients.log').open('w', encoding='utf-8'))
        clients = subprocess.Popen(['node', str(snapshot / ('portal_play.cjs' if args.profile=='portals' else 'play.js'))], env=env,
            stdout=logs[-1], stderr=subprocess.STDOUT)
        print('GAMEPLAY SLOT: ' + str(slot), flush=True)
        watchdog=HeartbeatWatchdog(truth/'client.heartbeat')
        def clients_done():
            if resource_guard:resource_guard.check('clients-running')
            if (truth/'done.marker').exists() or clients.poll() is not None:return True
            watchdog.check()
            return False
        wait_for(clients_done,
                 args.seconds + 180 + 3*args.portal_warmup, 'real client scenario')
        if not (truth / 'done.marker').exists():
            raise RuntimeError('clients failed; see ' + str(slot / 'clients.log'))
        if args.profile=='quiet':
            quiet_after=capture_quiet_images(slot/'public-tiles-after')
            (slot/'public-tile-comparison.json').write_text(json.dumps(compare_quiet_images(quiet_before,quiet_after),indent=2),encoding='utf8')
        if resource_guard:resource_guard.check('before-drain',force=True)
        drain(data / 'chunks.csv', 2, 120)
        if resource_guard:resource_guard.check('after-drain',force=True)
        collection_completed=True
    finally:
        if clients and clients.poll() is None:
            clients.terminate()
            clients.wait(timeout=15)
        if tracker and tracker.poll() is None:
            try:
                tracker.send_signal(signal.CTRL_BREAK_EVENT if os.name == 'nt' else signal.SIGTERM)
                tracker.wait(timeout=30)
            except (OSError, subprocess.TimeoutExpired):
                tracker.terminate()
                tracker.wait(timeout=15)
        if server.poll() is None:
            server.stdin.write('stop\n')
            server.stdin.flush()
            try:
                server.wait(timeout=90)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=15)
        log.close()
        for f in logs:
            f.close()
        (slot/'collection-outcome.json').write_text(json.dumps(dict(status='complete' if collection_completed else 'failed',
            clientsDone=(truth/'done.marker').exists(),resourceGuardEnabled=resource_guard is not None,
            resourceSamples=len(resource_guard.samples) if resource_guard else 0),indent=2),encoding='utf8')
    print('COMPLETE: ' + str(slot), flush=True)


if __name__ == '__main__':
    main()
