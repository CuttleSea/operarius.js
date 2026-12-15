#!/usr/bin/env bash
# fetch-reference.sh — download, verify and build the reference material for
# the operarius.js test harness:
#   * libopus (float build): opus_demo + opus_compare
#   * the official RFC 6716 and RFC 8251 test vectors
#   * freely licensed test audio for the encoder gate (CC BY 3.0 film
#     soundtracks, see tools/reference.conf)
#   * the comparison drivers (tools/drivers/*.c) linked against that libopus:
#     drivers/ecdrv (range coder), drivers/pktdrv (packet layer),
#     drivers/celttables (CELT tables), drivers/celtdrv (CELT decoder),
#     drivers/silktables (SILK tables), drivers/opusdrv (the whole decoder)
#     and drivers/encdrv (the encoder, CELT-only)
#
# Usage: tools/fetch-reference.sh [reference-dir]
#   reference-dir defaults to $OPERARIUS_REF, else ./reference (git-ignored).
#
# Needs: bash, curl, sha256sum, tar, a C compiler and make.
# Every download is checked against the SHA-256 pinned in tools/reference.conf;
# the libopus tarball is also checked against xiph's published SHA256SUMS.txt.
# Each extracted test vector is checked against the SHA-1 list its RFC
# publishes (tools/vectors-rfc6716.sha1, tools/vectors-rfc8251.sha1).
# A mismatch stops the script. Re-running reuses verified downloads.
# Set OPERARIUS_JOBS to change the make job count (default 1).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
# shellcheck source=reference.conf
. "$here/reference.conf"

ref=${1:-${OPERARIUS_REF:-$repo/reference}}
jobs=${OPERARIUS_JOBS:-1}
mkdir -p "$ref/dl" "$ref/src" "$ref/build" "$ref/vectors"
ref=$(cd "$ref" && pwd)

fail() { echo "fetch-reference: $*" >&2; exit 1; }

# fetch <url> <file> <sha256>
fetch() {
  local url=$1 out=$2 want=$3
  if [ -f "$out" ] && [ "$(sha256sum "$out" | cut -d' ' -f1)" = "$want" ]; then
    echo "ok (cached)  $(basename "$out")"
    return
  fi
  curl -fsSL --retry 3 -o "$out.part" "$url"
  local got
  got=$(sha256sum "$out.part" | cut -d' ' -f1)
  [ "$got" = "$want" ] || { rm -f "$out.part"; fail "SHA-256 mismatch for $url: got $got, want $want"; }
  mv "$out.part" "$out"
  echo "ok           $(basename "$out")  sha256=$got"
}

# --- libopus --------------------------------------------------------------
tarball=$ref/dl/opus-$OPUS_VERSION.tar.gz
fetch "$OPUS_URL" "$tarball" "$OPUS_SHA256"
curl -fsSL --retry 3 -o "$ref/dl/SHA256SUMS.txt" "$OPUS_SUMS_URL"
published=$(awk -v f="opus-$OPUS_VERSION.tar.gz" '$2 == f { print $1 }' "$ref/dl/SHA256SUMS.txt")
[ -n "$published" ] || fail "opus-$OPUS_VERSION.tar.gz is not listed in xiph's SHA256SUMS.txt"
[ "$published" = "$OPUS_SHA256" ] || fail "xiph publishes $published for opus-$OPUS_VERSION.tar.gz, pinned is $OPUS_SHA256"
echo "ok           opus-$OPUS_VERSION.tar.gz matches xiph SHA256SUMS.txt"

# --- test vectors ---------------------------------------------------------
fetch "$VECTORS_RFC6716_URL" "$ref/dl/opus_testvectors.tar.gz" "$VECTORS_RFC6716_SHA256"
fetch "$VECTORS_RFC8251_URL" "$ref/dl/opus_testvectors-rfc8251.tar.gz" "$VECTORS_RFC8251_SHA256"
for set in rfc6716 rfc8251; do
  rm -rf "$ref/vectors/$set"
  mkdir -p "$ref/vectors/$set"
done
tar -xzf "$ref/dl/opus_testvectors.tar.gz" -C "$ref/vectors/rfc6716"
tar -xzf "$ref/dl/opus_testvectors-rfc8251.tar.gz" -C "$ref/vectors/rfc8251"
# Each tarball holds one directory; expose it under a fixed name.
for set in rfc6716 rfc8251; do
  inner=$(find "$ref/vectors/$set" -mindepth 1 -maxdepth 1 -type d)
  [ "$(echo "$inner" | wc -l)" = 1 ] || fail "unexpected layout in $set vectors"
  ln -sfn "$set/$(basename "$inner")" "$ref/vectors/$set.dir"
  n=$(find "$inner" -name 'testvector??.bit' | wc -l)
  [ "$n" = 12 ] || fail "$set: expected 12 .bit files, found $n"
  # Every file against the SHA-1 list published in the RFC itself.
  (cd "$inner" && grep -v '^#' "$here/vectors-$set.sha1" | sha1sum --quiet -c -) \
    || fail "$set test vectors do not match the SHA-1 list in tools/vectors-$set.sha1"
  echo "ok           $set: $(grep -vc '^#' "$here/vectors-$set.sha1") files match the RFC's SHA-1 list"
done

# --- test audio (encoder gate) ----------------------------------------------
fetch "$AUDIO_SINTEL_URL" "$ref/dl/sintel_trailer-audio.flac" "$AUDIO_SINTEL_SHA256"
fetch "$AUDIO_TEARS_URL" "$ref/dl/tearsofsteel-stereo.flac" "$AUDIO_TEARS_SHA256"

# --- build libopus (float) ------------------------------------------------
srcdir=$ref/src/opus-$OPUS_VERSION
if [ ! -x "$ref/build/opus_demo" ] || [ ! -x "$ref/build/opus_compare" ] \
   || [ "$(cat "$ref/build/.version" 2>/dev/null)" != "$OPUS_VERSION" ]; then
  rm -rf "$srcdir" "$ref/build"
  mkdir -p "$ref/build"
  tar -xzf "$tarball" -C "$ref/src"
  (cd "$ref/build" && "$srcdir/configure" --disable-doc --disable-shared > configure.log 2>&1) \
    || fail "configure failed — see $ref/build/configure.log"
  (cd "$ref/build" && make -j"$jobs" > make.log 2>&1) \
    || fail "make failed — see $ref/build/make.log"
  echo "$OPUS_VERSION" > "$ref/build/.version"
fi
[ -x "$ref/build/opus_demo" ] || fail "opus_demo was not built"
[ -x "$ref/build/opus_compare" ] || fail "opus_compare was not built"
echo "ok           libopus $OPUS_VERSION built: $ref/build/{opus_demo,opus_compare}"

# --- comparison drivers -----------------------------------------------------
# Small programs of our own (tools/drivers/*.c) that run libopus's range coder,
# packet layer, CELT decoder and whole decoder for tools/ec-reference.mjs,
# tools/packet-reference.mjs, tools/gen-celt-tables.mjs, tools/celt-reference.mjs,
# tools/gen-silk-tables.mjs, tools/opus-reference.mjs and tools/encoder-reference.mjs.
mkdir -p "$ref/drivers"
cc=${CC:-cc}
for d in ecdrv pktdrv celttables celtdrv silktables opusdrv encdrv; do
  "$cc" -O2 -DHAVE_CONFIG_H -I"$ref/build" -I"$srcdir/include" -I"$srcdir/celt" -I"$srcdir/silk" -I"$srcdir/src" -I"$srcdir" \
    -o "$ref/drivers/$d" "$here/drivers/$d.c" "$ref/build/.libs/libopus.a" -lm \
    || fail "building drivers/$d failed"
done
echo "ok           drivers built: $ref/drivers/{ecdrv,pktdrv,celttables,celtdrv,silktables,opusdrv,encdrv}"
