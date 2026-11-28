"""Collect consecutive independent protocol-client sessions; stop on failure.

This is a foreground experiment, not a recurring/background scheduler. Every
run starts and stops the actual local server and has a separate manifest/truth.
The settled world is reused; run independence does not mean world independence.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

HERE=Path(__file__).resolve().parent


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--name',default='accuracy')
    mode=ap.add_mutually_exclusive_group(required=True)
    mode.add_argument('--seeds',help='comma-separated gameplay plan seeds')
    mode.add_argument('--plan',type=Path,help='JSON list of run configurations and reserved dataset roles')
    ap.add_argument('--seconds',type=int,default=900)
    ap.add_argument('--profile',choices=['varied','varied-terrain'],default='varied')
    ap.add_argument('--ambient',action='store_true')
    args=ap.parse_args()
    plan=json.loads(args.plan.read_text()) if args.plan else [dict(seed=seed) for seed in map(int,args.seeds.split(','))]
    for item in plan:
        seed=item['seed']
        print('COLLECTING '+json.dumps(item),flush=True)
        command=[sys.executable,str(HERE/'run_gameplay.py'),'--name',item.get('name',args.name),
            '--profile',item.get('profile',args.profile),'--seed',str(seed),'--seconds',str(item.get('seconds',args.seconds)),
            '--split-role',item.get('role','train'),'--save-images']
        if item.get('ambient',args.ambient):
            command.append('--ambient')
        for key,flag in [('players','--players'),('layout','--layout'),('disconnectAt','--disconnect-at'),('statusCap','--status-cap'),
                         ('heap','--heap'),('sceneX','--scene-x'),('sceneZ','--scene-z')]:
            if key in item:command.extend([flag,str(item[key])])
        subprocess.run(command,check=True)
        print(f'FINISHED seed={seed}',flush=True)


if __name__=='__main__':
    main()
