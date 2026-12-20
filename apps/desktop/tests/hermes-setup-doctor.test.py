"""The installed Hermes doctor produces the findings; no live account is used."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(os.environ.get('ASSISTANT_TEST_HERMES_SOURCE'), 'Set ASSISTANT_TEST_HERMES_SOURCE')
class NativeDoctorContract(unittest.TestCase):
    def test_native_warning_rows_are_retained_even_when_doctor_exits_zero(self):
        source = os.environ['ASSISTANT_TEST_HERMES_SOURCE']
        adapter = str(Path(__file__).parents[1] / 'src-tauri/src')
        with tempfile.TemporaryDirectory(prefix='avatar-doctor-contract-') as home:
            root = Path(home) / 'hermes'
            root.mkdir()
            private = 'PRIVATE-SETUP-DIAGNOSTIC-SENTINEL'
            (root / 'config.yaml').write_text('model:\n  default: unused-model\n  provider: ollama\n')
            (root / '.env').write_text('AVATAR_PRIVATE_TEST=' + private + '\n')
            code = """
import json
from hermes_cli import doctor
# Exercise Hermes' real refresh-free authentication check. Full doctor and
# actual inference are separately bounded native setup probes.
doctor.DOCTOR_CHECKS = tuple((title, check) for title, check in doctor.DOCTOR_CHECKS if check.__name__ == '_check_auth_providers')
assert len(doctor.DOCTOR_CHECKS) == 1
from hermes_setup_doctor import probe
print(json.dumps(probe()))
"""
            result = subprocess.run([sys.executable, '-c', code],
                env={**({'SYSTEMROOT': os.environ['SYSTEMROOT']} if 'SYSTEMROOT' in os.environ else {}),
                     'HOME': home, 'USERPROFILE': home, 'HERMES_HOME': str(root), 'PATH': os.defpath,
                     'PYTHONPATH': adapter + os.pathsep + source, 'NO_COLOR': '1'},
                text=True, capture_output=True, timeout=30, cwd=source)
            self.assertEqual(result.returncode, 0, result.stderr)
            # Imports can emit native private logs before the observer is
            # installed; only the structured marker/report is exported.
            report = json.loads(result.stdout.splitlines()[-1])
            self.assertEqual(report['nativeExitCode'], 0)
            self.assertEqual(report['status'], 'advisory')
            self.assertGreaterEqual(report['checks'][0]['warnings'], 3)
            self.assertEqual(report['checks'][0]['checkId'], 'auth_providers')
            self.assertEqual(report['checks'][0]['label'], 'Auth Providers')
            self.assertEqual(report['checks'][0]['issues'], 0)
            self.assertEqual(report['checks'][0]['manualIssues'], 0)
            self.assertNotIn(private, json.dumps(report))
            self.assertNotIn(home, json.dumps(report))


if __name__ == '__main__':
    unittest.main()
