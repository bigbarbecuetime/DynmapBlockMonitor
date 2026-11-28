"""Explicit opt-in collection dimensions; no tracker/model interface.

Protocol: docs/research/2026-10-16-crowd-turnover-data.md.
"""
MODE='crowd-turnover-v1'


def validate_cohort(mode,*,players,seconds,layout,profile,behavior,role,status_cap,
                    ambient,save_images,hidden_players):
    if mode=='legacy':
        if type(players) is not int or not 3<=players<=16:raise ValueError('Legacy cohort size remains 3..16')
        return dict(mode=mode,plannedReconnects=1)
    if (mode!=MODE or players!=24 or seconds!=1800 or layout!='dense'
            or profile!='varied-terrain' or behavior!='productive' or role!='train'
            or status_cap!=4 or ambient is not True or save_images is not True or hidden_players is not True):
        raise ValueError('Exact opt-in 24-client TRAIN crowd-turnover-v1 declaration required')
    return dict(mode=mode,plannedReconnects=6)


def plan_policy(plan):
    return validate_cohort(plan.get('cohortMode','legacy'),players=plan['players'],seconds=plan['seconds'],
        layout=plan['layout'],profile='varied-terrain',behavior=plan['behavior'],role=plan['role'],
        status_cap=plan['statusCap'],ambient=plan['ambient'],save_images=plan['saveImages'],
        hidden_players=plan['hiddenPlayers'])


def operator_names(players):
    if type(players) is not int or not 3<=players<=24:raise ValueError('Declared client count must be 3..24')
    names=['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf','Hotel']
    names += [f'QAPlayer{i:02}' for i in range(9,max(16,players)+1)]
    return names
