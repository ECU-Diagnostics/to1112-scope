#!/bin/sh
# Build the static ARMv5 soft-float binary. Run ON THE PC (toolchain lives in ~/.rustup-arm).
#   ./build.sh            -> target/armv5te-unknown-linux-musleabi/release/tmcd  (copied to dist/tmcd-armv5)
set -e
cd "$(dirname "$0")"
export RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup-arm} CARGO_HOME=${CARGO_HOME:-$HOME/.cargo-arm}
export PATH=$CARGO_HOME/bin:$PATH
export CARGO_TARGET_ARMV5TE_UNKNOWN_LINUX_MUSLEABI_LINKER=rust-lld
export RUSTFLAGS="-C linker-flavor=ld.lld -C link-self-contained=yes -C target-cpu=arm926ej-s"
cargo build --release --target armv5te-unknown-linux-musleabi "$@"
mkdir -p dist
cp target/armv5te-unknown-linux-musleabi/release/tmcd dist/tmcd-armv5
ls -l dist/tmcd-armv5
file dist/tmcd-armv5 2>/dev/null || true
