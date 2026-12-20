#!/usr/bin/env python3
"""Inventory release-bundled skills without importing or executing their code.

Every recorded asset must match the supplied release archive byte-for-byte.
License declarations and adjacent license files are recorded, not interpreted
as a grant to redistribute material from another agent's repository.
"""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import tarfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def metadata(text):
    front = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)", text, re.S)
    values = {}
    if front:
        for name in ("name", "description", "author", "version", "license"):
            match = re.search(rf"^{name}:\s*(.*?)\s*$", front[1], re.M)
            if match:
                values[name] = match[1].strip("\"'")
    requirements = re.search(
        r"^##\s+(?:Prerequisites|Requirements|Dependencies)\s*\n(.*?)(?=^##\s|\Z)",
        text, re.M | re.S | re.I)
    if requirements:
        values["prerequisites"] = requirements[1].strip()[:4000]
        values["prerequisitesTruncated"] = len(requirements[1].strip()) > 4000
    return values


def inventory(source, archive):
    source = source.resolve(strict=True)
    assets = {}
    with tarfile.open(archive, "r:gz") as release:
        skill_members = [m for m in release.getmembers()
                         if m.isfile() and "/skills/" in m.name and m.name.endswith("/SKILL.md")]
        roots = {m.name.split("/skills/", 1)[0] for m in skill_members}
        if len(roots) != 1:
            raise ValueError("Expected exactly one release root with bundled skills")
        prefix = roots.pop() + "/"
        for member in release.getmembers():
            if not member.name.startswith(prefix):
                continue
            relative = PurePosixPath(member.name[len(prefix):])
            if relative.is_absolute() or ".." in relative.parts:
                raise ValueError(f"Unsafe archive path: {member.name}")
            license_file = relative.name.upper().startswith(("LICENSE", "COPYING"))
            if not (str(relative).startswith("skills/") or (license_file and relative.parent == PurePosixPath("."))):
                continue
            if member.issym() or member.islnk():
                raise ValueError(f"Linked resource is not inventoryable: {member.name}")
            if not member.isfile():
                continue
            # No archive extraction, tool imports, dependency installation, or credential reads.
            local = source.joinpath(*relative.parts)
            if local.is_symlink() or not local.resolve(strict=True).is_relative_to(source):
                raise ValueError(f"Resource escapes source root: {relative}")
            expected = release.extractfile(member).read()
            actual = local.read_bytes()
            if actual != expected:
                raise ValueError(f"Local asset differs from the release archive: {relative}")
            assets[str(relative)] = {"path": str(relative), "bytes": len(actual),
                                     "sha256": digest(actual), "licenseFile": license_file}

    license_paths = [PurePosixPath(p) for p, a in assets.items() if a["licenseFile"]]
    skill_paths = sorted(p for p in assets if p.endswith("/SKILL.md"))
    skills = []
    for path in skill_paths:
        directory = PurePosixPath(path).parent
        skill = {"path": path, **metadata((source / path).read_text())}
        skill["assets"] = [p for p in sorted(assets) if PurePosixPath(p).is_relative_to(directory)]
        skill["licenseFiles"] = [str(p) for p in license_paths if p.parent == directory]
        skill["ancestorLicenseFiles"] = [str(p) for p in license_paths
                                         if p.parent != directory and directory.is_relative_to(p.parent)]
        skills.append(skill)
    return {"schemaVersion": 1, "scope": "Hermes release-bundled resources; not an Assistant tool registry",
            "archiveSha256": digest(archive.read_bytes()), "archiveRoot": prefix.rstrip("/"),
            "skillCount": len(skills), "assetCount": len(assets),
            "skills": skills, "assets": [assets[p] for p in sorted(assets)]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", required=True, type=Path)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    result = inventory(args.source_root, args.archive)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({k: result[k] for k in ("archiveRoot", "archiveSha256", "skillCount", "assetCount")}))
