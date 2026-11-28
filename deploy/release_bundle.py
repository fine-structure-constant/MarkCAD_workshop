"""Publish and validate the MarkCAD application bundle (Python 3.9+)."""

import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile

ARCHIVE = 'markcad-review.tar.gz'
MANIFEST = 'deployment.json'
ARCHIVE_LIMIT = 2 * 1024 * 1024
FILES_LIMIT = 4 * 1024 * 1024
APP_FILES = (
    'server.mjs', 'cases.mjs', 'import.mjs', 'package.json',
    'public/index.html', 'public/style.css', 'public/app.js', 'public/viewer.js',
)
RELEASE_FILES = set(APP_FILES) | {'version.json'}
TAG = re.compile(r'deploy-[0-9]+-[0-9]+-[a-f0-9]{12}')
REPOSITORY = re.compile(r'[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*')


def validate_manifest(manifest, repository):
    if (not isinstance(manifest, dict) or manifest.get('schema') != 1
            or manifest.get('repository') != repository or manifest.get('branch') != 'main'
            or manifest.get('asset') != ARCHIVE):
        raise ValueError('Manifest is not a main deployment for this repository')
    commit = manifest.get('commit', '')
    tag = manifest.get('tag', '')
    digest = manifest.get('sha256', '')
    size = manifest.get('size')
    if (not re.fullmatch(r'[a-f0-9]{40}', str(commit)) or not TAG.fullmatch(str(tag))
            or not tag.endswith('-' + commit[:12])):
        raise ValueError('Invalid release tag or commit')
    if (not re.fullmatch(r'[a-f0-9]{64}', str(digest))
            or type(size) is not int or not 0 < size <= ARCHIVE_LIMIT):
        raise ValueError('Invalid release size or checksum')
    return {'tag': tag, 'commit': commit}


def package(source, output, repository, commit, tag):
    if not REPOSITORY.fullmatch(repository):
        raise ValueError('Invalid repository')
    manifest = dict(schema=1, repository=repository, branch='main', tag=tag, commit=commit,
                    asset=ARCHIVE, size=1, sha256='0' * 64)
    version = validate_manifest(manifest, repository)
    output.mkdir(parents=True, exist_ok=True)
    archive = output / ARCHIVE
    with tarfile.open(archive, 'w:gz') as bundle:
        total = 0
        for name in (*APP_FILES, 'version.json'):
            path = source / name
            if name == 'version.json':
                contents = (json.dumps(version) + '\n').encode()
            else:
                if not path.is_file() or path.resolve() != source.resolve() / name:
                    raise ValueError(f'Missing file or unexpected link: {name}')
                contents = path.read_bytes()
            total += len(contents)
            if total > FILES_LIMIT:
                raise ValueError('Application files exceed bundle size limit')
            member = tarfile.TarInfo(name)
            member.size = len(contents)
            member.mode = 0o644
            bundle.addfile(member, io.BytesIO(contents))
    data = archive.read_bytes()
    manifest.update(size=len(data), sha256=hashlib.sha256(data).hexdigest())
    validate_manifest(manifest, repository)
    (output / MANIFEST).write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    return manifest


def unpack(data, manifest, version, destination):
    if len(data) != manifest['size'] or hashlib.sha256(data).hexdigest() != manifest['sha256']:
        raise ValueError('Release archive size or SHA-256 mismatch')
    total = 0
    seen = set()
    with tarfile.open(fileobj=io.BytesIO(data), mode='r|gz') as bundle:
        for member in bundle:
            name = member.name
            if name not in RELEASE_FILES or name in seen or not member.isfile():
                raise ValueError(f'Unexpected or repeated bundle entry: {name}')
            total += member.size
            if member.size < 0 or total > FILES_LIMIT:
                raise ValueError('Unpacked files exceed bundle size limit')
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as source, target.open('xb') as out:
                out.write(source.read())
            seen.add(name)
    if seen != RELEASE_FILES:
        raise ValueError('Release bundle is incomplete')
    if json.loads((destination / 'version.json').read_text(encoding='utf-8')) != version:
        raise ValueError('Bundled version does not match deployment manifest')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--repository', required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--tag', required=True)
    args = parser.parse_args()
    package(args.source, args.output, args.repository, args.commit, args.tag)
