#!/usr/bin/env bash
# check-vectors.sh — decode the official Opus test vectors with libopus's
# opus_demo and compare the result with opus_compare, as libopus's own
# tests/run_vectors.sh does. This proves the reference harness, not operarius.js.
#
# Usage: tools/check-vectors.sh [reference-dir] [vector-dir ...]
#   reference-dir defaults to $OPERARIUS_REF, else ./reference.
#   vector-dirs default to the RFC 8251 set that tools/fetch-reference.sh
#   extracts (<reference-dir>/vectors/rfc8251.dir); pass
#   <reference-dir>/vectors/rfc6716.dir for the original RFC 6716 set. Each dir
#   holds testvectorNN.bit/.dec (and, for RFC 8251, testvectorNNm.dec).
#   RFC 8251 §11: its decoder changes make some original reference decodes
#   fail; passing either set is compliant, and new implementations SHOULD
#   use the new set — so the RFC 8251 set is the gate.
#   OPERARIUS_RATES: output rates to test (default "48000"; e.g.
#   "8000 12000 16000 24000 48000").
#
# For each vector, channel count and rate: decode, then compare against
# testvectorNN.dec and, when present, testvectorNNm.dec. A case passes when
# either comparison passes (the run_vectors.sh rule). Results are printed as
# a tab-separated table; the exit status is non-zero if any case fails.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
ref=${1:-${OPERARIUS_REF:-$repo/reference}}
[ $# -gt 0 ] && shift
rates=${OPERARIUS_RATES:-48000}
demo=$ref/build/opus_demo
compare=$ref/build/opus_compare
[ -x "$demo" ] && [ -x "$compare" ] || { echo "check-vectors: no reference build in $ref (run tools/fetch-reference.sh)" >&2; exit 2; }

if [ $# -gt 0 ]; then dirs=("$@"); else dirs=("$ref/vectors/rfc8251.dir"); fi
tmp=$(mktemp -d "${TMPDIR:-/tmp}/operarius-vectors.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

# q <ref.dec> <out> <channels> <rate> → prints "PASS <quality>" / "FAIL <quality>" / "-"
q() {
  local reffile=$1 out=$2 ch=$3 rate=$4 flag=() log rc
  [ -f "$reffile" ] || { echo "-"; return; }
  [ "$ch" = 2 ] && flag=(-s)
  set +e
  log=$("$compare" "${flag[@]}" -r "$rate" "$reffile" "$out" 2>&1)
  rc=$?
  set -e
  local qual
  # opus_compare prints "Opus quality metric: Q %" on a pass and
  # "Internal weighted error is E" on a failure.
  qual=$(printf '%s\n' "$log" | sed -n 's/.*quality metric: *\([-0-9.]*\) *%.*/q=\1%/p' | tail -1)
  [ -n "$qual" ] || qual=$(printf '%s\n' "$log" | sed -n 's/.*weighted error is *\([-0-9.]*\).*/err=\1/p' | tail -1)
  if [ $rc = 0 ]; then echo "PASS ${qual:-?}"; else echo "FAIL ${qual:-?}"; fi
}

fails=0 total=0
printf 'set\tvector\tchannels\trate\tvs_dec\tvs_mdec\tresult\n'
for dir in "${dirs[@]}"; do
  set_name=$(basename "$(readlink -f "$dir")")
  case "$dir" in *rfc6716*) set_name=rfc6716 ;; *rfc8251*) set_name=rfc8251 ;; esac
  for n in 01 02 03 04 05 06 07 08 09 10 11 12; do
    bit=$dir/testvector$n.bit
    [ -f "$bit" ] || { echo "check-vectors: missing $bit" >&2; exit 2; }
    for rate in $rates; do
      for ch in 1 2; do
        out=$tmp/out.pcm
        if ! "$demo" -d "$rate" "$ch" -ignore_extensions "$bit" "$out" > "$tmp/demo.log" 2>&1; then
          printf '%s\t%s\t%s\t%s\t-\t-\tFAIL(decode)\n' "$set_name" "$n" "$ch" "$rate"
          fails=$((fails + 1)); total=$((total + 1)); continue
        fi
        a=$(q "$dir/testvector$n.dec" "$out" "$ch" "$rate")
        b=$(q "$dir/testvector${n}m.dec" "$out" "$ch" "$rate")
        res=FAIL
        case "$a $b" in *PASS*) res=PASS ;; esac
        [ $res = PASS ] || fails=$((fails + 1))
        total=$((total + 1))
        printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$set_name" "$n" "$ch" "$rate" "$a" "$b" "$res"
      done
    done
  done
done
echo "check-vectors: $((total - fails))/$total cases pass" >&2
[ $fails = 0 ]
