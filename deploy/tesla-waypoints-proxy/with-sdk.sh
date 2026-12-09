#!/bin/sh
# Build or test against the pinned, checksum-verified Tesla module plus the local hooks.
set -eu
cd "$(dirname "$0")"
sdk_version=v0.4.2-0.20260423100927-281b3a70caae
go mod download
go mod verify
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cp -R "$(go env GOMODCACHE)/github.com/matthieu6010/vehicle-command@$sdk_version" "$scratch/sdk"
chmod -R u+w "$scratch/sdk"
git -C "$scratch/sdk" apply --no-index --unidiff-zero < sdk-observer.patch
cp go.mod go.sum "$scratch/"
go mod edit -modfile="$scratch/go.mod" -replace="github.com/teslamotors/vehicle-command=$scratch/sdk"
command=$1
shift
go "$command" -mod=readonly -modfile="$scratch/go.mod" "$@"
