import json
import os
from pathlib import Path
import subprocess


COMPONENTS = ("mod", "backend", "web", "desktop")
CHECKS = (*COMPONENTS, "postgres")
FULL_BUILD_FILES = {
    ".dockerignore", ".gitattributes", "Dockerfile", "LICENSE",
    "Start-MediaChat.cmd", "Start-MediaChat.ps1", "compose.yaml", "compose.proxy.yaml",
    "ops/build-images.ps1", "ops/ci-docker.ps1", "ops/ci-windows.ps1",
    "ops/package_windows.py", "ops/publish-images.ps1", "ops/release_assets.py",
    "ops/sign-release.ps1", "ops/verify-compose.ps1",
}
DATABASE_INFRASTRUCTURE = {
    "Dockerfile", "compose.yaml", "ops/backup.py", "ops/test_backup.py",
    "ops/ci-docker.ps1", "ops/verify-compose.ps1",
}
DATABASE_INDEPENDENT_BACKEND_FILES = {
    "backend/avif-frames.ts", "backend/avif-video.ts", "backend/install-update.ts",
    "backend/microsoft.ts", "backend/pack-paths.ts", "backend/pack-presentation.ts",
    "backend/pack-zip.ts", "backend/updater.ts",
}


def affects_postgres(path):
    if path in DATABASE_INFRASTRUCTURE or path.startswith((".github/", "backend/postgres")):
        return True
    if path in {"backend/pg-network.integration.test.ts", "backend/fixtures/http-test-service.ts"}:
        return True
    # Most backend modules contain SQL or participate in database-backed routes.
    return (path.startswith("backend/")
            and path.endswith((".ts", ".js", ".sql", ".json", ".lock"))
            and not path.endswith(".test.ts")
            and path not in DATABASE_INDEPENDENT_BACKEND_FILES)


def select_components(paths):
    selected = set()
    for path in paths:
        if affects_postgres(path):
            selected.add("postgres")
        if path in FULL_BUILD_FILES or path.startswith((".github/", "ops/proxy/")):
            selected.update(COMPONENTS)
        if path.startswith(("src/", "gradle/", "ops/server/")) or path in {
            "build.gradle", "settings.gradle", "gradle.properties",
            "gradlew", "gradlew.bat", "ops/package_server.py", "update-mod.ps1",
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


def components_for_event(event_name, ref, head, event):
    if event_name == "workflow_dispatch":
        inputs = event.get("inputs") or {}
        return {name for name in CHECKS if inputs.get(name) in (True, "true")} or set(CHECKS)
    if ref.startswith("refs/tags/"):
        return set(CHECKS)
    if event_name == "pull_request":
        # HEAD is the tested merge commit for pull_request workflows.
        return select_components(changed_paths(event["pull_request"]["base"]["sha"], head))
    if event.get("deleted"):
        return set()
    base = event.get("before")
    if not base or not base.strip("0"):
        default_branch = event.get("repository", {}).get("default_branch")
        if not default_branch:
            return set(CHECKS)
        result = subprocess.run(
            ["git", "merge-base", "refs/remotes/origin/" + default_branch, head],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        base = result.stdout.strip()
        if result.returncode or base == head:
            return set(CHECKS)
    try:
        return select_components(changed_paths(base, head))
    except subprocess.CalledProcessError:
        # Old push tips can be unreachable after a force push.
        return set(CHECKS)


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    selected = components_for_event(
        os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], os.environ["GITHUB_SHA"],
        event,
    )
    outputs = {name: name in selected for name in CHECKS}
    outputs["full"] = all(outputs[name] for name in COMPONENTS)
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        for name, enabled in outputs.items():
            print(f"{name}={str(enabled).lower()}", file=output)
    print("Selected jobs: " + (", ".join(name for name in CHECKS if name in selected) or "none"))
