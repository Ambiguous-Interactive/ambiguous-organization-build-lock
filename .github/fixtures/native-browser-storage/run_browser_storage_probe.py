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
DENIAL_WITNESS = re.compile(
    r"BrowserStorage denied control: presentStatus=(True|False), present=(True|False), "
    r"absentStatus=(True|False), absent=(True|False)\."
)
LOG_TAIL_LIMIT = 512 * 1024
LOG_START_LIMIT = 64 * 1024
STARTUP_DIAGNOSTICS = (
    ("fixture-domain-mismatch", re.compile(r"The Editor is outside the disposable BrowserStorage preference domain\.")),
    (
        "fixture-readable-control-failed",
        re.compile(
            r"Seed domain already contains the raw key\.|The raw seed changed\.|The missing-key control is invalid\.|"
            r"BrowserStorage missed a present raw key\.|BrowserStorage could not distinguish a readable missing key\.|"
            r"BrowserStorage changed the raw value\."
        ),
    ),
    (
        "editor-license-unavailable",
        re.compile(r"No (?:valid )?Unity (?:Editor )?license (?:found|available)|No ULF license found", re.IGNORECASE),
    ),
    (
        "editor-compilation-failed",
        re.compile(r"\berror CS[0-9]{4}\b|Scripts have compiler errors", re.IGNORECASE),
    ),
    (
        "editor-method-unavailable",
        re.compile(r"executeMethod[^\r\n]{0,1024}(?:could not be found|not found)", re.IGNORECASE),
    ),
    ("editor-batch-aborted", re.compile(r"Aborting batchmode due to failure|Fatal Error!", re.IGNORECASE)),
)
FAILURES = (
    "Denied seeded key was reported as available.",
    "Denied missing key was reported as available.",
    "The native PlayerPrefs backend can still answer from a readable cache.",
    "The Editor could still open the preference file.",
)


def read_phase_log(logfile: Path) -> tuple[bool, str, str, str | None]:
    try:
        with os.fdopen(os.open(logfile, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return False, "", "", "editor-log-unreadable"
            size = stream.seek(0, os.SEEK_END)
            start = ""
            if size > LOG_TAIL_LIMIT:
                stream.seek(0)
                start = stream.read(LOG_START_LIMIT).decode("utf-8", errors="replace")
            stream.seek(max(0, size - LOG_TAIL_LIMIT))
            tail = stream.read(LOG_TAIL_LIMIT).decode("utf-8", errors="replace")
            return True, start, tail, None
    except FileNotFoundError:
        return False, "", "", None
    except OSError:
        return False, "", "", "editor-log-unreadable"


def phase_witness(text: str) -> list[str]:
    witness = []
    for line in text.splitlines():
        if line.startswith((AVAILABLE, DENIAL)):
            witness.append(line if line == AVAILABLE or DENIAL_WITNESS.fullmatch(line) else "Invalid probe witness.")
            if len(witness) == 2:
                break
    return witness


def create_project(path: Path, company: str, product: str) -> None:
    assets = path / "Assets" / "Editor"
    settings = path / "ProjectSettings"
    packages = path / "Packages"
    for directory in (assets, settings, packages):
        directory.mkdir(parents=True)
    for name in ("BrowserStorageProbe.cs", "BrowserStorage.cs", "LinuxEditorPlayerPrefs.cs"):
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
    exit_code = None
    diagnostic = None
    try:
        completed = subprocess.run(
            command, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=150, check=False,
        )
        exit_code = completed.returncode
    except subprocess.TimeoutExpired:
        diagnostic = "editor-timed-out"
    except OSError:
        diagnostic = "editor-launch-failed"
    log_present, start, tail, log_error = read_phase_log(logfile)
    if diagnostic is None:
        diagnostic = log_error or next(
            (code for code, pattern in STARTUP_DIAGNOSTICS if pattern.search(start) or pattern.search(tail)),
            None,
        )
    return {
        "exitCode": exit_code,
        "logPresent": log_present,
        "diagnostic": diagnostic,
        "witness": phase_witness(tail),
        "failures": [marker for marker in FAILURES if marker in tail],
    }


def record_phase(
    report: dict, stage: str, editor: Path, project: Path, company: str, product: str, method: str, prefs: Path,
) -> None:
    report["stage"] = stage
    result = report[stage] = phase(editor, project, company, product, method, prefs)
    if result["exitCode"] is None:
        raise RuntimeError("The native Editor did not reach a recorded exit.")
    if result["diagnostic"] == "editor-log-unreadable":
        raise RuntimeError("The native Editor log could not be read.")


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
    report = {
        "packageSource": hashlib.sha256((HERE / "BrowserStorage.cs").read_bytes()).hexdigest(),
        "linuxSource": hashlib.sha256((HERE / "LinuxEditorPlayerPrefs.cs").read_bytes()).hexdigest(),
    }
    try:
        record_phase(report, "seed", editor, readable, company, readable_product, "Seed", source)
        require_readable(report["seed"])
        record_phase(report, "available", editor, readable, company, readable_product, "VerifyAvailable", source)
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
                    record_phase(report, "denied", editor, denied, company, denied_product, "VerifyDenied", copied)
                finally:
                    os.fchmod(descriptor, stat.S_IMODE(source_stat.st_mode))
                report["stage"] = "restored"
                if not os.path.samestat(owned, copied.lstat()):
                    raise RuntimeError("The owned preference file changed identity.")
                record_phase(report, "restored", editor, denied, company, denied_product, "VerifyAvailable", copied)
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
