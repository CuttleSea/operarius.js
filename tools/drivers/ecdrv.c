/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* ecdrv — operarius.js Stage 1 reference driver for the libopus range coder.
   Reads symbol scripts (little-endian u32 words) on stdin, runs them through
   libopus's ec_enc_* / ec_dec_* / ec_laplace_*, and writes the coder state
   after every symbol to stdout. Built by tools/fetch-reference.sh into the
   reference directory.

   Script:  nops storage declen 0 | nops x (type a b c tlen table[tlen]) |
            declen bytes padded to 4.   nops == 0xFFFFFFFF ends the input.
   Output per script:
     enc dump after init, after each op, after ec_enc_done   (nops+2) x 14
     u32 final storage, final bytes padded to 4
     dec dump (given buffer) after init + after each op       (nops+1) x 14
     dec dump (own bytes)    after init + after each op       (nops+1) x 14
   Dump: rng val ext rem offs end_offs end_window nend_bits nbits_total
         error tell tell_frac storage value                                  */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "entenc.h"
#include "entdec.h"
#include "laplace.h"

enum { ENC, BIN, LOGP, ICDF, ICDF16, UINT_, BITS, LAP, LAP0, PATCH, SHRINK };
typedef struct { unsigned type, a, b, c, tlen; unsigned *t; } op;

static unsigned rd(void) {
  unsigned char b[4];
  if (fread(b, 1, 4, stdin) != 4) { fprintf(stderr, "ecdrv: short read\n"); exit(2); }
  return b[0] | b[1] << 8 | b[2] << 16 | (unsigned)b[3] << 24;
}
static void wr(unsigned v) {
  unsigned char b[4] = { v, v >> 8, v >> 16, v >> 24 };
  fwrite(b, 1, 4, stdout);
}
static void dump(ec_ctx *c, unsigned value) {
  wr(c->rng); wr(c->val); wr(c->ext); wr((unsigned)c->rem); wr(c->offs); wr(c->end_offs);
  wr(c->end_window); wr((unsigned)c->nend_bits); wr((unsigned)c->nbits_total);
  wr((unsigned)c->error); wr((unsigned)ec_tell(c)); wr(ec_tell_frac(c)); wr(c->storage); wr(value);
}

static void run_dec(op *ops, unsigned n, unsigned char *buf, unsigned len) {
  ec_dec d;
  unsigned char t8[256];
  opus_uint16 t16[256];
  memset(&d, 0, sizeof d); /* ec_dec_init leaves ext unset */
  ec_dec_init(&d, buf, len);
  dump(&d, 0);
  for (unsigned i = 0; i < n; i++) {
    op *o = &ops[i];
    unsigned v = 0, k;
    switch (o->type) {
    case ENC: case BIN: {
      unsigned ft = o->type == ENC ? o->c : 1u << o->c;
      unsigned s = o->type == ENC ? ec_decode(&d, ft) : ec_decode_bin(&d, o->c);
      if (s < o->a) ec_dec_update(&d, 0, o->a, ft);
      else if (s < o->b) ec_dec_update(&d, o->a, o->b, ft);
      else ec_dec_update(&d, o->b, ft, ft);
      v = s; break; }
    case LOGP: v = ec_dec_bit_logp(&d, o->b); break;
    case ICDF: for (k = 0; k < o->tlen; k++) t8[k] = o->t[k]; v = ec_dec_icdf(&d, t8, o->b); break;
    case ICDF16: for (k = 0; k < o->tlen; k++) t16[k] = o->t[k]; v = ec_dec_icdf16(&d, t16, o->b); break;
    case UINT_: v = ec_dec_uint(&d, o->b); break;
    case BITS: v = ec_dec_bits(&d, o->b); break;
    case LAP: v = (unsigned)ec_laplace_decode(&d, o->b, o->c); break;
    case LAP0: v = (unsigned)ec_laplace_decode_p0(&d, o->b, o->c); break;
    default: break; /* PATCH, SHRINK: encoder only */
    }
    dump(&d, v);
  }
}

int main(void) {
  unsigned cap = 0;
  op *ops = NULL;
  for (;;) {
    unsigned n = rd();
    if (n == 0xFFFFFFFFu) break;
    unsigned storage = rd(), declen = rd();
    rd();
    if (n > cap) { cap = n * 2 + 16; ops = realloc(ops, cap * sizeof *ops); }
    for (unsigned i = 0; i < n; i++) {
      op *o = &ops[i];
      o->type = rd(); o->a = rd(); o->b = rd(); o->c = rd(); o->tlen = rd();
      o->t = o->tlen ? malloc(o->tlen * sizeof(unsigned)) : NULL;
      for (unsigned k = 0; k < o->tlen; k++) o->t[k] = rd();
    }
    unsigned char *dbuf = malloc(declen + 4);
    if (declen && fread(dbuf, 1, declen, stdin) != declen) { fprintf(stderr, "ecdrv: short buffer\n"); return 2; }
    for (unsigned k = declen; k % 4; k++) getchar();

    /* encode */
    unsigned char *ebuf = calloc(storage + 1, 1);
    unsigned char t8[256];
    opus_uint16 t16[256];
    ec_enc e;
    ec_enc_init(&e, ebuf, storage);
    dump(&e, 0);
    for (unsigned i = 0; i < n; i++) {
      op *o = &ops[i];
      unsigned v = 0, k;
      switch (o->type) {
      case ENC: ec_encode(&e, o->a, o->b, o->c); break;
      case BIN: ec_encode_bin(&e, o->a, o->b, o->c); break;
      case LOGP: ec_enc_bit_logp(&e, o->a, o->b); break;
      case ICDF: for (k = 0; k < o->tlen; k++) t8[k] = o->t[k]; ec_enc_icdf(&e, o->a, t8, o->b); break;
      case ICDF16: for (k = 0; k < o->tlen; k++) t16[k] = o->t[k]; ec_enc_icdf16(&e, o->a, t16, o->b); break;
      case UINT_: ec_enc_uint(&e, o->a, o->b); break;
      case BITS: ec_enc_bits(&e, o->a, o->b); break;
      case LAP: { int val = (int)o->a; ec_laplace_encode(&e, &val, o->b, o->c); v = (unsigned)val; break; }
      case LAP0: ec_laplace_encode_p0(&e, (int)o->a, o->b, o->c); break;
      case PATCH: ec_enc_patch_initial_bits(&e, o->a, o->b); break;
      case SHRINK: { unsigned sz = e.offs + e.end_offs + o->a; if (sz > e.storage) sz = e.storage; ec_enc_shrink(&e, sz); break; }
      }
      dump(&e, v);
    }
    ec_enc_done(&e);
    dump(&e, 0);
    wr(e.storage);
    fwrite(ebuf, 1, e.storage, stdout);
    for (unsigned k = e.storage; k % 4; k++) putchar(0);

    run_dec(ops, n, dbuf, declen);
    run_dec(ops, n, ebuf, e.storage);
    for (unsigned i = 0; i < n; i++) free(ops[i].t);
    free(ebuf); free(dbuf);
  }
  fflush(stdout);
  return 0;
}
