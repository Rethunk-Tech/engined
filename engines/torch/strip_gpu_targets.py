"""Delete the ROCm kernels a torch install ships for GPUs other than the targets.

Usage: strip_gpu_targets.py TORCH_DIR TARGET... (`all` keeps everything).
       strip_gpu_targets.py --lock FILE TARGET...  (print the lock to install)

The ROCm wheel carries rocBLAS, hipBLASLt, MIOpen and AOTriton kernels for every
architecture it builds for, about 5 GB of which serve none of the targets. A path is
removed only when its name carries an architecture token and none of those tokens
covers a target; a name without one (a library, a generic fallback) always stays.
"""

import re
import shutil
import sys
from pathlib import Path

# gfx1151, gfx90a; MIOpen appends a CU count (gfx90878); AOTriton names families (gfx115x).
TOKEN = re.compile(r"gfx[0-9a-f]+x?")


def keeps(name: str, targets: list[str]) -> bool:
    tokens = TOKEN.findall(name)
    if not tokens:
        return True
    return any(
        tok.startswith(t) or (tok.endswith("x") and t.startswith(tok[:-1]))
        for tok in tokens
        for t in targets
    )


def strip(root: Path, targets: list[str]) -> int:
    freed = 0
    for path in sorted(root.rglob("*gfx*"), key=lambda p: len(p.parts)):
        if not path.exists() or path.is_symlink() or keeps(path.name, targets):
            continue
        if path.is_dir():
            freed += sum(
                f.stat().st_size
                for f in path.rglob("*")
                if f.is_file() and not f.is_symlink()
            )
            shutil.rmtree(path)
        else:
            freed += path.stat().st_size
            path.unlink()
    return freed


def wanted(lock: str, targets: list[str]) -> str:
    """Drop the ROCm SDK's per-GPU wheels for targets the image does not serve."""
    out, keep = [], True
    for line in lock.splitlines(keepends=True):
        if line[:1] not in (" ", "#"):
            keep = not line.startswith("rocm-sdk-device-") or "all" in targets
            keep = keep or keeps(line.split("==")[0], targets)
        if keep:
            out.append(line)
    return "".join(out)


assert wanted(
    "rocm-sdk-device-gfx942==1 \\\n    --hash=a\nrocm-sdk-device-gfx1151==1\n", ["gfx1151"]
) == ("rocm-sdk-device-gfx1151==1\n")

for name, kept in [
    ("TensileLibrary_lazy_gfx1151.dat", True),
    ("TensileLibrary_lazy_gfx1150.dat", False),
    ("Kernels.so-000-gfx942-xnack-.hsaco", False),
    ("amd-gfx115x", True),
    ("amd-gfx110x", False),
    ("gfx90878.HIP.fdb.txt", False),
    ("librocblas.so", True),
]:
    assert keeps(name, ["gfx1151"]) is kept, name

if __name__ == "__main__":
    if sys.argv[1:2] == ["--lock"]:
        sys.stdout.write(wanted(Path(sys.argv[2]).read_text(), sys.argv[3:]))
        sys.exit()
    root, targets = Path(sys.argv[1]), sys.argv[2:]
    if not root.is_dir() or not targets:
        sys.exit(f"usage: {sys.argv[0]} TORCH_DIR TARGET... (all keeps everything)")
    if "all" not in targets:
        print(
            f"strip_gpu_targets: kept {' '.join(targets)}, freed {strip(root, targets) / 2**30:.1f} GiB"
        )
