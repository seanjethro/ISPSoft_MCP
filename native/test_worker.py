"""Portable guard tests. The integration run uses a real ISPSoft installation."""
import hashlib
from pathlib import Path
import tempfile
import unittest

from ispsoft_worker import (
    _parse_native_compile_diagnostics,
    _restore_compiler_sidecars,
    _snapshot_compiler_sidecars,
)


class WorkerGuards(unittest.TestCase):
    def test_ocr_requires_both_counts_and_the_compile_pane(self):
        parse = _parse_native_compile_diagnostics
        self.assertEqual(parse("Compile Message 0 Errors 1 Warning"), {
            "compile_pane_detected": True, "errors": 0, "warnings": 1})
        self.assertFalse(parse("0 Errors 0 Warnings")["compile_pane_detected"])
        self.assertIsNone(parse("Compile Message 0 Errors")["warnings"])
        self.assertIsNone(parse("Compile Message 1 Error 0 Errors 0 Warnings")["errors"])
        self.assertEqual(parse("Compile Message 10 Errors 0 Warnings")["errors"], 10)

    def test_restore_existing_and_remove_new_outputs(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            code = root / "CompiledCode.txt"
            code.write_bytes(b"original")
            before = _snapshot_compiler_sidecars(root)
            outputs = {}
            for name in before:
                (root / name).write_bytes(b"worker")
                outputs[name] = hashlib.sha256(b"worker").hexdigest()
            self.assertTrue(_restore_compiler_sidecars(root, before, outputs)["success"])
            self.assertEqual(_snapshot_compiler_sidecars(root), before)

    def test_external_change_is_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            code = root / "CompiledCode.txt"
            code.write_bytes(b"original")
            before = _snapshot_compiler_sidecars(root)
            outputs = {code.name: hashlib.sha256(b"worker").hexdigest()}
            code.write_bytes(b"other editor")
            result = _restore_compiler_sidecars(root, before, outputs)
            self.assertFalse(result["success"])
            self.assertEqual(code.read_bytes(), b"other editor")
            code.unlink()
            self.assertFalse(_restore_compiler_sidecars(root, before, outputs)["success"])
            self.assertFalse(code.exists())


if __name__ == "__main__":
    unittest.main()
