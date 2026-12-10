#!/usr/bin/env python3
"""Writes the Kaptra testnet entry for github.com/cosmos/chain-registry.

Output: chain-registry/testnets/kaptratestnet/{chain.json,assetlist.json,images/}
Copy that folder into a fork of cosmos/chain-registry and open a pull request
(see docs/publishing.md). Values come from web/site.json, like the site's own
/chain.json, so both stay in sync.

    python3 web/chain_registry.py
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build  # noqa: E402

NAME = "kaptratestnet"
OUT = build.ROOT.parent / "chain-registry" / "testnets" / NAME
RAW = f"https://raw.githubusercontent.com/cosmos/chain-registry/master/testnets/{NAME}/images/kaptra"
LOGO = {"png": RAW + ".png", "svg": RAW + ".svg"}
IMAGE = {**LOGO, "theme": {"circle": False}}


def chain():
    c = build.chain_json()
    out = {"$schema": "../../chain.schema.json", "chain_name": NAME, "status": "live", "network_type": "testnet",
           "pretty_name": c["pretty_name"], "chain_type": "cosmos"}
    for k, v in c.items():
        if k not in out and k not in ("$schema", "explorers"):  # no public explorer yet
            out[k] = v
    out["logo_URIs"] = LOGO
    out["images"] = [IMAGE]
    return out


def assets():
    a = build.asset_list()
    a["$schema"] = "../../assetlist.schema.json"
    for asset in a["assets"]:
        asset["logo_URIs"] = LOGO
        asset["images"] = [IMAGE]
    return a


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in (("chain.json", chain()), ("assetlist.json", assets())):
        (OUT / name).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("wrote", OUT)


if __name__ == "__main__":
    main()
