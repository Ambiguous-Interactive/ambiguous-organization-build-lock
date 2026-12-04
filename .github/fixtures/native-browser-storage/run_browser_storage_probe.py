"""Compare available, denied, and restored PlayerPrefs in owned Editor projects."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import selectors
import stat
import subprocess
import tempfile
import time
import traceback
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import BinaryIO

HERE = Path(__file__).resolve().parent
EDITOR_VERSION = "6000.5.2f1"
DARWIN_PREFERENCE_PREFIXES = ("com", "unity")
PROBE_SOURCES = (
    "BrowserStorageProbe.cs", "BrowserStorage.cs", "LinuxEditorPlayerPrefs.cs", "MacEditorPlayerPrefs.cs",
)
PROBE_ASSEMBLY = "BrowserStorageProbe.dll"
MAX_PROBE_ASSEMBLY_BYTES = 256 * 1024
MAX_COMPILER_COMPONENT_BYTES = 32 * 1024 * 1024
MACOS_COMPILER_COMPONENTS = (
    (
        Path("Resources/Scripting/DotNetSdk/dotnet"),
        "698a80bfec5ed184c75bbf815ed3356faf1a9a993cbf18032728196c5956af75",
    ),
    (
        Path("Resources/Scripting/DotNetSdk/sdk/8.0.318/Roslyn/bincore/csc.dll"),
        "27d007d0b5a269c9b9549ba0faeafaae5df693114465f4a551207a780689b9a2",
    ),
    (
        Path("Resources/Scripting/DotNetSdk/packs/NETStandard.Library.Ref/2.1.0/ref/netstandard2.1/netstandard.dll"),
        "79a49049c360a3ff282e747c311fcd567834efde564a96689872564164756e84",
    ),
    (
        Path("Resources/Scripting/Managed/UnityEngine/UnityEngine.CoreModule.dll"),
        "fcb379abf79be22c021790dfccbbce239276c0ab75911f1a55a3b03580e691d2",
    ),
)
COMPILER_CODES = re.compile(rb"\berror (CS[0-9]{4})\b")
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
STARTUP_MARKERS = (
    ("bee-script-node", re.compile(r"## Script Compilation Error for")),
    ("bee-backend-error", re.compile(r"Internal build system error|bee_backend[^\r\n]{0,160}failed", re.IGNORECASE)),
    ("socket-path-length", re.compile(r"AF_UNIX path too long|socket path is too long|sun_path", re.IGNORECASE)),
    ("managed-host-error", re.compile(r"failed to load (?:the )?hostfxr|You must install or update \.NET", re.IGNORECASE)),
    ("assembly-reference-error", re.compile(r"Unable to resolve reference|will not be loaded due to errors", re.IGNORECASE)),
    ("api-updater-error", re.compile(r"Script updater[^\r\n]{0,160}failed", re.IGNORECASE)),
    ("file-access-error", re.compile(r"Permission denied|Operation not permitted", re.IGNORECASE)),
)
FAILURES = (
    "Denied seeded key was reported as available.",
    "Denied missing key was reported as available.",
    "The native PlayerPrefs backend can still answer from a readable cache.",
    "The Editor could still open the preference file.",
    "Seed domain already contains the raw key.",
    "The raw seed changed.",
    "The missing-key control is invalid.",
    "BrowserStorage missed a present raw key.",
    "BrowserStorage could not distinguish a readable missing key.",
    "BrowserStorage changed the raw value.",
)


def read_log_window(stream: BinaryIO) -> tuple[str, str]:
    size = stream.seek(0, os.SEEK_END)
    start = ""
    if size > LOG_TAIL_LIMIT:
        stream.seek(0)
        start = stream.read(LOG_START_LIMIT).decode("utf-8", errors="replace")
    stream.seek(max(0, size - LOG_TAIL_LIMIT))
    tail = stream.read(LOG_TAIL_LIMIT).decode("utf-8", errors="replace")
    return start, tail


def read_phase_log(logfile: Path) -> tuple[bool, str, str, str | None]:
    try:
        with os.fdopen(os.open(logfile, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return False, "", "", "editor-log-unreadable"
            start, tail = read_log_window(stream)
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


class UntrustedCompilerComponent(RuntimeError):
    pass


def read_pinned_component(contents: Path, relative: Path, expected_digest: str) -> Path:
    target = (contents / relative).resolve(strict=True)
    if contents not in target.parents:
        raise UntrustedCompilerComponent("A required compiler component resolves outside the verified Unity bundle.")
    with os.fdopen(os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or not 0 < metadata.st_size <= MAX_COMPILER_COMPONENT_BYTES:
            raise UntrustedCompilerComponent("A required compiler component is outside its file limit.")
        content = stream.read(MAX_COMPILER_COMPONENT_BYTES + 1)
        if len(content) != metadata.st_size or hashlib.sha256(content).hexdigest() != expected_digest:
            raise UntrustedCompilerComponent("A required compiler component did not match its reviewed digest.")
    return target


def macos_compiler_components(editor: Path) -> tuple[Path, Path, Path, Path]:
    contents = editor.parent.parent
    if (
        editor.name != "Unity"
        or editor.parent.name != "MacOS"
        or contents.name != "Contents"
        or contents.parent.name != "Unity.app"
    ):
        raise RuntimeError("The Unity SDK requires the verified macOS Editor bundle.")
    contents = contents.resolve(strict=True)
    # Use only the concrete SDK and references verified on the installed Editor.
    runtime, compiler, standard, core = (
        read_pinned_component(contents, relative, digest) for relative, digest in MACOS_COMPILER_COMPONENTS
    )
    if not os.access(runtime, os.X_OK):
        raise RuntimeError("The verified Unity SDK runtime is not executable.")
    return runtime, compiler, standard, core


def compile_macos_probe(editor: Path, workspace: Path, facts: dict) -> bytes | None:
    facts.update(exitCode=None, codes=[], diagnostic=None)
    try:
        runtime, compiler, standard, core = macos_compiler_components(editor)
    except UntrustedCompilerComponent:
        facts["diagnostic"] = "compiler-component-untrusted"
        return None
    except (OSError, RuntimeError):
        facts["diagnostic"] = "compiler-unavailable"
        return None
    output = workspace / PROBE_ASSEMBLY
    command = [
        runtime, compiler, "-nologo", "-noconfig", "-nostdlib", "-target:library", "-langversion:9.0",
        "-define:UNITY_EDITOR,UNITY_EDITOR_OSX", f"-reference:{standard}", f"-reference:{core}",
        f"-out:{output}", *(HERE / name for name in PROBE_SOURCES),
    ]
    environment = {
        "HOME": str(Path.home()),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "TMPDIR": os.environ.get("TMPDIR") or str(workspace),
        "DOTNET_CLI_HOME": str(workspace),
        "DOTNET_CLI_TELEMETRY_OPTOUT": "1",
        "DOTNET_SKIP_FIRST_TIME_EXPERIENCE": "1",
    }
    try:
        with tempfile.TemporaryFile(dir=workspace) as log:
            result = subprocess.run(
                [str(arg) for arg in command], cwd=workspace, env=environment, stdout=log, stderr=subprocess.STDOUT,
                timeout=25, check=False,
            )
            facts["exitCode"] = result.returncode
            log.seek(0)
            codes = sorted(set(COMPILER_CODES.findall(log.read(LOG_START_LIMIT))))[:8]
            facts["codes"] = [code.decode("ascii") for code in codes]
    except subprocess.TimeoutExpired:
        facts["diagnostic"] = "compiler-timed-out"
        return None
    except OSError:
        facts["diagnostic"] = "compiler-launch-failed"
        return None
    if result.returncode != 0:
        facts["diagnostic"] = "compiler-failed"
        return None
    try:
        with os.fdopen(os.open(output, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as assembly:
            metadata = os.fstat(assembly.fileno())
            if stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                content = assembly.read(MAX_PROBE_ASSEMBLY_BYTES + 1)
                if 2 < len(content) <= MAX_PROBE_ASSEMBLY_BYTES and content.startswith(b"MZ"):
                    return content
    except OSError:
        pass
    facts["diagnostic"] = "compiler-output-invalid"
    return None


def create_project(path: Path, company: str, product: str, assembly: bytes | None = None) -> None:
    assets = path / "Assets" / "Editor"
    settings = path / "ProjectSettings"
    packages = path / "Packages"
    for directory in (assets, settings, packages):
        directory.mkdir(parents=True)
    if assembly is None:
        for name in PROBE_SOURCES:
            (assets / name).write_bytes((HERE / name).read_bytes())
    else:
        (assets / PROBE_ASSEMBLY).write_bytes(assembly)
    (settings / "ProjectVersion.txt").write_text(f"m_EditorVersion: {EDITOR_VERSION}\n", encoding="utf-8")
    (settings / "ProjectSettings.asset").write_text(
        "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!129 &1\nPlayerSettings:\n"
        f"  productName: {product}\n  companyName: {company}\n  runInBackground: 1\n",
        encoding="utf-8",
    )
    (packages / "manifest.json").write_text('{"dependencies":{}}\n', encoding="utf-8")


def preference_files(company: str, product: str) -> tuple[Path, ...]:
    if platform.system() == "Darwin":
        directory = Path.home() / "Library" / "Preferences"
        return tuple(directory / f"{prefix}.{company}.{product}.plist" for prefix in DARWIN_PREFERENCE_PREFIXES)
    if platform.system() != "Linux":
        raise RuntimeError("The probe requires macOS or Linux.")
    config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    if not config.is_absolute():
        raise RuntimeError("The Linux preferences directory must be absolute.")
    return (config / "unity3d" / company / product / "prefs",)


def run_editor(
    command: list[str], environment: dict[str, str], timeout: float = 150,
) -> tuple[int | None, str | None, tuple[str, str]]:
    start = bytearray()
    tail = bytearray()
    exit_code = None
    diagnostic = None
    try:
        with subprocess.Popen(command, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child:
            assert child.stdout is not None
            deadline = time.monotonic() + timeout
            try:
                with selectors.DefaultSelector() as console:
                    console.register(child.stdout, selectors.EVENT_READ)
                    while (remaining := deadline - time.monotonic()) > 0:
                        if child.poll() is not None:
                            # A descendant may keep the console open after the Editor exits.
                            deadline = min(deadline, time.monotonic() + 0.5)
                        if not console.select(min(remaining, 0.5)):
                            if child.poll() is not None:
                                break
                            continue
                        chunk = os.read(child.stdout.fileno(), LOG_START_LIMIT)
                        if not chunk:
                            break
                        start.extend(chunk[:LOG_START_LIMIT - len(start)])
                        tail.extend(chunk)
                        del tail[:-LOG_TAIL_LIMIT]
                exit_code = child.wait(timeout=max(0, deadline - time.monotonic()))
            finally:
                if child.poll() is None:
                    child.kill()
    except subprocess.TimeoutExpired:
        diagnostic = "editor-timed-out"
    except OSError:
        diagnostic = "editor-launch-failed"
    return exit_code, diagnostic, (
        start.decode("utf-8", errors="replace"), tail.decode("utf-8", errors="replace")
    )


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
    exit_code, diagnostic, logs = run_editor(command, environment)
    log_present, start, tail, log_error = read_phase_log(logfile)
    logs += (start, tail)
    if diagnostic is None:
        diagnostic = log_error or next(
            (code for code, pattern in STARTUP_DIAGNOSTICS if any(pattern.search(log) for log in logs)),
            None,
        )
    result = {
        "exitCode": exit_code,
        "logPresent": log_present,
        "diagnostic": diagnostic,
        "witness": phase_witness(tail),
        "failures": [marker for marker in FAILURES if marker in tail],
    }
    if exit_code != 0:
        codes = sorted({code for log in logs for code in COMPILER_CODES.findall(log.encode("utf-8"))})[:8]
        markers = [code for code, pattern in STARTUP_MARKERS if any(pattern.search(log) for log in logs)]
        if codes:
            result["compilerCodes"] = [code.decode("ascii") for code in codes]
        if markers:
            result["startupMarkers"] = markers
    return result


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


def remove_preference_files(files: tuple[Path, ...]) -> bool:
    removed = True
    for file in files:
        try:
            file.unlink(missing_ok=True)
        except OSError:
            removed = False
    if platform.system() == "Linux":
        source, copied = files
        for parent in (source.parent, copied.parent, source.parent.parent):
            try:
                parent.rmdir()
            except FileNotFoundError:
                pass
            except OSError:
                removed = False
    return removed


def source_receipt() -> dict:
    return {
        "packageSource": hashlib.sha256((HERE / "BrowserStorage.cs").read_bytes()).hexdigest(),
        "linuxSource": hashlib.sha256((HERE / "LinuxEditorPlayerPrefs.cs").read_bytes()).hexdigest(),
        "macSource": hashlib.sha256((HERE / "MacEditorPlayerPrefs.cs").read_bytes()).hexdigest(),
    }


def driver_failure(error: Exception) -> dict:
    known_errors = (OSError, ValueError, RuntimeError, TypeError, AttributeError, KeyError, AssertionError)
    kind = next((cls.__name__ for cls in known_errors if isinstance(error, cls)), "Exception")
    result = {"kind": kind}
    frame = next((frame for frame in reversed(traceback.extract_tb(error.__traceback__))
                  if frame.filename == __file__), None)
    if frame is not None:
        result["line"] = frame.lineno
    if isinstance(error, OSError) and isinstance(error.errno, int):
        result["errno"] = error.errno
    return result


@contextmanager
def denied_file_access(descriptor: int, readable_mode: int):
    os.fchmod(descriptor, 0)
    try:
        yield
    finally:
        os.fchmod(descriptor, readable_mode)


def require_denied_file_read(file: Path) -> None:
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except PermissionError:
        return
    os.close(descriptor)
    raise RuntimeError("The seeded preference file was still readable during denial.")


def run(editor: Path, workspace: Path, company: str) -> tuple[bool, dict]:
    darwin = platform.system() == "Darwin"
    readable_product, denied_product = "Readable", "Denied"
    readable, denied = workspace / readable_product, workspace / denied_product
    report = source_receipt()
    assembly = None
    if darwin:
        report["stage"] = "compile"
        report["compile"] = {}
        assembly = compile_macos_probe(editor, workspace, report["compile"])
        if assembly is None:
            return False, report
    create_project(readable, company, readable_product, assembly)
    create_project(denied, company, denied_product, assembly)
    readable_files = preference_files(company, readable_product)
    denied_files = preference_files(company, denied_product)
    owned_files = readable_files + denied_files
    if any(os.path.lexists(file) for file in owned_files):
        raise RuntimeError("The generated fixture already owns preference files.")
    try:
        record_phase(report, "seed", editor, readable, company, readable_product, "Seed", readable_files[0])
        require_readable(report["seed"])
        record_phase(
            report, "available", editor, readable, company, readable_product, "VerifyAvailable", readable_files[0]
        )
        require_readable(report["available"])
        report["stage"] = "preference-copy"
        present = [index for index, file in enumerate(readable_files) if os.path.lexists(file)]
        if len(present) != 1:
            report["preferenceCopy"] = "ambiguous" if present else "missing"
            raise RuntimeError("The Editor must produce exactly one owned preference file.")
        index = present[0]
        source, copied = readable_files[index], denied_files[index]
        alternate_files = tuple(file for file in owned_files if file not in (source, copied))
        if any(os.path.lexists(file) for file in denied_files):
            report["preferenceCopy"] = "ambiguous"
            raise RuntimeError("The denied preference domain must be absent before copying.")
        if darwin:
            report["preferenceLayout"] = DARWIN_PREFERENCE_PREFIXES[index]
        maximum = 4 * 1024 * 1024
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as seeded:
            source_stat = os.fstat(seeded.fileno())
            if not stat.S_ISREG(source_stat.st_mode) or source_stat.st_nlink != 1:
                report["preferenceCopy"] = "invalid-file"
                raise RuntimeError("The seeded native preference file was not a regular owned file.")
            original = seeded.read(maximum + 1)
            if not original or len(original) > maximum:
                report["preferenceCopy"] = "invalid-size"
                raise RuntimeError("The seeded preference file is outside the fixture bound.")
            report["stage"] = "denied"
            copied.parent.mkdir(exist_ok=True, parents=True)
            with copied.open("x+b") as destination:
                destination.write(original)
                destination.flush()
                descriptor = destination.fileno()
                owned = os.fstat(descriptor)
                restored_mode = stat.S_IMODE(source_stat.st_mode)
                source_denial = denied_file_access(seeded.fileno(), restored_mode) if darwin else nullcontext()
                with source_denial, denied_file_access(descriptor, restored_mode):
                    if darwin:
                        # The seeded domain can answer from its native cache. Check its backing access independently.
                        require_denied_file_read(source)
                        report["recoveryPermissionDenied"] = True
                    record_phase(report, "denied", editor, denied, company, denied_product, "VerifyDenied", copied)
                    if any(os.path.lexists(file) for file in alternate_files):
                        report["preferenceCopy"] = "ambiguous"
                        raise RuntimeError("The denied fixture acquired a second preference file.")
                report["stage"] = "restored"
                if not os.path.samestat(owned, copied.lstat()) or not os.path.samestat(source_stat, source.lstat()):
                    raise RuntimeError("An owned preference file changed identity.")
                destination.seek(0)
                seeded.seek(0)
                report["restoredBackingBytes"] = (
                    destination.read(maximum + 1) == original and seeded.read(maximum + 1) == original
                )
                if not report["restoredBackingBytes"]:
                    raise RuntimeError("The restored preference file changed before the Editor read it.")
                if darwin:
                    # Unity must reopen the original PlayerPrefs domain after its file becomes readable.
                    recovery_project = workspace / "Restored"
                    create_project(recovery_project, company, readable_product, assembly)
                    record_phase(
                        report, "restored", editor, recovery_project, company, readable_product, "VerifyAvailable", source
                    )
                else:
                    record_phase(
                        report, "restored", editor, denied, company, denied_product, "VerifyAvailable", copied
                    )
                require_readable(report["restored"])
                report["stage"] = "integrity"
                if any(os.path.lexists(file) for file in alternate_files):
                    report["preferenceCopy"] = "ambiguous"
                    raise RuntimeError("The fixture acquired a second preference file.")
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
    except OSError as error:
        report["driverError"] = driver_failure(error)
    except (RuntimeError, subprocess.TimeoutExpired):
        # The receipt identifies the failed control without exposing Editor logs or paths.
        pass
    except Exception as error:
        report["driverError"] = driver_failure(error)
    finally:
        if not remove_preference_files(owned_files):
            report["stage"] = "cleanup"
    complete = report["stage"] == "complete" and "driverError" not in report and (
        report["denied"]["exitCode"] in (0, 1) and bool(report["denied"]["witness"])
    )
    return complete, report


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
    report = None
    try:
        with tempfile.TemporaryDirectory(prefix="unity-browser-storage-1134-") as directory:
            complete, report = run(args.editor, Path(directory), company)
    except Exception as error:
        stage = "cleanup" if report is not None else "driver"
        if report is None:
            report = source_receipt()
        report.update(stage=stage, driverError=driver_failure(error))
        complete = False
    print(json.dumps(report, ensure_ascii=False))
    return 0 if complete else 1


if __name__ == "__main__":
    raise SystemExit(main())
