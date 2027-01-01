"""Reconcile one stable upstream release with the fork's GitHub builds."""
import json
import os
import subprocess as sp
import sys


def gh(*args):
    return sp.check_output(['gh', *args], text=True).strip()


def decide(covered, run):
    if run and run['status'] != 'completed':
        return 'wait'
    if run and run['conclusion'] in ('failure', 'cancelled', 'timed_out'):
        return 'retry' if run['run_attempt'] < 4 else 'alert'
    return 'current' if covered else 'dispatch'


def main(tag):
    repo = os.environ['GITHUB_REPOSITORY']
    latest = gh('api', f'repos/{repo}/actions/workflows/fork-release.yml/runs?branch=main&per_page=1')
    run = json.loads(latest)['workflow_runs']
    run = run[0] if run else None
    # Don't rerun an older release after a newer stable tag has landed.
    def contains(ref):
        return sp.run(['git', 'merge-base', '--is-ancestor', tag, ref]).returncode == 0

    if run and run['status'] == 'completed' and not contains(run['head_sha']):
        run = None
    tags = sp.check_output(['git', 'tag', '-l', 'desktop-v*-fork.*', '--sort=-version:refname'], text=True).splitlines()
    covered = bool(tags and contains(tags[0]))
    action = decide(covered, run)
    print(tag, action)
    if action == 'retry':
        gh('api', '-X', 'POST', f"repos/{repo}/actions/runs/{run['id']}/rerun-failed-jobs")
    elif action == 'alert':
        sys.exit(f"Release failed after four attempts: {run['html_url']}")
    elif action == 'dispatch':
        gh('workflow', 'run', 'fork-release.yml', '--repo', repo, '--ref', 'main', '-f', 'upstream_tag=' + tag)


if __name__ == '__main__':
    main(sys.argv[1])
