"""Assemble a hosted image on Windows using the verified pilot's Linux runtime."""

import gzip
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime


PILOT_REVISION = "65acb24349abe3ef38da53cf7203731724c40e1a"
PILOT_SHA256 = "64ca0991a11d07fb0bebe2805eb0caceeb7c95257810a99df8837803f126ac15"
BUILD_INPUTS = [
    "deployment/hosted/Dockerfile", ".dockerignore",
    "tsconfig.json", "vite.config.ts",
]
NPM_BUILD_FIELDS = [
    "name", "type", "workspaces", "dependencies", "devDependencies",
    "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "overrides",
    "bundleDependencies", "bundledDependencies", "engines", "devEngines", "os",
    "cpu", "libc", "packageManager", "config", "gypfile",
]
NPM_BUILD_SCRIPTS = [
    "preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare",
    "postprepare", "predependencies", "dependencies", "postdependencies",
    "prebuild", "build", "postbuild",
]


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def compatible_lock(previous, current, version):
    # Only the application release labels can change without rebuilding Linux dependencies.
    if current.get("version") != version or current["packages"][""].get("version") != version:
        return False
    previous["version"] = version
    previous["packages"][""]["version"] = version
    return current == previous


def require_compatible_runtime(prior):
    if file_hash(prior) != PILOT_SHA256:
        raise ValueError("Expected the original Stockbridge 0.2.0-65acb24 Linux AMD64 archive.")
    same_inputs = subprocess.run(["git", "diff", "--quiet", PILOT_REVISION, "--", *BUILD_INPUTS])
    package = json.loads(Path("package.json").read_bytes())
    original = json.loads(subprocess.check_output(["git", "show", f"{PILOT_REVISION}:package.json"]))
    fields_changed = any(package.get(k) != original.get(k) for k in NPM_BUILD_FIELDS)
    scripts_changed = any(
        package["scripts"].get(k) != original["scripts"].get(k) for k in NPM_BUILD_SCRIPTS
    )
    original_lock = json.loads(subprocess.check_output(["git", "show", f"{PILOT_REVISION}:package-lock.json"]))
    lock = json.loads(Path("package-lock.json").read_bytes())
    lock_changed = not compatible_lock(original_lock, lock, package["version"])
    if same_inputs.returncode or fields_changed or scripts_changed or lock_changed:
        raise ValueError("Build inputs or dependencies changed. Export a fresh runtime with Docker Buildx.")


def runtime_files(dist):
    files = {
        "app/package.json": Path("package.json"),
        "app/package-lock.json": Path("package-lock.json"),
        "app/scripts/hosted-user.mjs": Path("scripts/hosted-user.mjs"),
        "app/scripts/restore-pilot.mjs": Path("scripts/restore-pilot.mjs"),
        "app/connector.zip": Path("releases/Stockbridge-Connector.zip"),
    }
    for asset in dist.rglob("*"):
        relative = asset.relative_to(dist)
        if asset.is_file() and relative.parts[0] != "tests":
            files["app/dist/" + relative.as_posix()] = asset
    if "app/dist/web/index.html" not in files:
        raise ValueError("Dashboard build did not produce dist/web/index.html.")
    return files


def write_entry(archive, name, timestamp, source=None, size=0):
    info = tarfile.TarInfo(name)
    info.mtime = timestamp
    if source is None:
        info.type, info.mode = tarfile.DIRTYPE, 0o755
    else:
        info.size, info.mode = size, 0o644
    archive.addfile(info, source)


def read_blob(archive, descriptor):
    digest = descriptor["digest"].removeprefix("sha256:")
    return archive.extractfile("blobs/sha256/" + digest)


def add_json(archive, document, media_type, timestamp):
    data = json.dumps(document, separators=(",", ":")).encode()
    digest = hashlib.sha256(data).hexdigest()
    write_entry(archive, "blobs/sha256/" + digest, timestamp, io.BytesIO(data), len(data))
    return {"mediaType": media_type, "size": len(data), "digest": "sha256:" + digest}


def replace_application(prior_blob, folder, timestamp, dist):
    raw = folder / "application.tar"
    compressed = folder / "application.tar.gz"
    files = runtime_files(dist)
    with tarfile.open(fileobj=prior_blob, mode="r|gz") as old, tarfile.open(raw, "w") as layer:
        # The verified pilot puts ownership of /workspace and Linux dependency
        # symlinks in its final layer. Keep only those entries from that layer.
        for entry in old:
            if entry.name in {"workspace", "app/node_modules"} or entry.name.startswith("app/node_modules/"):
                layer.addfile(entry, old.extractfile(entry) if entry.isfile() else None)
        parents = {parent.as_posix() for name in files for parent in Path(name).parents}
        for name in sorted(parents - {"."}):
            write_entry(layer, name, timestamp)
        for name, path in sorted(files.items()):
            with path.open("rb") as src:
                write_entry(layer, name, timestamp, src, path.stat().st_size)
    with raw.open("rb") as src, compressed.open("wb") as dst:
        with gzip.GzipFile(filename="", mode="wb", fileobj=dst, mtime=timestamp) as zipped:
            shutil.copyfileobj(src, zipped)
    return compressed, "sha256:" + file_hash(raw)


def export(prior, target, metadata, dist):
    timestamp = int(datetime.fromisoformat(metadata["created"]).timestamp())
    with tarfile.open(prior) as base, tarfile.open(target, "x") as result:
        layout = base.getmember("oci-layout")
        result.addfile(layout, base.extractfile(layout))
        index = json.load(base.extractfile("index.json"))
        reference = index["manifests"][0]
        manifest = json.load(read_blob(base, reference))
        config = json.load(read_blob(base, manifest["config"]))
        with tempfile.TemporaryDirectory(dir=target.parent) as temporary:
            app, diff_id = replace_application(read_blob(base, manifest["layers"][-1]), Path(temporary), timestamp, dist)
            for original in manifest["layers"][:-1]:
                name = "blobs/sha256/" + original["digest"].removeprefix("sha256:")
                result.addfile(base.getmember(name), base.extractfile(name))
            digest = file_hash(app)
            with app.open("rb") as src:
                write_entry(result, "blobs/sha256/" + digest, timestamp, src, app.stat().st_size)
            manifest["layers"][-1].update(digest="sha256:" + digest, size=app.stat().st_size)
        config["rootfs"]["diff_ids"][-1] = diff_id
        config["created"] = metadata["created"]
        config["history"][-1] = {"created": metadata["created"], "created_by": metadata["tag"]}
        labels = config["config"].setdefault("Labels", {})
        for key in ("created", "revision", "version"):
            labels["org.opencontainers.image." + key] = metadata[key]
        manifest["config"] = add_json(result, config, manifest["config"]["mediaType"], timestamp)
        reference.update(add_json(result, manifest, reference["mediaType"], timestamp))
        reference["annotations"]["org.opencontainers.image.ref.name"] = metadata["tag"]
        data = json.dumps(index, separators=(",", ":")).encode()
        write_entry(result, "index.json", timestamp, io.BytesIO(data), len(data))


if __name__ == "__main__":
    prior, target, metadata, node, npm = sys.argv[1:]
    require_compatible_runtime(Path(prior))
    with tempfile.TemporaryDirectory(dir=Path(target).parent) as build:
        # Run the pinned npm build commands into a fresh directory. This also
        # captures compiler-emitted resources and excludes stale local outputs.
        dist = Path(build).resolve() / "dist"
        npm_exec = [node, npm, "exec", "--offline", "--"]
        subprocess.run([*npm_exec, "tsc", "-p", "tsconfig.json", "--outDir", str(dist)], check=True)
        subprocess.run([*npm_exec, "vite", "build", "--outDir", str(dist / "web")], check=True)
        subprocess.run([node, npm, "run", "package:connector"], check=True)
        export(Path(prior), Path(target), json.loads(metadata), dist)
