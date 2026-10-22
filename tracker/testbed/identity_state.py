"""Experimental ambiguity-preserving identity state, independent of PyTorch.

Research/limitations: docs/research/2026-10-15-identity-state.md.
Track IDs describe geometry; session IDs describe people. Per-point candidate
sets are immutable history, not an assertion that one person owns a whole path.
"""
from collections import deque,Counter
import math


def minimum_assignment(cost):
    n=len(cost)
    if not n:return []
    m=len(cost[0])
    if n>m:raise ValueError('assignment requires rows <= columns')
    u=[0.]*(n+1);v=[0.]*(m+1);p=[0]*(m+1);way=[0]*(m+1)
    for i in range(1,n+1):
        p[0]=i;j0=0;minimum=[float('inf')]*(m+1);used=[False]*(m+1)
        while True:
            used[j0]=True;i0=p[j0];delta=float('inf');j1=0
            for j in range(1,m+1):
                if used[j]:continue
                cur=cost[i0-1][j-1]-u[i0]-v[j]
                if cur<minimum[j]:minimum[j]=cur;way[j]=j0
                if minimum[j]<delta:delta=minimum[j];j1=j
            for j in range(m+1):
                if used[j]:u[p[j]]+=delta;v[j]-=delta
                else:minimum[j]-=delta
            j0=j1
            if not p[j0]:break
        while j0:
            j1=way[j0];p[j0]=p[j1];j0=j1
    result=[-1]*n
    for j in range(1,m+1):
        if p[j]:result[p[j]-1]=j-1
    return result


class IdentityState:
    def __init__(self,max_gap=120,max_bps=9,max_tracks=64,min_hits=2,history=128,preserve_departure_ambiguity=False):
        self.max_gap,self.max_bps,self.max_tracks,self.min_hits=max_gap,max_bps,max_tracks,min_hits
        self.history_limit=history
        # Optional asynchronous-render experiment; see identity-state research
        # note, departure-elimination diagnostic. Legacy comparison stays off.
        self.preserve_departure_ambiguity=preserve_departure_ambiguity
        self.tracks={};self.sessions={};self.active_names={};self.generations={}
        self.archived=deque(maxlen=1024)
        self.next_id=1;self.last_time=None
        self.public_departures={}

    def _retire(self,track,reason):
        track['retired']=reason

    def _roster(self,t,names,count,complete,departed,joined,roster_time):
        for name in departed:self.public_departures[name]=t
        for name in joined:self.public_departures.pop(name,None)
        named=set(names or [])
        blocked={name for name,left in self.public_departures.items() if roster_time<=left}
        named-=blocked
        named|=set(joined)
        reliable=not blocked and ((names is not None and complete and count==len(named)) or (count==0 and not named))
        gone=set(departed)
        if reliable:
            gone |= {name for name,token in self.active_names.items()
                     if name not in named and self.sessions[token]['joined']<=roster_time}
        for name in gone:
            token=self.active_names.pop(name,None)
            if token:self.sessions[token]['left']=t
        new=set()
        for name in sorted(named):
            if name not in self.active_names:
                generation=self.generations.get(name,0)+1;self.generations[name]=generation
                token=f'{name}@{generation}';self.active_names[name]=token
                self.sessions[token]=dict(id=token,name=name,joined=t,left=None,lastEstimate=None)
                new.add(token)
        active=set(self.active_names.values())
        unlisted=count is not None and count>len(active)
        for track in self.tracks.values():
            if track['retired']:continue
            track['candidates'] &= active
            if track['unknown'] and reliable:
                track['candidates'] |= active;track['unknown']=False
            if not track['candidates'] and not track['unknown']:
                self._retire(track,'identity-left')
        return active,new,unlisted,reliable

    def update(self,t,observations,*,names=None,online_count=None,complete=False,departed=(),joined=(),roster_time=None,coverage=True):
        if not math.isfinite(t) or (self.last_time is not None and t<=self.last_time):
            raise ValueError('frame times must be finite and strictly increasing')
        gap=self.last_time is not None and t-self.last_time>self.max_gap
        self.last_time=t
        quality=[]
        if not coverage or gap:
            for track in self.tracks.values():
                if not track['retired']:self._retire(track,'coverage-gap')
        roster_time=t if roster_time is None else roster_time
        if roster_time>t:raise ValueError('roster cannot arrive in the future')
        active,new,unlisted,reliable=self._roster(t,names,online_count,complete,departed,joined,roster_time)
        usable=[]
        for observation in observations:
            row=dict(observation)
            row.setdefault('radius',64.);row.setdefault('score',1.)
            if not all(isinstance(row.get(k),(int,float)) and math.isfinite(row[k]) for k in ('x','z','radius','score')) or row['radius']<=0:
                quality.append('invalid-observation');continue
            usable.append(row)
        usable.sort(key=lambda o:(-o['score'],o['x'],o['z']))
        if online_count is not None and online_count>=0 and (names is None or len(set(names))<=online_count):
            if len(usable)>online_count:quality.append('headcount-suppressed')
            usable=usable[:online_count]
        live=[]
        for track in self.tracks.values():
            if not track['retired'] and t-track['last']>self.max_gap:self._retire(track,'observation-gap')
            if not track['retired']:live.append(track)
        costs=[]
        for track in live:
            dt=t-track['last'];px=track['x']+track['vx']*min(dt,30);pz=track['z']+track['vz']*min(dt,30)
            row=[]
            for observation in usable:
                gate=track['radius']+observation['radius']+self.max_bps*dt
                distance=math.hypot(observation['x']-px,observation['z']-pz)
                row.append(distance/gate if distance<=gate else 1e6)
            costs.append(row+[.8]*len(live))
        matched=minimum_assignment(costs);consumed=set();observed=[]
        for track,column,row in zip(live,matched,costs):
            if column<0 or column>=len(usable) or row[column]>=.8:continue
            observed.append((track,usable[column]));consumed.add(column)
        for i,observation in enumerate(usable):
            if i in consumed:continue
            if sum(not tr['retired'] for tr in self.tracks.values())>=self.max_tracks:
                quality.append('capacity-reached');continue
            track=dict(id=self.next_id,x=observation['x'],z=observation['z'],vx=0.,vz=0.,last=t,
                       radius=observation['radius'],hits=0,candidates=set(active),unknown=unlisted or names is None,
                       retired=None,ambiguous_history=False,points=deque(maxlen=self.history_limit))
            self.next_id+=1;self.tracks[track['id']]=track;observed.append((track,observation))
        # An unlocated newcomer can share a single observed footprint. Do not
        # turn continuity into an exclusive ownership claim in that case.
        if online_count is not None and len(observed)<online_count:
            for track,_ in observed:
                track['candidates'] |= new
                if unlisted:track['unknown']=True
        # Union through overlapping uncertainty regions, transitively, while
        # preserving each track's geometry and each account's session identity.
        changed=True
        while changed:
            changed=False
            for i,(a,oa) in enumerate(observed):
                for b,ob in observed[i+1:]:
                    if math.hypot(oa['x']-ob['x'],oa['z']-ob['z'])>oa['radius']+ob['radius']:continue
                    union=a['candidates']|b['candidates'];unknown=a['unknown'] or b['unknown']
                    if a['candidates']!=union or b['candidates']!=union or a['unknown']!=unknown or b['unknown']!=unknown:
                        a['candidates']=set(union);b['candidates']=set(union);a['unknown']=b['unknown']=unknown;changed=True
        # A unique simultaneous owner cannot also own a separated observation.
        if reliable:
            changed=True
            while changed:
                changed=False
                for a,oa in observed:
                    if a['unknown'] or len(a['candidates'])!=1:continue
                    token=next(iter(a['candidates']))
                    for b,ob in observed:
                        if a is b or len(b['candidates'])<=1:continue
                        if math.hypot(oa['x']-ob['x'],oa['z']-ob['z'])<=oa['radius']+ob['radius']:continue
                        if token in b['candidates']:b['candidates'].remove(token);changed=True
        owners=Counter(token for track,_ in observed for token in track['candidates'])
        for track,observation in observed:
            dt=t-track['last'];distance=math.hypot(observation['x']-track['x'],observation['z']-track['z'])
            if dt>0 and distance>track['radius']+observation['radius'] and distance/dt<=self.max_bps:
                track['vx']=(observation['x']-track['x'])/dt;track['vz']=(observation['z']-track['z'])/dt
            else:track['vx']*=.5;track['vz']*=.5
            track.update(x=observation['x'],z=observation['z'],radius=observation['radius'],last=t,hits=track['hits']+1)
            candidates=tuple(sorted(track['candidates']))
            track['ambiguous_history'] |= len(candidates)>1
            identity=candidates[0] if len(candidates)==1 and not track['unknown'] and owners[candidates[0]]==1 else None
            withheld=self.preserve_departure_ambiguity and track['ambiguous_history'] and identity is not None
            if withheld:identity=None
            point=dict(time=t,x=track['x'],z=track['z'],candidates=candidates,unknown=track['unknown'],score=observation['score'],identity=identity)
            if self.preserve_departure_ambiguity:
                point['identityWithheldReason']='prior-mixed-identity' if withheld else None
            track['points'].append(point)
            if identity:
                self.sessions[identity]['lastEstimate']=dict(time=t,x=track['x'],z=track['z'],trackId=track['id'],inferred=True,radius=track['radius'])
        for tid,track in list(self.tracks.items()):
            if track['retired']:
                self.archived.append(dict(id=tid,lastSeen=track['last'],reason=track['retired']))
                del self.tracks[tid]
        return self.snapshot(t,quality)

    def snapshot(self,t,quality=()):
        tracks=[]
        for track in self.tracks.values():
            if track['retired']:continue
            tokens=sorted(track['candidates'])
            tracks.append(dict(id=track['id'],lastSeen=track['last'],x=track['x'],z=track['z'],
                observed=track['last']==t,confirmed=track['hits']>=self.min_hits,candidates=tokens,unknown=track['unknown'],
                points=[dict(point) for point in track['points']]))
            if self.preserve_departure_ambiguity:
                tracks[-1]['identityAmbiguousHistory']=track['ambiguous_history']
        sessions=[]
        for token,session in self.sessions.items():
            item=dict(session)
            if item['lastEstimate']:item['lastEstimate']=dict(item['lastEstimate'])
            item['possibleTrackIds']=[track['id'] for track in tracks if token in track['candidates']]
            assigned=[track['id'] for track in tracks if track['observed'] and track['points'][-1]['identity']==token]
            item['assignedTrackId']=assigned[0] if len(assigned)==1 else None
            sessions.append(item)
        return dict(time=t,tracks=tracks,sessions=sessions,quality=list(quality),recentRetirements=list(self.archived))
