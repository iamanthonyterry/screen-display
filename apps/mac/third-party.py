"""Prints every Rust library the app is built from, with its license texts."""
import json, pathlib, subprocess

meta = json.loads(subprocess.check_output(
    ["cargo", "metadata", "--offline", "--format-version", "1", "--filter-platform", "aarch64-apple-darwin"],
    cwd=pathlib.Path(__file__).parent / "../../engine"))
for package in sorted(meta["packages"], key=lambda p: p["name"]):
    if package["source"] is None:  # our own crates
        continue
    print(f"=== {package['name']} {package['version']}: {package['license'] or 'see below'}")
    root = pathlib.Path(package["manifest_path"]).parent
    for file in sorted(root.iterdir()):
        if file.is_file() and file.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE", "UNLICENSE")):
            print(file.read_text(errors="replace"))
