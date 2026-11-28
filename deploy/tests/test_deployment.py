import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from urllib.request import HTTPRedirectHandler, Request

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import release_bundle as bundle
import update

REPO = 'fine-structure-constant/MarkCAD_workshop'
COMMIT = '1234567890ab' + 'a' * 28
TAG = 'deploy-12-1-1234567890ab'


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.manifest = bundle.package(DEPLOY.parent, self.root / 'output', REPO, COMMIT, TAG)
        self.archive = (self.root / 'output' / bundle.ARCHIVE).read_bytes()
        self.version = bundle.validate_manifest(self.manifest, REPO)

    def test_bundle_and_staging(self):
        (self.root / 'releases').mkdir()
        candidate = update.prepare(self.root, self.manifest, self.version, self.archive)
        paths = {p.relative_to(candidate).as_posix() for p in candidate.rglob('*') if p.is_file()}
        self.assertEqual(paths, bundle.RELEASE_FILES)
        self.assertEqual(update.read_version(candidate), self.version)
        self.assertEqual(update.prepare(self.root, self.manifest, self.version, self.archive), candidate)
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            update.prepare(self.root, self.manifest, self.version, self.archive + b'!')

    def test_bundle_rejects_unexpected_entries(self):
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w:gz') as output:
            member = tarfile.TarInfo('state/cases.sqlite')
            output.addfile(member)
        data = archive.getvalue()
        manifest = dict(self.manifest, size=len(data), sha256=hashlib.sha256(data).hexdigest())
        with self.assertRaisesRegex(ValueError, 'Unexpected'):
            bundle.unpack(data, manifest, self.version, self.root)
        self.assertFalse((self.root / 'state').exists())

    def test_private_asset_selection_and_redirect(self):
        release = dict(tag_name=TAG, assets=[
            dict(name=bundle.MANIFEST, id=123), dict(name=bundle.ARCHIVE, id=456),
        ])
        with patch.object(update, 'fetch', side_effect=[
            json.dumps(release).encode(), json.dumps(self.manifest).encode(),
        ]) as fetch:
            _, version, asset = update.latest(REPO, token='test-token')
        self.assertEqual(version, self.version)
        api = f'https://api.github.com/repos/{REPO}/releases'
        self.assertEqual(fetch.call_args_list[0].args[0], api + '/latest')
        self.assertEqual(fetch.call_args_list[1].args[0], api + '/assets/123')
        self.assertEqual(asset, api + '/assets/456')
        request = Request(asset)
        request.add_unredirected_header('Authorization', 'Bearer test-token')
        redirected = HTTPRedirectHandler().redirect_request(
            request, None, 302, 'Found', {}, 'https://release-assets.githubusercontent.com/example',
        )
        self.assertIsNone(redirected.get_header('Authorization'))

    def test_activation_rolls_back_and_remembers_failed_release(self):
        old = self.root / 'deploy-11-1-fedcba098765'
        new = self.root / TAG
        with patch.object(update, 'switch') as switch, patch.object(update, 'systemctl') as control:
            with patch.object(update, 'check_health', side_effect=[RuntimeError('bad release'), None]) as health:
                with self.assertRaisesRegex(RuntimeError, 'bad release'):
                    update.activate(self.root, new, old)
        self.assertEqual([call.args for call in switch.call_args_list],
                         [(self.root, 'current', new), (self.root, 'current', old)])
        self.assertEqual([call.args for call in control.call_args_list], [('restart',), ('restart',)])
        self.assertEqual([call.args for call in health.call_args_list], [(new,), (old,)])
        self.assertEqual((self.root / '.rejected-release').read_text().strip(), TAG)

    def test_current_and_last_good_symlinks_on_linux(self):
        if not sys.platform.startswith('linux'):
            self.skipTest('requires Linux deployment symlinks')
        release = self.root / 'releases' / TAG
        release.mkdir(parents=True)
        with patch.object(update, 'systemctl') as control, patch.object(update, 'check_health'):
            update.activate(self.root, release, None)
        control.assert_called_once_with('restart')
        self.assertEqual(update.selected(self.root, 'current'), release)
        self.assertEqual(update.selected(self.root, 'last-good'), release)
        self.assertEqual((self.root / 'current').readlink().as_posix(), 'releases/' + TAG)


if __name__ == '__main__':
    unittest.main()
