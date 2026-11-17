"""Regression checks for intentional negatives and dataset cleanup boundaries."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PREPARE = ROOT / "train/prepare_dataset.py"


class PrepareDatasetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "renders"
        for folder in ("images", "labels-pose", "labels-seg"):
            (self.source / folder).mkdir(parents=True)
        self.datasets = self.root / "datasets"
        self.datasets.mkdir()
        self.sentinel = self.datasets / "keep.txt"
        self.sentinel.write_text("existing data")

    def prepare(self, name="safe-dataset", *extra):
        return subprocess.run([
            sys.executable, str(PREPARE), str(self.source), "--data-root",
            str(self.datasets), "--name", name, "--clean", *extra,
        ], capture_output=True, text=True)

    def test_intentional_empty_kept_invalid_and_missing_skipped(self):
        for stem in ("empty", "whitespace", "invalid", "missing", "valid"):
            (self.source / "images" / f"{stem}.jpg").write_bytes(b"fixture-image")
        valid = {
            "pose": "0 .5 .5 .5 .5 .25 .25 2 .75 .25 2 .75 .75 2 .25 .75 2",
            "seg": "0 .25 .25 .75 .25 .75 .75 .25 .75",
        }
        for task in ("pose", "seg"):
            for stem, content in {"empty": "", "whitespace": " \n\t\n", "invalid": "invalid annotation", "valid": valid[task]}.items():
                (self.source / f"labels-{task}" / f"{stem}.txt").write_text(content)
        result = self.prepare()
        self.assertEqual(result.returncode, 0, result.stderr)
        for task in ("pose", "seg"):
            output = self.datasets / "safe-dataset" / task
            self.assertEqual({p.stem for p in (output / "images").glob("*/*.jpg")}, {"renders-empty", "renders-whitespace", "renders-valid"})
            for stem in ("empty", "whitespace"):
                labels = list((output / "labels").glob(f"*/renders-{stem}.txt"))
                self.assertEqual(len(labels), 1)
                self.assertEqual(labels[0].read_text(), "")
        self.assertEqual(self.sentinel.read_text(), "existing data")

    def test_path_names_rejected_before_cleanup(self):
        for name in (".", "..", "../datasets", str(self.datasets), "nested/name", "nested\\name"):
            with self.subTest(name=name):
                result = self.prepare(name)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.sentinel.read_text(), "existing data")

    def test_symlink_escape_rejected_before_cleanup(self):
        outside = self.root / "outside"
        outside.mkdir()
        sentinel = outside / "keep.txt"
        sentinel.write_text("outside data")
        (self.datasets / "escape").symlink_to(outside, target_is_directory=True)
        result = self.prepare("escape")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(sentinel.read_text(), "outside data")

    def test_valid_name_cleans_only_its_own_dataset(self):
        owned = self.datasets / "version-1.2_test"
        owned.mkdir()
        (owned / "stale.txt").write_text("old output")
        result = self.prepare("version-1.2_test")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((owned / "stale.txt").exists())
        self.assertEqual(self.sentinel.read_text(), "existing data")

    def test_pipeline_rejects_dot_run_names(self):
        for name in (".", ".."):
            with self.subTest(name=name):
                config = self.root / "unsafe.yaml"
                config.write_text(f"run: '{name}'\n")
                result = subprocess.run(["bun", str(ROOT / "pipeline/run.ts"), str(config), "--dry-run"], capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("not . or ..", result.stderr)


if __name__ == "__main__":
    unittest.main()
