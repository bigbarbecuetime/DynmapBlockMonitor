import unittest
from identity_state import IdentityState

def obs(x,radius=8):return dict(x=x,z=0,radius=radius,score=.9)
def frame(state,t,xs,names,**extra):
    return state.update(t,[obs(x) for x in xs],names=names,online_count=len(names),complete=True,**extra)
def session(result,name):return next(s for s in result['sessions'] if s['name']==name and s['left'] is None)

class IdentityTests(unittest.TestCase):
    def test_departure_uncertainty_does_not_turn_old_mixed_geometry_into_a_new_name(self):
        state=IdentityState(preserve_departure_ambiguity=True)
        first=frame(state,0,[0],['Alpha'])
        frame(state,10,[0],['Alpha','Bravo'])
        after=frame(state,20,[0],['Bravo'])
        point=after['tracks'][0]['points'][-1]
        self.assertIsNone(point['identity'])
        self.assertEqual(point['identityWithheldReason'],'prior-mixed-identity')
        self.assertIsNone(session(after,'Bravo')['assignedTrackId'])
        self.assertIsNone(session(after,'Bravo')['lastEstimate'])
        self.assertEqual(after['tracks'][0]['points'][0]['identity'],'Alpha@1')
        self.assertEqual(first['tracks'][0]['points'][0]['identity'],'Alpha@1')
        resumed=frame(state,30,[0],['Bravo'])
        self.assertIsNone(resumed['tracks'][0]['points'][-1]['identity'])
        frame(state,40,[],[])
        rejoin=frame(state,50,[0],['Bravo'])
        self.assertEqual(rejoin['tracks'][0]['points'][-1]['identity'],'Bravo@2')

    def test_optional_departure_guard_preserves_fresh_separated_newcomer_assignments(self):
        state=IdentityState(preserve_departure_ambiguity=True)
        frame(state,0,[0],['Alpha'])
        result=frame(state,10,[0,500],['Alpha','Bravo'])
        self.assertIsNotNone(session(result,'Alpha')['assignedTrackId'])
        self.assertIsNotNone(session(result,'Bravo')['assignedTrackId'])
        self.assertTrue(all(not t['identityAmbiguousHistory'] for t in result['tracks']))

    def test_separated_newcomer_gets_a_distinct_stable_account_assignment(self):
        state=IdentityState()
        a=frame(state,0,[0],['Alpha'])
        b=frame(state,10,[500,1],['Alpha','Bravo'])
        self.assertEqual(session(a,'Alpha')['assignedTrackId'],session(b,'Alpha')['assignedTrackId'])
        self.assertNotEqual(session(b,'Alpha')['assignedTrackId'],session(b,'Bravo')['assignedTrackId'])
        self.assertEqual(len(b['tracks']),2)

    def test_close_encounter_preserves_both_sessions_without_claiming_a_swap(self):
        state=IdentityState();frame(state,0,[0],['Alpha']);frame(state,10,[0,100],['Alpha','Bravo'])
        close=frame(state,20,[50,51],['Alpha','Bravo'])
        for name in ['Alpha','Bravo']:
            actor=session(close,name)
            self.assertIsNone(actor['assignedTrackId'])
            self.assertEqual(len(actor['possibleTrackIds']),2)
            self.assertEqual(actor['lastEstimate']['time'],10)
        after=frame(state,30,[0,100],['Alpha','Bravo'])
        self.assertTrue(all(point['points'][-1]['identity'] is None for point in after['tracks']))

    def test_a_to_shared_to_b_does_not_rewrite_historical_identities(self):
        state=IdentityState();first=frame(state,0,[0],['Alpha'])
        shared=frame(state,10,[0],['Alpha','Bravo'])
        final=frame(state,20,[0],['Bravo'])
        history=final['tracks'][0]['points']
        self.assertEqual(history[0]['identity'],'Alpha@1')
        self.assertIsNone(history[1]['identity'])
        self.assertEqual(history[2]['identity'],'Bravo@1')
        self.assertEqual(first['tracks'][0]['points'][0]['candidates'],('Alpha@1',))

    def test_quit_and_rejoin_at_same_position_starts_a_new_session(self):
        state=IdentityState();old=frame(state,0,[0],['Alpha'])
        frame(state,10,[],[])
        new=frame(state,20,[0],['Alpha'])
        self.assertNotEqual(old['tracks'][0]['id'],new['tracks'][0]['id'])
        self.assertEqual(session(new,'Alpha')['id'],'Alpha@2')

    def test_public_quit_cannot_invent_an_immediate_rejoin_from_cached_status(self):
        state=IdentityState();frame(state,0,[0],['Alpha'])
        left=frame(state,10,[],['Alpha'],departed=['Alpha'],roster_time=0)
        self.assertFalse(any(s['left'] is None for s in left['sessions']))
        cached=frame(state,11,[],['Alpha'],roster_time=0)
        self.assertFalse(any(s['left'] is None for s in cached['sessions']))
        new=frame(state,12,[0],['Alpha'],joined=['Alpha'],roster_time=0)
        self.assertEqual(session(new,'Alpha')['id'],'Alpha@2')

    def test_cached_complete_sample_cannot_remove_a_newer_public_join(self):
        state=IdentityState();frame(state,0,[0],['Alpha'])
        state.update(10,[obs(0),obs(500)],names=['Alpha'],joined=['Bravo'],online_count=None,roster_time=0)
        result=state.update(11,[],names=['Alpha'],online_count=1,complete=True,roster_time=0)
        self.assertEqual(session(result,'Bravo')['id'],'Bravo@1')

    def test_observation_and_roster_input_order_do_not_change_state(self):
        a=IdentityState();b=IdentityState()
        frame(a,0,[0],['Alpha']);frame(b,0,[0],['Alpha'])
        ra=frame(a,10,[1,500],['Alpha','Bravo'])
        rb=frame(b,10,[500,1],['Bravo','Alpha'])
        self.assertEqual(ra,rb)

    def test_capped_sample_does_not_remove_an_existing_account(self):
        state=IdentityState();frame(state,0,[0],['Alpha']);frame(state,10,[0,500],['Alpha','Bravo'])
        result=state.update(20,[obs(0),obs(500)],names=['Alpha'],online_count=2,complete=False)
        self.assertEqual(session(result,'Bravo')['id'],'Bravo@1')
        self.assertIsNotNone(session(result,'Bravo')['assignedTrackId'])

    def test_missing_observations_do_not_invent_points_or_move_last_estimate(self):
        state=IdentityState();first=frame(state,0,[0],['Alpha'])
        missing=frame(state,10,[],['Alpha'])
        self.assertFalse(missing['tracks'][0]['observed'])
        self.assertEqual(len(missing['tracks'][0]['points']),1)
        self.assertEqual(session(missing,'Alpha')['lastEstimate']['time'],0)
        resumed=frame(state,20,[10],['Alpha'])
        self.assertEqual(resumed['tracks'][0]['id'],first['tracks'][0]['id'])
        self.assertEqual([p['time'] for p in resumed['tracks'][0]['points']],[0,20])

    def test_coverage_gap_breaks_geometry_without_deleting_the_account_session(self):
        state=IdentityState();old=frame(state,0,[0],['Alpha'])
        new=state.update(10,[obs(0)],coverage=False)
        self.assertNotEqual(old['tracks'][0]['id'],new['tracks'][0]['id'])
        self.assertEqual(session(new,'Alpha')['id'],'Alpha@1')
        self.assertTrue(new['tracks'][0]['unknown'])

if __name__=='__main__':unittest.main()
