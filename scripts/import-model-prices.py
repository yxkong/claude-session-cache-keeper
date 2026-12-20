#!/usr/bin/env python3
"""Build the bundled USD/MTok catalogue from a pinned models.dev source archive.

Uses Python 3.11+ tomllib; never installs a runtime. No provider endpoints or
environment variables from the source catalogue are copied to the application.
"""
import argparse
import json
import math
import tarfile
import tomllib
from pathlib import Path


def prices(row, side):
    result = {}
    if "price" in row:
        result[side] = row["price"]
    if side == "input":
        cache = row.get("cache", {})
        cache = {**cache, **cache.get("explicit", {})}
        if "read" in cache:
            result["cacheRead"] = cache["read"]
        if "write" in cache:
            write = cache["write"]
            if isinstance(write, dict):
                if "5m" in write:
                    result["cacheWrite"] = write["5m"]
                if "1h" in write:
                    result["cacheWrite1h"] = write["1h"]
            else:
                result["cacheWrite"] = write
    return {key: value for key, value in result.items()
            if type(value) in (int, float) and math.isfinite(value) and value >= 0}


def generate(archive, revision):
    models, providers = [], {}
    with tarfile.open(archive) as source:
        files = source.getmembers()
        for member in files:
            if "/providers/" in member.name and member.name.endswith("/provider.toml"):
                provider = member.name.split("/providers/", 1)[1].split("/", 1)[0]
                providers[provider] = tomllib.loads(source.extractfile(member).read().decode()).get("name", provider)
        for member in files:
            if "/providers/" not in member.name or "/models/" not in member.name or not member.name.endswith(".toml"):
                continue
            relative = member.name.split("/providers/", 1)[1]
            provider, model = relative.split("/models/", 1)
            model = model[:-5]
            data = tomllib.loads(source.extractfile(member).read().decode())
            cost = data.get("cost", {})
            text = cost.get("text", {})
            if not text or any(row.get("unit", "token") != "token" for row in text.values() if isinstance(row, dict)):
                continue
            rates = {**prices(text.get("input", {}), "input"), **prices(text.get("output", {}), "output")}
            if not rates:
                continue
            changes, conditional = {}, bool(cost.get("multipliers"))
            for side in ("input", "output"):
                for override in text.get(side, {}).get("overrides", []):
                    when = override.get("when", {})
                    context = when.get("context", {})
                    key = "gt" if "gt" in context else "gte" if "gte" in context else None
                    size = context.get(key) if key else None
                    if set(when) != {"context"} or len(context) != 1 or type(size) != int or size < 0:
                        conditional = True
                        continue
                    threshold = size if key == "gt" else max(0, size - 1)
                    changes.setdefault(threshold, {}).update(prices(override, side))
            tiers, running = [], dict(rates)
            for threshold, change in sorted(changes.items()):
                running = {**running, **change}
                tiers.append({"aboveTokens": threshold, "rates": dict(running)})
            models.append({"key": provider + "/" + model, "providerId": provider,
                           "providerName": providers.get(provider, provider), "modelId": model,
                           "name": data.get("name", model), "rates": rates,
                           "tiers": tiers, "conditional": conditional})
    return {"schema": 1, "source": "models.dev", "revision": revision,
            "models": sorted(models, key=lambda row: row["key"])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--output", type=Path, default=Path("app/core/model-prices.json"))
    args = parser.parse_args()
    catalogue = generate(args.archive, args.revision)
    assert catalogue["models"], "No token pricing in source archive"
    args.output.write_text(json.dumps(catalogue, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(json.dumps({"models": len(catalogue["models"]), "bytes": args.output.stat().st_size,
                      "revision": args.revision}))
