/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* opusdrv — operarius.js Stage 3 reference driver for the libopus decoder
   (SILK, hybrid and CELT). Built by tools/fetch-reference.sh into the
   reference directory.

   opusdrv <rate> <channels> <file.bit> [gain]
     Decodes an opus_demo bit-stream (u32 BE length, u32 BE range, payload)
     the way `opus_demo -d` does: lost packets (length 0) are decoded when the
     next packet arrives, one call per lost packet with the last packet
     duration; the call for the last lost packet uses the next packet's
     in-band FEC (decode_fec = 1) when opus_packet_has_lbrr() is non-zero; a
     packet is first checked with opus_decoder_get_nb_samples() as
     opus_decode24() does. With [gain], OPUS_SET_GAIN(gain) first.
     Output is opus_decode_float()'s. For every call it writes (little-endian
     32-bit words): packet index, call index, return value, then
     OPUS_GET_FINAL_RANGE, then return * channels float samples (as their
     bits, little-endian). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"

static void wr(unsigned v) {
  unsigned char b[4] = { v, v >> 8, v >> 16, v >> 24 };
  fwrite(b, 1, 4, stdout);
}

static void wrf(float x) {
  unsigned v;
  memcpy(&v, &x, 4);
  wr(v);
}

static unsigned be32(const unsigned char *b) {
  return (unsigned)b[0] << 24 | (unsigned)b[1] << 16 | (unsigned)b[2] << 8 | b[3];
}

typedef struct { unsigned char *data; int len; } packet;

static packet *read_bit(const char *path, int *count) {
  FILE *f = fopen(path, "rb");
  packet *p = NULL;
  int n = 0, cap = 0;
  unsigned char h[8];
  if (!f) { perror(path); exit(2); }
  while (fread(h, 1, 8, f) == 8) {
    unsigned len = be32(h);
    if (len > 1500) { fprintf(stderr, "bad length %u\n", len); exit(2); }
    if (n == cap) { cap = cap ? 2 * cap : 256; p = realloc(p, cap * sizeof(*p)); }
    p[n].data = malloc(len ? len : 1);
    p[n].len = (int)len;
    if (fread(p[n].data, 1, len, f) != len) { fprintf(stderr, "short read\n"); exit(2); }
    n++;
  }
  fclose(f);
  *count = n;
  return p;
}

#define MAX_FRAME 96000

int main(int argc, char **argv) {
  int n, err, rate, ch, lost_count = 0;
  packet *p;
  static float out[MAX_FRAME * 2];
  OpusDecoder *dec;
  if (argc != 4 && argc != 5) {
    fprintf(stderr, "usage: opusdrv <rate> <channels> <file.bit> [gain]\n");
    return 2;
  }
  rate = atoi(argv[1]);
  ch = atoi(argv[2]);
  p = read_bit(argv[3], &n);
  dec = opus_decoder_create(rate, ch, &err);
  if (err != OPUS_OK) { fprintf(stderr, "decoder: %d\n", err); return 2; }
  if (argc == 5 && opus_decoder_ctl(dec, OPUS_SET_GAIN(atoi(argv[4]))) != OPUS_OK) {
    fprintf(stderr, "bad gain\n");
    return 2;
  }
  for (int i = 0; i < n; i++) {
    if (p[i].len == 0) { lost_count++; continue; }
    for (int fr = 0; fr <= lost_count; fr++) {
      int ret;
      opus_uint32 rng = 0;
      opus_int32 dur = 0;
      if (fr == lost_count - 1 && opus_packet_has_lbrr(p[i].data, p[i].len)) {
        opus_decoder_ctl(dec, OPUS_GET_LAST_PACKET_DURATION(&dur));
        ret = opus_decode_float(dec, p[i].data, p[i].len, out, dur, 1);
      } else if (fr < lost_count) {
        opus_decoder_ctl(dec, OPUS_GET_LAST_PACKET_DURATION(&dur));
        ret = opus_decode_float(dec, NULL, 0, out, dur, 0);
      } else {
        int nb = opus_decoder_get_nb_samples(dec, p[i].data, p[i].len);
        if (nb <= 0) ret = OPUS_INVALID_PACKET;
        else ret = opus_decode_float(dec, p[i].data, p[i].len, out, nb < MAX_FRAME ? nb : MAX_FRAME, 0);
      }
      opus_decoder_ctl(dec, OPUS_GET_FINAL_RANGE(&rng));
      wr(i); wr(fr); wr((unsigned)ret); wr(rng);
      for (int k = 0; ret > 0 && k < ret * ch; k++) wrf(out[k]);
    }
    lost_count = 0;
  }
  opus_decoder_destroy(dec);
  return 0;
}
