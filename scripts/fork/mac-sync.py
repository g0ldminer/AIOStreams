"""Hourly macOS fallback for the g0ldminer fork. Use a dedicated checkout."""
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess as sp
import tempfile

ROOT = Path.home() / 'Library/Application Support/AIOStreams Fork'
REPO = 'g0ldminer/AIOStreams'
PUSH_URL = 'git@github.com:' + REPO + '.git'
CHANNEL = 'osx-arm64'
NAME = 'aiostreams-desktop-' + CHANNEL
HERE = Path(__file__).resolve().parent


def cmd(*args):
    return sp.check_output(args, text=True, timeout=600).strip()


def api(endpoint):
    return json.loads(cmd('gh', 'api', 'repos/' + endpoint))


def stable():
    found = {}
    for page in range(1, 11):
        entries = api(f'Viren070/AIOStreams/releases?per_page=100&page={page}')
        for item in entries:
            tag = item['tag_name']
            match = re.fullmatch(r'(desktop-v|v)(\d+)\.(\d+)\.(\d+)', tag)
            if match and not item['draft'] and not item['prerelease']:
                key = match[1]
                found[key] = max(found.get(key, ()), (tuple(map(int, match.groups()[1:])), tag))
        if len(found) == 2 or len(entries) < 100:
            break
    if len(found) != 2:
        raise RuntimeError('Missing upstream stable release')
    return [found[key][1] for key in ('v', 'desktop-v')]


def covers(ref, tags):
    return all(sp.run(['git', 'merge-base', '--is-ancestor', 'refs/stable/' + t, ref],
                      check=False).returncode == 0 for t in tags)


def verify_commit(sha, tags):
    for tag in tags:
        target = cmd('git', '-C', ROOT / 'source', 'rev-parse', 'refs/stable/' + tag + '^{commit}')
        cmd('git', 'merge-base', '--is-ancestor', target, sha)


def active():
    for workflow in ('fork-sync', 'fork-release'):
        runs = api(f'{REPO}/actions/workflows/{workflow}.yml/runs?branch=main&per_page=1')['workflow_runs']
        if runs and runs[0]['status'] != 'completed':
            return True
    return False


def assets(tag):
    return {x['name']: x['digest'] for x in api(f'{REPO}/releases/tags/{tag}')['assets']
            if x['state'] == 'uploaded'}


def digest(path):
    return 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest()


def publish(out, tag, sha, tags, existing):
    version = tag.removeprefix('desktop-v')
    manifest = json.loads((out / 'releases.osx-arm64.json').read_text())
    item, = manifest['Assets']
    pkg = out / f'aiostreams-desktop-{version}-osx-arm64-full.nupkg'
    if (item['Version'] != version or item['FileName'] != pkg.name or
            digest(pkg) != 'sha256:' + item['SHA256'].lower() or pkg.stat().st_size != item['Size']):
        raise RuntimeError('Invalid update package')
    installers = [out / (NAME + ext) for ext in ('.pkg', '.zip')]
    if not existing:
        cmd('gh', 'release', 'create', tag, '--target', sha, '--prerelease', '--latest=false',
            '--title', 'Desktop ' + version, '--notes',
            'Apple Silicon macOS build from ' + ', '.join(tags) +
            ' with fork patches. Ad hoc signed, without Apple notarization.', *installers)
    else:
        cmd('gh', 'release', 'upload', tag, '--clobber', *installers)
    published = assets(tag)
    if any(published.get(p.name) != digest(p) for p in installers):
        raise RuntimeError('Installer verification failed')
    cmd('gh', 'release', 'upload', 'desktop', '--clobber', pkg, *installers)
    feed = assets('desktop')
    if any(feed.get(p.name) != digest(p) for p in [pkg, *installers]):
        raise RuntimeError('Feed binary verification failed')
    cmd('gh', 'release', 'upload', 'desktop', '--clobber', out / 'assets.osx-arm64.json',
        out / 'RELEASES-osx-arm64', out / 'releases.osx-arm64.json')
    feed = assets('desktop')
    if any(feed.get(p.name) != digest(p) for p in out.iterdir()):
        raise RuntimeError('Feed verification failed')
    print('Published', tag, sha)


def main():
    os.chdir(ROOT / 'source')
    os.environ.update(GH_REPO=REPO, GIT_TERMINAL_PROMPT='0', GH_PROMPT_DISABLED='1',
                      GIT_SSH_COMMAND='ssh -o BatchMode=yes')
    print(dt.datetime.now().isoformat(), 'checking releases', flush=True)
    tags = stable()
    cmd('git', 'fetch', '--no-tags', 'origin', 'main:refs/remotes/origin/main',
        'refs/tags/desktop-v*:refs/tags/desktop-v*',
        'refs/tags/v*:refs/tags/v*')
    cmd('git', 'fetch', '--no-tags', 'upstream',
        *[f'refs/tags/{t}:refs/stable/{t}' for t in tags])
    base = cmd('git', 'rev-parse', 'origin/main')
    if not (ROOT / 'ssh-verified').exists():
        cmd('git', 'push', '--dry-run', PUSH_URL, 'refs/remotes/origin/main:refs/heads/main')
        (ROOT / 'ssh-verified').touch()
    refs = cmd('git', 'tag', '-l', '*-fork.*').splitlines()
    latest = max((t for t in refs if t.startswith('desktop-v')), key=lambda t: int(t.split('.')[-1]))
    current = covers(base, tags) and covers(latest, tags)
    version = latest.removeprefix('desktop-v')
    print(tags, 'main', base, 'latest', latest, flush=True)
    if current:
        feed = assets('desktop')
        release = assets(latest)
        binary = f'aiostreams-desktop-{version}-osx-arm64-full.nupkg'
        if feed.get(binary) and all(release.get(NAME + ext) and
                release[NAME + ext] == feed.get(NAME + ext) for ext in ('.pkg', '.zip')):
            manifest = json.loads(cmd('gh', 'release', 'download', 'desktop',
                                      '-p', 'releases.osx-arm64.json', '-O', '-'))
            if any(x['FileName'] == binary and 'sha256:' + x['SHA256'].lower() == feed[binary]
                   for x in manifest['Assets']):
                print('Current. Verified Apple Silicon update feed.')
                return
    if active():
        print('GitHub build in progress. Check again next hour.')
        return
    # Prefer GitHub while available. If a dispatched run stalls or fails, take over next hour.
    marker = ROOT / 'dispatched'
    key = ' '.join(tags)
    if not marker.exists() or marker.read_text() != key:
        result = sp.run(['gh', 'workflow', 'run', 'fork-sync.yml', '--ref', 'main'], timeout=60)
        if result.returncode == 0:
            marker.write_text(key)
            return
    with tempfile.TemporaryDirectory() as work:
        source = Path(work) / 'src'
        sp.run(['git', 'clone', '-q', '--shared', '--no-checkout', '.', source], check=True)
        os.chdir(source)
        cmd('git', 'checkout', '-q', '--detach', base)
        if current:
            tag = latest
            cmd('git', 'checkout', '-q', '--detach', tag)
        else:
            for t in tags:
                sha = cmd('git', '-C', ROOT / 'source', 'rev-parse', 'refs/stable/' + t + '^{commit}')
                cmd('git', '-c', 'user.name=AIOStreams Fork Sync', '-c',
                    'user.email=g0ldminer@users.noreply.github.com', 'merge', '--no-ff',
                    '-m', 'chore: sync upstream ' + t, sha)
            revision = max(int(t.split('.')[-1]) for t in refs) + 1
            major, minor, patch = json.loads(Path('.release-please-manifest.json').read_text())['packages/desktop'].split('.')
            version = f'{major}.{minor}.{int(patch)+1}-fork.{revision}'
            tag = 'desktop-v' + version
        sha = cmd('git', 'rev-parse', 'HEAD')
        print('Building', tag, sha, flush=True)
        sp.run(['bash', HERE / 'build-mac.sh', version], check=True, timeout=5400)
        verify_commit(sha, tags)
        if active() or api(REPO + '/branches/main')['commit']['sha'] != base:
            raise RuntimeError('Concurrent release or branch change, retry next hour')
        if not current and sha != base:
            cmd('git', 'push', PUSH_URL, 'HEAD:refs/heads/main')
        publish(source / 'out', tag, sha, tags, current)


if __name__ == '__main__':
    with (ROOT / 'sync.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        failures = ROOT / 'failures'
        try:
            main()
        except Exception:
            count = int(failures.read_text()) + 1 if failures.exists() else 1
            failures.write_text(str(count))
            if count == 3:
                sp.run(['osascript', '-e',
                        'display notification "Three sync attempts failed. Check the AIOStreams sync log." with title "AIOStreams Fork"'])
            raise
        failures.unlink(missing_ok=True)
