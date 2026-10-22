import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from crowd_turnover_v1 import MODE,validate_cohort,operator_names,plan_policy
from audit_productive_gameplay import audit
import run_gameplay


class CrowdTurnoverTests(unittest.TestCase):
    def settings(self):
        return dict(players=24,seconds=1800,layout='dense',profile='varied-terrain',behavior='productive',
            role='train',status_cap=4,ambient=True,save_images=True,hidden_players=True)

    def plan(self):
        return dict(cohortMode=MODE,players=24,seconds=1800,layout='dense',behavior='productive',
            role='train',statusCap=4,ambient=True,saveImages=True,hiddenPlayers=True)

    def test_only_predeclared_large_train_dimensions_enable_six_rejoins(self):
        self.assertEqual(validate_cohort(MODE,**self.settings())['plannedReconnects'],6)
        self.assertEqual(plan_policy(self.plan())['plannedReconnects'],6)
        for key,value in (('players',16),('seconds',900),('layout','fixed'),('profile','varied'),
            ('behavior','legacy'),('role','test'),('role','stress'),('status_cap',8),('ambient',False),
            ('save_images',False),('hidden_players',False)):
            with self.subTest(key=key,value=value),self.assertRaises(ValueError):
                validate_cohort(MODE,**{**self.settings(),key:value})
        with self.assertRaises(ValueError):validate_cohort('unknown',**self.settings())

    def test_legacy_dimensions_and_operator_names_remain_separate_from_opt_in(self):
        settings={**self.settings(),'players':16,'seconds':600}
        self.assertEqual(validate_cohort('legacy',**settings)['plannedReconnects'],1)
        for count in (17,24,5.0,True):
            with self.subTest(count=count),self.assertRaises(ValueError):
                validate_cohort('legacy',**{**settings,'players':count})
        expected=['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf','Hotel']+[f'QAPlayer{i:02}' for i in range(9,17)]
        self.assertEqual(operator_names(5),expected)
        self.assertEqual(operator_names(24)[:16],expected)
        self.assertEqual(len(set(operator_names(24))),24)

    def test_runner_rejects_undeclared_or_reserved_large_capture_before_process_or_world_io(self):
        base=['run_gameplay.py','--name','not-created','--players','24']
        cases=[base,base+['--cohort-mode',MODE,'--split-role','test'],
            base+['--cohort-mode',MODE,'--profile','varied-terrain','--behavior','productive','--seconds','900']]
        with tempfile.TemporaryDirectory() as tmp:
            here=Path(tmp)/'not-created'
            for args in cases:
                with (patch.object(run_gameplay,'HERE',here),patch('sys.argv',args),patch('sys.stderr',io.StringIO()),
                      patch.object(run_gameplay.subprocess,'Popen',side_effect=AssertionError('started invalid collection'))):
                    with self.assertRaises(SystemExit) as caught:run_gameplay.main()
                    self.assertEqual(caught.exception.code,2)
                    self.assertFalse(here.exists())

    def test_auditor_rejects_wrong_cohort_before_private_gameplay_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            run=Path(tmp);(run/'manifest.json').write_text(json.dumps(dict(splitRole='train',cohortMode='legacy')))
            with patch('audit_productive_gameplay.rows',side_effect=AssertionError('private rows before declaration')):
                with self.assertRaisesRegex(ValueError,'cohort mode'):audit(run,self.plan())
            self.assertFalse((run/'harness').exists())


if __name__=='__main__':unittest.main()
