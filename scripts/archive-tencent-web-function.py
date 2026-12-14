"""Archive one verified Web runtime package, preserving the Linux startup mode."""
import hashlib
import json
from pathlib import Path
import stat
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

workspace = Path(__file__).resolve().parents[1]
package = Path(sys.argv[1]).resolve()
if package.parent != workspace / "artifacts" or not package.name.startswith("tencent-web-function-"):
    raise ValueError("Package must be a generated Web Function directory in workspace artifacts")
manifest_path = package.with_name(package.name + ".manifest.json")
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
if manifest.get("schema") != "dramago-web-function-package-v1":
    raise ValueError("Unrecognized package manifest")
files = sorted(item for item in package.rglob("*") if item.is_file())
if any(item.is_symlink() for item in package.rglob("*")):
    raise ValueError("Package symlinks are not allowed")
relative_files = [item.relative_to(package).as_posix() for item in files]
if set(relative_files) != set(manifest["files"]):
    raise ValueError("Package contains missing or unexpected files")
for item, relative in zip(files, relative_files):
    if hashlib.sha256(item.read_bytes()).hexdigest() != manifest["files"][relative]["sha256"]:
        raise ValueError("Package hash mismatch: " + relative)
archive = package.with_name(package.name + ".zip")
with ZipFile(archive, "x", compression=ZIP_DEFLATED) as output:
    for item, relative in zip(files, relative_files):
        info = ZipInfo(relative)
        info.create_system = 3
        info.compress_type = ZIP_DEFLATED
        mode = 0o755 if relative == "scf_bootstrap" else 0o644
        info.external_attr = (stat.S_IFREG | mode) << 16
        output.writestr(info, item.read_bytes())
with ZipFile(archive) as check:
    if check.testzip() is not None:
        raise ValueError("ZIP CRC validation failed")
    if (check.getinfo("scf_bootstrap").external_attr >> 16) & 0o777 != 0o755:
        raise ValueError("Startup executable mode missing")
print(json.dumps({"ok": True, "archive": str(archive), "files": len(files),
                  "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
                  "bytes": archive.stat().st_size, "bootstrap_mode": "0755", "deployed": False}))
