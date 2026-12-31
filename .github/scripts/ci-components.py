import json
import os
from pathlib import Path
import subprocess


COMPONENTS = ("mod", "backend", "web", "desktop")
FULL_BUILD_FILES = {
    ".dockerignore", ".gitattributes", "Dockerfile", "LICENSE",
    "Start-MediaChat.cmd", "Start-MediaChat.ps1", "compose.yaml", "compose.proxy.yaml",
    "ops/build-images.ps1", "ops/ci-docker.ps1", "ops/ci-windows.ps1",
    "ops/package_windows.py", "ops/publish-images.ps1", "ops/release_assets.py",
    "ops/sign-release.ps1", "ops/verify-compose.ps1",
}


def select_components(paths):
    selected = set()
    for path in paths:
        if path in FULL_BUILD_FILES or path.startswith((".github/", "ops/proxy/")):
            return set(COMPONENTS)
        if path.startswith(("src/", "gradle/", "ops/server/")) or path in {
            "build.gradle", "settings.gradle", "gradle.properties",
            "gradlew", "gradlew.bat", "ops/package_server.py",
        }:
            selected.add("mod")
        if path.startswith("backend/") or path in {"ops/backup.py", "ops/test_backup.py"}:
            selected.add("backend")
        if path.startswith("web/"):
            selected.add("web")
        if path.startswith("desktop/") or path == "ops/ReleaseBundle.cs":
            selected.add("desktop")
        if path == "desktop/version.txt":
            selected.update(("mod", "backend"))
        if path == "desktop/updater-public.json":
            selected.add("backend")
    return selected


def changed_paths(base, head):
    # Disabling rename detection includes both sides of moves between components.
    result = subprocess.check_output(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, head, "--"]
    )
    return os.fsdecode(result).split("\0")


def components_for_event(event_name, ref, head, event, requested):
    if event_name == "workflow_dispatch":
        return {name for name in COMPONENTS if name in requested} or set(COMPONENTS)
    if ref.startswith("refs/tags/"):
        return set(COMPONENTS)
    if event_name == "pull_request":
        # HEAD is the tested merge commit for pull_request workflows.
        return select_components(changed_paths(event["pull_request"]["base"]["sha"], head))
    if event.get("deleted"):
        return set()
    base = event.get("before")
    if not base or not base.strip("0"):
        default_branch = event.get("repository", {}).get("default_branch")
        if not default_branch:
            return set(COMPONENTS)
        result = subprocess.run(
            ["git", "merge-base", "refs/remotes/origin/" + default_branch, head],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        base = result.stdout.strip()
        if result.returncode or base == head:
            return set(COMPONENTS)
    try:
        return select_components(changed_paths(base, head))
    except subprocess.CalledProcessError:
        # Old push tips can be unreachable after a force push.
        return set(COMPONENTS)


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    selected = components_for_event(
        os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], os.environ["GITHUB_SHA"],
        event, os.environ.get("CI_REQUESTED_COMPONENTS", "").split(),
    )
    outputs = {name: name in selected for name in COMPONENTS}
    outputs["full"] = all(outputs.values())
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        for name, enabled in outputs.items():
            print(f"{name}={str(enabled).lower()}", file=output)
    print("Selected components: " + (", ".join(name for name in COMPONENTS if name in selected) or "none"))
