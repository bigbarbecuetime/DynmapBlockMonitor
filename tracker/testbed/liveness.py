"""External watchdog: a blocked JS event loop cannot run its own watchdog."""
import time


class HeartbeatWatchdog:
    def __init__(self,file,timeout=60,clock=time.monotonic):
        self.file,self.timeout,self.clock=file,timeout,clock
        self.last_change=clock();self.last_value=None

    def check(self):
        value=self.file.read_text() if self.file.exists() else None
        now=self.clock()
        if value is not None and value!=self.last_value:
            self.last_value=value;self.last_change=now
        if now-self.last_change>self.timeout:
            raise RuntimeError('gameplay client heartbeat stalled; event loop may be blocked')
