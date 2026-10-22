"""Measured admission/pressure checks for finite EXISTING prepared TRAIN worlds.

Protocol: docs/research/2026-10-16-prepared-collection-resources.md.
No preparation guard changes or process control; exceptions use runner cleanup.
"""
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil
import time

GiB = 2**30
POLICY = dict(kind='existing-prepared-productive-train-v1', startDiskBytes=3*GiB,
              startRamBytes=int(3.5*GiB), runtimeDiskBytes=GiB, runtimeRamBytes=768*2**20)


class ResourcePressure(RuntimeError):
    pass


def system_snapshot(path):
    import psutil  # Existing local QA dependency; no import needed by mocked CI tests.
    return dict(freeDiskBytes=shutil.disk_usage(path).free, availableRamBytes=psutil.virtual_memory().available)


class PreparedCollectionResources:
    def __init__(self, run, prepared, role, profile, behavior, probe=None):
        if (not prepared or prepared.get('kind') != 'independent-generated-world' or
            prepared.get('completed') is not True or role != 'train' or profile != 'varied-terrain' or behavior != 'productive'):
            raise ValueError('Completed independent prepared productive TRAIN collection required')
        self.run = Path(run).resolve(); self.probe = probe or (lambda: system_snapshot(self.run))
        self.path = None; self.samples = []; self.last = None

    def _sample(self, stage):
        values = self.probe()
        if any(type(values.get(k)) is not int or values[k] < 0 for k in ('freeDiskBytes', 'availableRamBytes')):
            raise ValueError('Finite nonnegative resource byte measurements required')
        row = dict(time=datetime.now(timezone.utc).isoformat(), stage=stage, **values)
        self.samples.append(row); self.last = time.monotonic()
        if self.path is not None:
            with self.path.open('a', encoding='utf8') as stream: stream.write(json.dumps(row)+'\n')
        return row

    def admit(self):
        row = self._sample('admission')
        if row['freeDiskBytes'] < POLICY['startDiskBytes'] or row['availableRamBytes'] < POLICY['startRamBytes']:
            raise ResourcePressure('Prepared collection admission needs3GiBfree disk and3.5GiBavailable RAM')
        return row

    def attach(self, file):
        file = Path(file).resolve()
        if not file.is_relative_to(self.run) or file.exists():
            raise ValueError('Fresh resource log inside owned prepared instance required')
        self.path = file
        file.write_text(''.join(json.dumps(row)+'\n' for row in self.samples), encoding='utf8')

    def check(self, stage, force=False):
        if not force and self.last is not None and time.monotonic()-self.last < 1:
            return
        row = self._sample(stage)
        if row['freeDiskBytes'] < POLICY['runtimeDiskBytes'] or row['availableRamBytes'] < POLICY['runtimeRamBytes']:
            raise ResourcePressure('Prepared collection resource pressure; stop owned QA processes and retain capture')

    def policy(self):
        return dict(POLICY)
