import json
import os
import re
import sys
from pathlib import Path

import yaml


def read_yaml(filename):
    if not filename.is_file():
        return {}
    value = yaml.safe_load(filename.read_text(encoding="utf-8-sig"))
    return value if isinstance(value, dict) else {}


def metadata_list(value):
    return [str(item).strip() for item in value] if isinstance(value, list) else []


def documentation(sdk, directory):
    if sdk in directory.parents:
        relative = directory.relative_to(sdk)
        for language in ("zh", "en"):
            doc = sdk / "docs" / "output" / language / "html" / relative / f"README_{language}.html"
            if doc.is_file():
                return str(doc)
    for name in ("README_zh.rst", "README_zh.md", "README_en.rst", "README.md", "README.rst"):
        doc = directory / name
        if doc.is_file():
            return str(doc)
    return None


def soc_features(sdk):
    features = {}
    for directory in (sdk / "soc").glob("*/*"):
        modules = directory / "soc_modules.list"
        if not modules.is_file():
            continue
        names = re.findall(r"^HPMSOC_HAS_HPMSDK_(\w+)", modules.read_text(encoding="utf-8"), re.M)
        header = directory / "hpm_soc_ip_feature.h"
        if header.is_file():
            names += re.findall(r"^#define\s+HPM_(IP_FEATURE_\w+)\s+1\b",
                                header.read_text(encoding="utf-8"), re.M)
        features[directory.name] = [name.lower() for name in names]
    return features


def read_board(sdk, directory, custom, features):
    filename = directory / (directory.name + ".yaml")
    if not filename.is_file() or not (directory / "CMakeLists.txt").is_file():
        return None
    value = read_yaml(filename).get("board")
    if not isinstance(value, dict) or not value.get("soc"):
        return None
    soc = str(value["soc"])
    ram = value.get("on-board-ram")
    board = {
        "id": directory.name,
        "name": str(value.get("name") or directory.name),
        "directory": str(directory),
        "yaml": str(filename),
        "soc": soc,
        "openocdSoc": value.get("openocd-soc"),
        "openocdProbe": value.get("openocd-probe"),
        "features": metadata_list(value.get("feature")) + features.get(soc, []),
        "ram": ram.get("type") if isinstance(ram, dict) else None,
        "excludedSamples": metadata_list(value.get("excluded_samples")),
        "doc": documentation(sdk, directory),
        "custom": custom,
    }
    if custom:
        board["searchPath"] = str(directory.parent)
    return board


def read_boards(sdk, roots):
    boards = {}
    features = soc_features(sdk)
    built_in = sdk / "boards"
    for root in [built_in, *roots]:
        if not root.is_dir():
            continue
        custom = root != built_in
        board = read_board(sdk, root, custom, features) if custom else None
        if board:
            boards.setdefault(root, board)
            continue
        for directory in sorted(root.iterdir()):
            if directory.is_dir():
                resolved = directory.resolve()
                board = read_board(sdk, resolved, custom, features)
                if board:
                    boards.setdefault(resolved, board)
    return list(boards.values())


def forced_build_type(cmake, package):
    depth = 0
    commands = re.finditer(r"^\s*(if|endif|function|endfunction|macro|endmacro|set)\s*\(([^\n]*)",
                           cmake[:package.start()], re.I | re.M)
    for command in commands:
        name, args = command.groups()
        name = name.lower()
        if name.startswith("end"):
            depth = max(0, depth - 1)
        elif name != "set":
            depth += 1
        elif not depth:
            match = re.fullmatch(r'\s*HPM_BUILD_TYPE\s+"?([a-z0-9_]+)"?\s*\)\s*', args, re.I)
            if match:
                return match[1].lower()
    return None


def read_app(sdk, directory, source, custom):
    cmake = source.read_text(encoding="utf-8-sig", errors="replace")
    cmake = re.sub(r"#\[(=*)\[[\s\S]*?\]\1\]|#[^\r\n]*", "", cmake)
    package = re.search(r'^\s*find_package\s*\(\s*"?hpm-sdk"?(?=\s|\))', cmake, re.I | re.M)
    if not package:
        return None
    name = directory.name if custom else directory.relative_to(sdk / "samples").as_posix()
    value = read_yaml(directory / "app.yaml")
    locked_type = forced_build_type(cmake, package)
    return {
        "id": str(directory) if custom else name,
        "name": name,
        "directory": str(directory),
        "custom": custom,
        "core1": directory.name.lower() == "core1" or locked_type == "sec_core_img",
        "forcedBuildType": locked_type,
        "dependencies": metadata_list(value.get("dependency")),
        "excludedBoards": metadata_list(value.get("excluded_boards")),
        "excludedTargets": metadata_list(value.get("excluded_targets")),
        "sdkPath": None if custom else directory.relative_to(sdk).as_posix(),
        "doc": documentation(sdk, directory) or documentation(sdk, directory.parent),
    }


def read_apps(sdk, roots):
    apps = {}
    built_in = sdk / "samples"
    for root in [built_in, *roots]:
        for directory, children, files in os.walk(root):
            base = Path(directory)
            if "CMakeCache.txt" in files:
                children[:] = []
                continue
            children[:] = sorted(name for name in children
                                 if not name.startswith(".") and not (base / name).is_symlink())
            if "CMakeLists.txt" not in files:
                continue
            base = base.resolve()
            if base not in apps:
                app = read_app(sdk, base, base / "CMakeLists.txt", built_in not in base.parents)
                if app:
                    apps[base] = app
    return list(apps.values())


if __name__ == "__main__":
    if sys.argv[1] == "config":
        result = read_yaml(Path(sys.argv[2]))
    else:
        sdk = Path(sys.argv[2]).resolve()
        roots = json.loads(sys.argv[3])
        result = {
            "boards": read_boards(sdk, [Path(root).resolve() for root in roots["boardRoots"]]),
            "applications": read_apps(sdk, [Path(root).resolve() for root in roots["appRoots"]]),
        }
    print(json.dumps(result))
