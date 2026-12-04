"""Assemble only the expected, independently named release artefacts."""
from email.parser import BytesParser
import hashlib
import json
from pathlib import Path
import re
import shutil
import tarfile
import zipfile

if not __debug__:
    raise RuntimeError("Release validation requires assertions enabled")


def assemble(source, output):
    binaries = {"sealbot-macos-arm64", "sealbot-macos-x64", "sealbot-linux-x64", "sealbot-windows-x64.exe"}
    expected = binaries | {"sealed-source", "python-sdk"}
    assert {p.name for p in source.iterdir()} == expected, "Unexpected artefact inventory"
    assets = []
    for name in sorted(expected):
        directory = source / name
        assert directory.is_dir() and not directory.is_symlink()
        files = list(directory.iterdir())
        assert all(p.is_file() and not p.is_symlink() for p in files), "Expected regular asset files"
        if name in binaries:
            assert {p.name for p in files} == {name}
            assert files[0].stat().st_size > 0
        elif name == "sealed-source":
            assert len(files) == 2
            archives = [p for p in files if re.fullmatch(r"letsseal-source-[0-9A-Za-z.+-]+\.tar\.gz", p.name)]
            assert len(archives) == 1
            archive = archives[0]
            manifest = json.loads((directory / "sealbot-manifest.json").read_bytes())
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            assert manifest["mode"] == "anchor" and manifest["app"] == "https://app.letsseal.org"
            result, = manifest["results"]
            assert result["ok"] is True
            assert result == {"file": "dist/" + archive.name, "sha256": digest,
                              "proof": "/d/" + digest, "state": result["state"], "ok": True}
            assert result["state"] in ("pending", "confirmed")
        else:
            assert len(files) == 2
            wheel, = [p for p in files if p.suffix == ".whl"]
            match = re.fullmatch(r"letsseal-([0-9A-Za-z.!+_-]+)-py3-none-any\.whl", wheel.name)
            assert match, "Unexpected Python wheel filename"
            version = match[1]
            sdist = directory / ("letsseal-" + version + ".tar.gz")
            assert sdist in files
            with zipfile.ZipFile(wheel) as package:
                assert len(package.namelist()) == len(set(package.namelist()))
                wheel_metadata = package.read("letsseal-" + version + ".dist-info/METADATA")
            with tarfile.open(sdist) as package:
                assert len(package.getnames()) == len(set(package.getnames()))
                member = package.getmember("letsseal-" + version + "/PKG-INFO")
                assert member.isfile() and member.size < 1024 * 1024
                source_metadata = package.extractfile(member).read()
            for raw in (wheel_metadata, source_metadata):
                metadata = BytesParser().parsebytes(raw)
                assert metadata.get_all("Name") == ["letsseal"]
                assert metadata.get_all("Version") == [version]
        assets.extend(files)
    assert len({p.name for p in assets}) == len(assets), "Asset names collide"
    output.mkdir()
    checksums = []
    for asset in sorted(assets, key=lambda p: p.name):
        target = output / asset.name
        shutil.copyfile(asset, target)
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        assert digest == hashlib.sha256(asset.read_bytes()).hexdigest()
        checksums.append(digest + "  " + asset.name + "\n")
    (output / "SHA256SUMS").write_text("".join(checksums))


if __name__ == "__main__":
    assemble(Path("artifacts"), Path("dist"))
