import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "scripts/deploy/clicksec-preview-secret.sh"


class PreviewSecretTests(unittest.TestCase):
    def test_does_not_require_gnu_realpath_flags(self):
        source = SCRIPT.read_text()
        self.assertNotIn("realpath -e", source)
        self.assertIn("os.path.realpath", source)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.private = self.root / "private"
        self.runtime = self.private / "runtime"
        self.bin = self.root / "bin"
        self.private.mkdir(mode=0o700)
        self.runtime.mkdir(mode=0o700)
        self.bin.mkdir(mode=0o700)
        self.source = self.private / "source"
        self.destination = self.runtime / "preview-auth"
        self.source.write_text("test-preview-secret-value\n")
        self.source.chmod(0o600)
        self.docker_log = self.root / "docker.json"
        docker = self.bin / "docker"
        docker.write_text(
            """#!/usr/bin/env python3
import json, os, pathlib, shutil, sys
args=sys.argv[1:]
if args[:2] == ['image', 'inspect']:
    raise SystemExit(0)
mounts={}
values={}
for index,arg in enumerate(args):
    if arg == '--mount':
        parts=dict(item.split('=',1) for item in args[index+1].split(',') if '=' in item)
        mounts[parts['dst']]=parts['src']
    if arg == '--env':
        key,value=args[index+1].split('=',1); values[key]=value
source=pathlib.Path(mounts['/input'])
destination=pathlib.Path(mounts['/output']) / values['TARGET_NAME']
shutil.copyfile(source,destination)
os.chown(destination,int(values['TARGET_UID']),int(values['TARGET_GID']))
destination.chmod(0o400)
pathlib.Path(os.environ['FAKE_DOCKER_LOG']).write_text(json.dumps(args))
"""
        )
        docker.chmod(0o700)

    def tearDown(self):
        self.temp.cleanup()

    def run_script(self):
        env = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "FAKE_DOCKER_LOG": str(self.docker_log),
            "CLICKSEC_PREVIEW_RUNTIME_UID": str(os.getuid()),
            "CLICKSEC_PREVIEW_RUNTIME_GID": str(os.getgid()),
        }
        return subprocess.run(
            [str(SCRIPT), str(self.source), str(self.destination)],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
        )

    def test_stages_a_non_root_runtime_copy_without_exposing_secret(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.destination.read_text(), self.source.read_text())
        self.assertEqual(stat.S_IMODE(self.destination.stat().st_mode), 0o400)
        args = json.loads(self.docker_log.read_text())
        self.assertIn("none", args[args.index("--network") + 1])
        self.assertIn("--read-only", args)
        self.assertIn("--cap-drop", args)
        self.assertIn("DAC_OVERRIDE", args)
        self.assertNotIn(self.source.read_text().strip(), " ".join(args))

    def test_rejects_group_or_other_readable_source_before_docker(self):
        self.source.chmod(0o644)
        result = self.run_script()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.docker_log.exists())

    def test_rejects_a_symlink_source_before_docker(self):
        target = self.source.with_name("target")
        self.source.rename(target)
        self.source.symlink_to(target)
        result = self.run_script()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.docker_log.exists())


if __name__ == "__main__":
    unittest.main()
