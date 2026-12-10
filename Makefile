BINARY := kaptrad
VERSION := $(shell git describe --tags --always 2>/dev/null || echo dev)
# Height from which only post-quantum (ML-DSA) signers are accepted; 0 = off.
PQ_ONLY_HEIGHT ?= 0
LDFLAGS := -X github.com/cosmos/cosmos-sdk/version.Name=kaptra \
           -X github.com/cosmos/cosmos-sdk/version.AppName=$(BINARY) \
           -X github.com/cosmos/cosmos-sdk/version.Version=$(VERSION) \
           -X github.com/kaptra-xyz/kaptra/app.PQOnlyHeight=$(PQ_ONLY_HEIGHT)

.PHONY: build install test proto-gen single localnet-start localnet-stop localnet-status demo clean

build:
	go build -ldflags '$(LDFLAGS)' -o build/$(BINARY) ./cmd/kaptrad

install:
	go install -ldflags '$(LDFLAGS)' ./cmd/kaptrad

test:
	go test ./...

proto-gen:
	./scripts/protocgen.sh

single: install
	./scripts/single-node.sh

localnet-start: install
	./scripts/localnet.sh start 4

localnet-stop:
	./scripts/localnet.sh stop

localnet-status:
	./scripts/localnet.sh status

demo:
	./scripts/demo.sh

clean:
	rm -rf build
