#!/usr/bin/env bash
# Generates Go code from proto/ into x/*/types.
# Needs: go, buf (go install github.com/bufbuild/buf/cmd/buf@v1.47.2)
#        protoc-gen-gocosmos (go install github.com/cosmos/gogoproto/protoc-gen-gocosmos@v1.7.0)
#        protoc-gen-grpc-gateway (go install github.com/grpc-ecosystem/grpc-gateway/protoc-gen-grpc-gateway@v1.16.0)
# Third-party .proto files are taken from the Go module cache, so no network
# access to buf.build is required.
set -euo pipefail
cd "$(dirname "$0")/.."

modpath() { go list -m -f '{{.Dir}}' "$1"; }
go mod download github.com/cosmos/cosmos-sdk github.com/cosmos/gogoproto github.com/cosmos/cosmos-proto github.com/grpc-ecosystem/grpc-gateway

DEPS="$(mktemp -d)"
trap 'rm -rf "$DEPS"' EXIT
mkdir -p "$DEPS/gogoproto" "$DEPS/cosmos_proto" "$DEPS/cosmos/msg/v1" "$DEPS/amino" \
  "$DEPS/cosmos/base/v1beta1" "$DEPS/google/api"
cp "$(modpath github.com/cosmos/gogoproto)/gogoproto/gogo.proto" "$DEPS/gogoproto/"
cp "$(modpath github.com/cosmos/cosmos-proto)/proto/cosmos_proto/cosmos.proto" "$DEPS/cosmos_proto/"
cp "$(modpath github.com/cosmos/cosmos-sdk)/proto/cosmos/msg/v1/msg.proto" "$DEPS/cosmos/msg/v1/"
cp "$(modpath github.com/cosmos/cosmos-sdk)/proto/amino/amino.proto" "$DEPS/amino/"
cp "$(modpath github.com/cosmos/cosmos-sdk)/proto/cosmos/base/v1beta1/coin.proto" "$DEPS/cosmos/base/v1beta1/"
cp "$(modpath github.com/grpc-ecosystem/grpc-gateway)/third_party/googleapis/google/api/"{annotations,http}.proto "$DEPS/google/api/"
chmod -R u+w "$DEPS"

OUT="$(mktemp -d)"
mkdir -p "$OUT/ws"
cp -r proto "$OUT/ws/proto"
cp -r "$DEPS" "$OUT/ws/deps"
cat > "$OUT/ws/buf.yaml" <<YAML
version: v2
modules:
  - path: proto
  - path: deps
YAML
cat > "$OUT/ws/buf.gen.yaml" <<YAML
version: v2
plugins:
  - local: protoc-gen-gocosmos
    out: gen
    opt: plugins=grpc,Mgoogle/protobuf/any.proto=github.com/cosmos/gogoproto/types/any
  - local: protoc-gen-grpc-gateway
    out: gen
    opt: logtostderr=true,allow_colon_final_segments=true
YAML
(cd "$OUT/ws" && buf generate --template buf.gen.yaml --path proto/kaptra)
OUT="$OUT/ws"
cp -r "$OUT/gen/github.com/kaptra-xyz/kaptra/"* ./
rm -rf "$OUT"
echo "proto generation done"
