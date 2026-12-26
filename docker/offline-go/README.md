# Offline Go build inputs

The default `offline-go` stage is empty. To build from local inputs, prepare a
proxy with `python3 scripts/ci/prepare-offline-go.py CACHE_DOWNLOAD OUTPUT`,
then pass
`--build-context offline-go=OUTPUT --build-arg OFFLINE_GO=1 --network none`. Use
a tracked-file build context, and preflight the pinned base images locally.

The preparation manifest records bytes, not trust. Each consuming shipping stage
uses a fresh module cache: Go checks downloaded zip/mod hashes against tracked
go.sum, or verifies cached checksum-log signatures and Merkle proofs. Extracted
host modules and .ziphash files are never admitted. Missing records fail against
loopback with no remote fallback; checksum verification stays on. The pinned Go
toolchain cannot auto-upgrade. Default online builds are unchanged.
