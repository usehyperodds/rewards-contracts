# Reproduce the November 30 archive check

This is a historical validation example for `hl-node-fills-v1`, not a reward settlement. The permanent reward lock is not active. The candidate [version 2 rules](../../deployments/reward-rules-v2.md) require a new relay commitment before production use; publication does not change the existing contracts.

The check decoded 26 original Hyperliquid node archive objects: 1,352,521,136 compressed bytes and 6,496,767,908 decoded bytes. The exact UTC day contains 1,218,060 consecutive blocks and 13,333,844 participant fills. No primary-builder fill belongs to the Hyperodds builder in this day. That zero follows from scanning the complete range, not from treating a missing CSV as an empty result.

The checker includes empty blocks and neighboring writer-hour partitions, validates timestamp boundary witnesses, and preserves each primary-builder participant event in block/event order. Sub-builder fee recipients do not receive additional trading notional. Public CSV controls matched the available prefixes but omitted later fills on this day; a successful CSV download alone is therefore insufficient coverage evidence. This review is internal validation, not an independent security audit.

## Replay the retained bytes

Install Bun and the `lz4` executable. From a checkout of this release's exact tag or commit:

```sh
bun install --frozen-lockfile
mkdir -p archive-replay
curl --fail --location --output archive-replay/manifest.json \
  https://github.com/usehyperodds/rewards-contracts/releases/download/builder-archive-validation-2026-11-30/manifest.json
curl --fail --location --output archive-replay/SHA256SUMS \
  https://github.com/usehyperodds/rewards-contracts/releases/download/builder-archive-validation-2026-11-30/SHA256SUMS
python3 - <<'PYTHON'
import json
from pathlib import Path
from urllib.request import urlretrieve
folder = Path('archive-replay')
manifest = json.loads((folder / 'manifest.json').read_text())
base = 'https://github.com/usehyperodds/rewards-contracts/releases/download/builder-archive-validation-2026-11-30/'
for source in manifest['sources']:
    urlretrieve(base + source['file'], folder / source['file'])
PYTHON
(cd archive-replay && shasum -a 256 -c SHA256SUMS)
bun scripts/builder-archive.ts --manifest archive-replay/manifest.json > archive-replay/report.json
shasum -a 256 archive-replay/report.json
```

The report hash must be `98092c598e425ffac47a0328164eeb7cab4114e78e63bc5e602527f67407cb79`. The report is canonical JSON with no trailing newline. The checker hashes the actual compressed bytes fed to LZ4, verifies full decoding and the exact day coverage, and emits no report on a validation failure. The [manifest](manifest.json), [expected report](0x98092c598e425ffac47a0328164eeb7cab4114e78e63bc5e602527f67407cb79.json), and [scope](verification.json) are committed with the verifier. `SHA256SUMS` covers the raw files and manifest; other release evidence has its own GitHub asset digest and release attestation.

For independent source comparison, retrieve each manifest key from `s3://hl-mainnet-node-data` in `ap-northeast-1` using your own authorized AWS account and `--request-payer requester`, then compare its byte length and SHA-256. AWS authentication and transfer charges apply. The official archive remains an external source dependency. A GitHub mirror or a matching operator-published hash does not establish its authenticity.

The immutable release protects attached bytes and the tag from modification. Release notes remain editable, and release hosting is an availability dependency. Retain the source files through any associated UMA challenge or dispute. This example does not replace the required seven-day manifest, current chain/input evidence, boost certification or active challenge coverage for a real settlement.

## Verify weekly evidence and trading boosts

`tools/builder-evidence.ts` provides the same pure domain, seven-day manifest and shared-object consistency checks used by the service. It checks ordered day references, identical metadata for shared raw objects, consecutive writer hours and block ranges, and unique selected event positions. It does not retrieve or authenticate official source bytes.

`tools/builder-volume.ts` preserves the pinned Number products, canonical sequential sum and final weekly rounding. Its conservative certificate proves that all permitted orderings select the same existing trading boost. An inconclusive result stops settlement; it does not authorize a favorable boost. No financial thresholds, weights, ceilings or allocation formulas change.

```sh
bun test test/builder-archive.test.ts test/builder-evidence.test.ts test/builder-volume.test.ts
```
