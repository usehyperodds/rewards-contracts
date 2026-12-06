#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
forge build >/dev/null
mkdir -p artifacts
python3 -I - <<'PY'
import json
from pathlib import Path

contracts = {}
sources = {}
for name in (
    "RewardsGuard", "RewardsForwarder", "RewardsVault", "QuorumRewardVerifier", "CreRewardRelay", "CcipRewardVerifier",
    "RewardInputLog", "OptimisticRewardRelay"
):
    artifact = json.loads(Path(f"out/{name}.sol/{name}.json").read_text())
    names = {}

    def walk(node):
        if isinstance(node, dict):
            if node.get("nodeType") == "VariableDeclaration" and node.get("mutability") == "immutable":
                names[str(node["id"])] = node["name"]
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(artifact["ast"])
    references = artifact["deployedBytecode"].get("immutableReferences", {})
    contracts[name] = {
        "abi": artifact["abi"],
        "bytecode": artifact["bytecode"]["object"],
        "deployedBytecode": artifact["deployedBytecode"]["object"],
        "immutables": {names[key]: references[key] for key in sorted(references, key=lambda key: names[key])},
    }
    path = f"src/{name}.sol"
    sources[path] = {"content": Path(path).read_text()}

for name in ("RewardMessage", "CcipMessage"):
    path = f"src/{name}.sol"
    sources[path] = {"content": Path(path).read_text()}

settings = {
    "optimizer": {"enabled": True, "runs": 200},
    "evmVersion": "cancun",
    "metadata": {"bytecodeHash": "none"},
    "outputSelection": {"*": {"*": ["abi", "evm.bytecode", "evm.deployedBytecode"]}},
}
outputs = {
    "rewards.json": {"solc": "0.8.36", "contracts": contracts},
    "rewards-standard-input.json": {"language": "Solidity", "sources": sources, "settings": settings},
}
for name, data in outputs.items():
    Path(f"artifacts/{name}").write_text(json.dumps(data, indent=2) + "\n")
PY
