"""Project native Hermes doctor findings without exporting its private output.

The qualified doctor still owns its checks, ordering and exit semantics. This
subprocess only observes Finding counts and warning/failure glyphs; no provider
error, credential, path, or configuration text crosses the presentation boundary.
"""
import contextlib
import json
from types import SimpleNamespace


class _OutputCounts:
    def __init__(self):
        self.warnings = 0
        self.failures = 0

    def write(self, text):
        self.warnings += text.count('⚠')
        self.failures += text.count('✗')
        return len(text)

    def flush(self):
        pass

    def isatty(self):
        return False


def probe():
    # Imports can print provider diagnostics too. Keep those private as well.
    with contextlib.redirect_stdout(_OutputCounts()), contextlib.redirect_stderr(_OutputCounts()):
        from hermes_cli import __version__
        from hermes_cli import doctor
        from hermes_cli.doctor_report import Finding

        checks = doctor.DOCTOR_CHECKS
        rows = []

        def observe(index, title, check):
            def run(should_fix):
                output = _OutputCounts()
                check_id = check.__name__.removeprefix('_check_')
                row = {'index': index, 'checkId': check_id,
                       'label': title or check_id.replace('_', ' ').capitalize(),
                       'issues': 0, 'manualIssues': 0,
                       'warnings': 0, 'failures': 0, 'status': 'error'}
                rows.append(row)
                try:
                    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                        finding = check(should_fix)
                    if not isinstance(finding, Finding):
                        raise TypeError('Unsupported native doctor finding contract')
                    row.update(issues=len(finding.issues), manualIssues=len(finding.manual_issues),
                               status='completed')
                    return finding
                finally:
                    row.update(warnings=output.warnings, failures=output.failures)
            return run

        exit_code = 0
        try:
            # Count Hermes' own checks here. Do not register another doctor check.
            for index, (title, check) in enumerate(checks):
                observe(index, title, check)(False)
        except Exception:
            exit_code = None
        failed = exit_code is None or any(row['status'] == 'error' for row in rows)
        warning = bool(exit_code) or any(row[key] for row in rows for key in ('issues', 'manualIssues', 'warnings', 'failures'))
        return {'version': 1, 'hermesVersion': __version__, 'nativeExitCode': exit_code,
                'status': 'error' if failed else 'advisory' if warning else 'healthy', 'checks': rows}


if __name__ == '__main__':
    try:
        report = probe()
    except Exception:
        report = {'version': 1, 'status': 'unavailable', 'checks': []}
    print('AVATAR_DOCTOR ' + json.dumps(report, separators=(',', ':')))
