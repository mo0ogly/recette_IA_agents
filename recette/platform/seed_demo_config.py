"""One-shot bootstrap: seed the demo corpus into a fresh config store.

Invoked as ``python -m recette.platform.seed_demo_config`` by the
``platform-init`` compose service (docker-compose.yml), before the api
service starts. Idempotent (see ConfigStore.seed_if_empty): a config store
that already has any agent/backend/server is left untouched.
"""

from __future__ import annotations

from ..api.config_store import ConfigStore, packaged_seed_config_path


def main() -> None:
    store = ConfigStore()
    seed_path = packaged_seed_config_path()
    if not seed_path.exists():
        print(f"seed_demo_config: no seed corpus at {seed_path}, skipping")
        return
    seeded = store.seed_if_empty(seed_path)
    if seeded:
        print(f"seed_demo_config: seeded {store.path} from {seed_path}")
    else:
        print(f"seed_demo_config: {store.path} already has data, skipped")


if __name__ == "__main__":
    main()
