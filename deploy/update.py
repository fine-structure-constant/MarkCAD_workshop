"""Pull a GitHub release and activate it from the Rocky user's systemd timer."""

import argparse
from contextlib import contextmanager
import filecmp
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

from release_bundle import (
    ARCHIVE, ARCHIVE_LIMIT, MANIFEST, RELEASE_FILES, REPOSITORY, TAG, unpack, validate_manifest,
)

SERVICE = 'markcad-review.service'
HEALTH = 'http://127.0.0.1:6919/healthz'
JSON_LIMIT = 16 * 1024


def fetch(url, limit, *, proxy='', token='', accept='application/octet-stream', timeout=25):
    request = Request(url, headers={'User-Agent': 'MarkCAD-workshop-update/1', 'Accept': accept})
    if token:
        # Do not copy authorization to the signed download URL on redirect.
        request.add_unredirected_header('Authorization', 'Bearer ' + token)
    proxies = {'http': proxy, 'https': proxy} if proxy else {}
    with build_opener(ProxyHandler(proxies)).open(request, timeout=timeout) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Download exceeds size limit')
    return data


def latest(repository, proxy='', token=''):
    github = f'https://github.com/{repository}/releases'
    if not token:
        manifest = json.loads(fetch(f'{github}/latest/download/{MANIFEST}', JSON_LIMIT, proxy=proxy))
        version = validate_manifest(manifest, repository)
        return manifest, version, f"{github}/download/{version['tag']}/{ARCHIVE}"

    api = f'https://api.github.com/repos/{repository}/releases'
    release = json.loads(fetch(f'{api}/latest', 256 * 1024, proxy=proxy, token=token,
                               accept='application/vnd.github+json'))
    assets = {asset['name']: asset['id'] for asset in release.get('assets', [])
              if type(asset.get('id')) is int and asset.get('id') > 0}
    if MANIFEST not in assets or ARCHIVE not in assets:
        raise ValueError('Latest GitHub Release has no deployment assets')
    manifest = json.loads(fetch(f'{api}/assets/{assets[MANIFEST]}', JSON_LIMIT, proxy=proxy, token=token))
    version = validate_manifest(manifest, repository)
    if version['tag'] != release.get('tag_name'):
        raise ValueError('GitHub Release tag differs from deployment manifest')
    return manifest, version, f'{api}/assets/{assets[ARCHIVE]}'


def read_version(release):
    version = json.loads((release / 'version.json').read_text(encoding='utf-8'))
    if version.get('tag') != release.name:
        raise ValueError('Version metadata differs from the release directory')
    return version


def selected(root, name):
    link = root / name
    if link.is_symlink():
        target = link.resolve(strict=True)
        if target.parent != root / 'releases' or not target.is_dir() or not TAG.fullmatch(target.name):
            raise ValueError(f'{name} points outside a valid release')
        return target
    if link.exists():
        raise ValueError(f'{name} must be a symlink')
    return None


def switch(root, name, release):
    pending = root / f'.{name}-next'
    pending.unlink(missing_ok=True)
    pending.symlink_to(Path('releases') / release.name, target_is_directory=True)
    pending.replace(root / name)


def systemctl(action):
    subprocess.run(['/usr/bin/systemctl', '--user', action, SERVICE], check=True, timeout=30)


def check_health(release):
    expected = read_version(release)
    for _ in range(12):
        try:
            result = json.loads(fetch(HEALTH, JSON_LIMIT, timeout=2))
            if result == {'status': 'ok', **expected}:
                return
        except (URLError, TimeoutError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError(f'Port 6919 did not serve release {release.name}')


def restore(root, good):
    if good:
        switch(root, 'current', good)
        systemctl('restart')
        check_health(good)
    else:
        (root / 'current').unlink(missing_ok=True)
        systemctl('stop')


def activate(root, release, good):
    switch(root, 'current', release)
    try:
        systemctl('restart')
        check_health(release)
        switch(root, 'last-good', release)
    except Exception:
        print(f'Activation failed for {release.name}; restoring previous release', flush=True)
        restore(root, good)
        if good:
            (root / '.rejected-release').write_text(release.name + '\n', encoding='utf-8')
        raise
    print(f'Activated {release.name}', flush=True)


def prepare(root, manifest, version, data):
    releases = root / 'releases'
    candidate = releases / version['tag']
    if candidate.is_symlink() or (candidate.exists() and not candidate.is_dir()):
        raise ValueError('Unexpected release path')
    with tempfile.TemporaryDirectory(prefix='.staging-', dir=releases) as temp:
        stage = Path(temp)
        unpack(data, manifest, version, stage)
        if not candidate.exists():
            stage.rename(candidate)
        elif any(not (candidate / file).is_file() or
                 not filecmp.cmp(candidate / file, stage / file, shallow=False) for file in RELEASE_FILES):
            raise ValueError('Existing release files differ from verified bundle')
    return candidate


@contextmanager
def update_lock(root):
    import fcntl

    with (root / '.update.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another update is running') from None
        yield


def run(root, retry=False, rollback=None):
    with update_lock(root):
        releases = root / 'releases'
        releases.mkdir(exist_ok=True)
        if releases.is_symlink():
            raise ValueError('The releases directory must not be a symlink')
        good = selected(root, 'last-good')
        if selected(root, 'current') != good:
            print('Recovering from interrupted activation', flush=True)
            restore(root, good)
        if rollback:
            target = releases / rollback
            if not TAG.fullmatch(rollback) or target.is_symlink() or not target.is_dir():
                raise ValueError('Rollback release is not available locally')
            activate(root, target, good)
            return
        config = json.loads((root / 'update.json').read_text(encoding='utf-8'))
        repository = config['repository']
        if not REPOSITORY.fullmatch(repository):
            raise ValueError('Invalid repository in update.json')
        proxy = config.get('proxy_url') or ''
        token_file = config.get('github_token_file')
        token = (root / token_file).read_text(encoding='utf-8').strip() if token_file else ''
        try:
            manifest, version, url = latest(repository, proxy, token)
        except HTTPError as error:
            if error.code != 404:
                raise
            print('No deployment manifest available; check Latest Release or token access.', flush=True)
            return
        tag = version['tag']
        if good and good.name == tag:
            print(f'Already up to date: {tag}', flush=True)
            return
        rejected = root / '.rejected-release'
        if not retry and rejected.exists() and rejected.read_text(encoding='utf-8').strip() == tag:
            print(f'Skipping previously failed {tag}; use --retry after fixing the issue.', flush=True)
            return
        data = fetch(url, ARCHIVE_LIMIT, proxy=proxy, token=token)
        release = prepare(root, manifest, version, data)
        activate(root, release, good)
        rejected.unlink(missing_ok=True)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    action = cli.add_mutually_exclusive_group()
    action.add_argument('--retry', action='store_true')
    action.add_argument('--rollback')
    args = cli.parse_args()
    run(args.root.resolve(strict=True), args.retry, args.rollback)
