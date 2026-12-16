"""Load private Home Assistant app options, or retain the Docker Compose environment."""

import json
import os
from pathlib import Path

import uvicorn


def configure(path: Path) -> None:
    """Read Supervisor options without printing credentials."""
    if not path.is_file():
        return
    options = json.loads(path.read_text())
    for field in (
        "search_token",
        "retention_days",
        "cloudflare_free_plan",
        "cloudflare_account_id",
        "cloudflare_api_token",
        "cloudflare_daily_limit",
    ):
        if field in options:
            name = field.replace("cloudflare_", "cf_").upper()
            os.environ["STAMINA_" + name] = str(options[field])


if __name__ == "__main__":
    configure(Path("/data/options.json"))
    if os.getuid() == 0:
        # Supervisor mounts /data as root. Keep the model process unprivileged.
        folder = Path("/data/index")
        folder.mkdir(exist_ok=True, mode=0o700)
        os.chown(folder, 10001, 10001)
        os.environ["STAMINA_DATA_DIR"] = str(folder)
        os.setgroups([])
        os.setgid(10001)
        os.setuid(10001)
    uvicorn.run(
        "search_service.server:create_app",
        factory=True,
        host="0.0.0.0",
        port=8099,
        limit_concurrency=12,
        access_log=False,
    )
