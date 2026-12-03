"""Stage two owned Editor projects and compare readable and denied PlayerPrefs."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import stat
import subprocess
import tempfile
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
EDITOR_VERSION = "6000.5.2f1"
METHOD = "WallstopStudios.UnityHelpers.Acceptance.BrowserStorageProbe"
AVAILABLE = "BrowserStorage native available and raw-value checks passed."
DENIAL = "BrowserStorage denied control:"
FAILURES = (
    "Denied seeded key was reported as available.",
    "Denied missing key was reported as available.",
    "The native PlayerPrefs backend can still answer from a readable cache.",
    "The Editor could still open the preference file.",
)


def create_project(path: Path, company: str, product: str) -> None:
    assets = path / "Assets" / "Editor"
    settings = path / "ProjectSettings"
    packages = path / "Packages"
    for directory in (assets, settings, packages):
        directory.mkdir(parents=True)
    for name in ("BrowserStorageProbe.cs", "BrowserStorage.cs"):
        (assets / name).write_bytes((HERE / name).read_bytes())
    (settings / "ProjectVersion.txt").write_text(f"m_EditorVersion: {EDITOR_VERSION}\n", encoding="utf-8")
    (settings / "ProjectSettings.asset").write_text(
        "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!129 &1\nPlayerSettings:\n"
        f"  productName: {product}\n  companyName: {company}\n  runInBackground: 1\n",
        encoding="utf-8",
    )
    (packages / "manifest.json").write_text('{"dependencies":{}}\n', encoding="utf-8")


def preference_file(company: str, product: str) -> Path:
    if platform.system() == "Darwin":
        return Path.home() / "Library" / "Preferences" / f"com.{company}.{product}.plist"
    if platform.system() != "Linux":
        raise RuntimeError("The probe requires macOS or Linux.")
    config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    if not config.is_absolute():
        raise RuntimeError("The Linux preferences directory must be absolute.")
    return config / "unity3d" / company / product / "prefs"


def phase(editor: Path, project: Path, company: str, product: str, method: str, prefs: Path) -> dict:
    permitted = (
        "HOME", "LANG", "LC_ALL", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER",
        "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    )
    environment = {
        **{name: os.environ[name] for name in permitted if name in os.environ},
        "WUH_BROWSER_STORAGE_COMPANY": company,
        "WUH_BROWSER_STORAGE_PRODUCT": product,
        "WUH_BROWSER_STORAGE_PREFS_PATH": str(prefs),
    }
    logfile = project / f"{method}.log"
    command = [
        str(editor), "-batchmode", "-nographics", "-quit", "-projectPath", str(project),
        "-executeMethod", f"{METHOD}.{method}", "-logFile", str(logfile),
    ]
    completed = subprocess.run(
        command, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=150, check=False,
    )
    text = ""
    if logfile.is_file():
        with logfile.open("rb") as stream:
            size = stream.seek(0, os.SEEK_END)
            stream.seek(max(0, size - 524288))
            text = stream.read(524288).decode("utf-8", errors="replace")
    witness = [line for line in text.splitlines() if line.startswith((AVAILABLE, DENIAL))]
    failures = [marker for marker in FAILURES if marker in text]
    return {"exitCode": completed.returncode, "witness": witness, "failures": failures}


def require_readable(result: dict) -> None:
    if result["exitCode"] != 0 or AVAILABLE not in result["witness"]:
        raise RuntimeError("The fresh Editor did not verify the readable raw-key control.")


def remove_preference_files(source: Path, copied: Path) -> bool:
    removed = True
    for file in (source, copied):
        try:
            file.unlink(missing_ok=True)
        except OSError:
            removed = False
    if platform.system() == "Linux":
        for parent in (source.parent, copied.parent, source.parent.parent):
            try:
                parent.rmdir()
            except FileNotFoundError:
                pass
            except OSError:
                removed = False
    return removed


def run(editor: Path, workspace: Path, company: str) -> bool:
    readable_product, denied_product = "Readable", "Denied"
    readable, denied = workspace / readable_product, workspace / denied_product
    create_project(readable, company, readable_product)
    create_project(denied, company, denied_product)
    source = preference_file(company, readable_product)
    copied = preference_file(company, denied_product)
    if os.path.lexists(source) or os.path.lexists(copied):
        raise RuntimeError("The generated fixture already owns preference files.")
    report = {"packageSource": hashlib.sha256((HERE / "BrowserStorage.cs").read_bytes()).hexdigest()}
    try:
        report["stage"] = "seed"
        report["seed"] = phase(editor, readable, company, readable_product, "Seed", source)
        require_readable(report["seed"])
        report["stage"] = "available"
        report["available"] = phase(editor, readable, company, readable_product, "VerifyAvailable", source)
        require_readable(report["available"])
        report["stage"] = "preference-copy"
        maximum = 4 * 1024 * 1024
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as seeded:
            source_stat = os.fstat(seeded.fileno())
            if not stat.S_ISREG(source_stat.st_mode) or source_stat.st_nlink != 1:
                raise RuntimeError("The seeded native preference file was not a regular owned file.")
            original = seeded.read(maximum + 1)
            if not original or len(original) > maximum:
                raise RuntimeError("The seeded preference file is outside the fixture bound.")
            report["stage"] = "denied"
            copied.parent.mkdir(exist_ok=True, parents=True)
            with copied.open("x+b") as destination:
                destination.write(original)
                destination.flush()
                descriptor = destination.fileno()
                owned = os.fstat(descriptor)
                try:
                    os.fchmod(descriptor, 0)
                    report["denied"] = phase(editor, denied, company, denied_product, "VerifyDenied", copied)
                finally:
                    os.fchmod(descriptor, stat.S_IMODE(source_stat.st_mode))
                report["stage"] = "restored"
                if not os.path.samestat(owned, copied.lstat()):
                    raise RuntimeError("The owned preference file changed identity.")
                report["restored"] = phase(editor, denied, company, denied_product, "VerifyAvailable", copied)
                require_readable(report["restored"])
                report["stage"] = "integrity"
                destination.seek(0)
                seeded.seek(0)
                if (
                    not os.path.samestat(owned, copied.lstat())
                    or not os.path.samestat(source_stat, source.lstat())
                    or destination.read(maximum + 1) != original
                    or seeded.read(maximum + 1) != original
                ):
                    raise RuntimeError("The denial cycle altered the seeded bytes.")
        report["preferencesDigest"] = hashlib.sha256(original).hexdigest()
        report["stage"] = "complete"
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        # The receipt identifies the failed control without exposing Editor logs or paths.
        pass
    finally:
        if not remove_preference_files(source, copied):
            report["stage"] = "cleanup"
        print(json.dumps(report, ensure_ascii=False))
    return report["stage"] == "complete" and (
        report["denied"]["exitCode"] in (0, 1) and bool(report["denied"]["witness"])
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument("--stage", type=Path, help="Create two projects without running Unity.")
    choice.add_argument("--editor", type=Path, help="Run in an approved licensed Editor context.")
    parser.add_argument("--company", help="An owned disposable preference namespace.")
    args = parser.parse_args()
    company = args.company or "WuhBrowserStorage1134" + uuid.uuid4().hex
    if re.fullmatch(r"WuhBrowserStorage1134[a-f0-9]{32}", company) is None:
        raise RuntimeError("Invalid disposable preference namespace.")
    if args.stage is not None:
        for product in ("Readable", "Denied"):
            create_project(args.stage / product, company, product)
        print(company)
        return 0
    if not args.editor.is_absolute() or not args.editor.is_file():
        raise RuntimeError("The explicit approved Editor path must name a regular executable.")
    if os.environ.get("WUH_NATIVE_EDITOR_LICENSE_ACQUIRED") != "true":
        raise RuntimeError("Stage only until a reviewed native workflow acquires a Unity seat.")
    with tempfile.TemporaryDirectory(prefix="unity-browser-storage-1134-") as directory:
        return 0 if run(args.editor, Path(directory), company) else 1


if __name__ == "__main__":
    raise SystemExit(main())
