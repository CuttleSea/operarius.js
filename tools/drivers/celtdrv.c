/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* celtdrv — operarius.js Stage 2 reference driver for the libopus CELT decoder.
   Built by tools/fetch-reference.sh into the reference directory.

   celtdrv opus <rate> <channels> <file.bit>
     Decodes an opus_demo bit-stream (u32 BE length, u32 BE range, payload)
     the way `opus_demo -d` does: a lost packet (length 0) is concealed when
     the next packet arrives, one call per lost packet with the last packet
     duration; a packet is first checked with opus_decoder_get_nb_samples()
     as opus_decode24() does. Output is opus_decode_float()'s. For every call
     it writes (little-endian 32-bit words): packet index, call index, return
     value, OPUS_GET_FINAL_RANGE, then return * channels float samples (as
     their bits, little-endian).

   celtdrv celt <channels> <file.bit>
     Runs the CELT layer alone (48 kHz): for every frame of every CELT-only
     packet, CELT_SET_END_BAND from the bandwidth, CELT_SET_CHANNELS from the
     TOC, CELT_SET_START_BAND(0), its own ec_dec and celt_decode_with_ec();
     a lost packet runs celt_decode_with_ec(NULL) with the last frame size.
     For every frame it writes: packet index, frame index, return value,
     ec_tell, ec_tell_frac and rng of the frame's ec_dec, and the decoder's
     OPUS_GET_FINAL_RANGE. Other packets are skipped (one word: 0xFFFFFFFF). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"
#include "opus_private.h"
#include "celt.h"
#include "entdec.h"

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

static int run_opus(int rate, int ch, const char *path) {
  int n, err, lost_count = 0;
  packet *p = read_bit(path, &n);
  static float out[MAX_FRAME * 2];
  OpusDecoder *dec = opus_decoder_create(rate, ch, &err);
  if (err != OPUS_OK) { fprintf(stderr, "decoder: %d\n", err); return 2; }
  for (int i = 0; i < n; i++) {
    if (p[i].len == 0) { lost_count++; continue; }
    for (int fr = 0; fr <= lost_count; fr++) {
      int ret;
      opus_uint32 rng = 0;
      if (fr < lost_count) {
        opus_int32 dur = 0;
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

static int run_celt(int ch, const char *path) {
  int n, last = 960;
  packet *p = read_bit(path, &n);
  static opus_res pcm[960 * 2];
  CELTDecoder *st = malloc(celt_decoder_get_size(ch));
  if (celt_decoder_init(st, 48000, ch) != OPUS_OK) return 2;
  for (int i = 0; i < n; i++) {
    unsigned char toc;
    const unsigned char *frames[48];
    opus_int16 size[48];
    int offset, count, bw, endband = 21, spf;
    if (p[i].len == 0) {
      int ret = celt_decode_with_ec(st, NULL, 0, pcm, last, NULL, 0);
      opus_uint32 rng = 0;
      celt_decoder_ctl(st, OPUS_GET_FINAL_RANGE(&rng));
      wr(i); wr(0); wr((unsigned)ret); wr(0); wr(0); wr(0); wr(rng);
      continue;
    }
    count = opus_packet_parse_impl(p[i].data, p[i].len, 0, &toc, frames, size, &offset, NULL, NULL, NULL);
    if (count < 0 || !(p[i].data[0] & 0x80)) { wr(0xFFFFFFFFu); continue; }
    bw = opus_packet_get_bandwidth(p[i].data);
    switch (bw) {
    case OPUS_BANDWIDTH_NARROWBAND: endband = 13; break;
    case OPUS_BANDWIDTH_MEDIUMBAND:
    case OPUS_BANDWIDTH_WIDEBAND: endband = 17; break;
    case OPUS_BANDWIDTH_SUPERWIDEBAND: endband = 19; break;
    default: endband = 21; break;
    }
    spf = opus_packet_get_samples_per_frame(p[i].data, 48000);
    last = spf;
    celt_decoder_ctl(st, CELT_SET_END_BAND(endband));
    celt_decoder_ctl(st, CELT_SET_CHANNELS(opus_packet_get_nb_channels(p[i].data)));
    celt_decoder_ctl(st, CELT_SET_START_BAND(0));
    for (int k = 0; k < count; k++) {
      ec_dec ec;
      opus_uint32 rng = 0;
      int ret;
      ec_dec_init(&ec, (unsigned char *)frames[k], size[k]);
      ret = celt_decode_with_ec(st, frames[k], size[k], pcm, spf, &ec, 0);
      celt_decoder_ctl(st, OPUS_GET_FINAL_RANGE(&rng));
      wr(i); wr(k); wr((unsigned)ret); wr(ec_tell(&ec)); wr(ec_tell_frac(&ec)); wr(ec.rng); wr(rng);
    }
  }
  free(st);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 5 && !strcmp(argv[1], "opus")) return run_opus(atoi(argv[2]), atoi(argv[3]), argv[4]);
  if (argc == 4 && !strcmp(argv[1], "celt")) return run_celt(atoi(argv[2]), argv[3]);
  fprintf(stderr, "usage: celtdrv opus <rate> <channels> <file.bit> | celtdrv celt <channels> <file.bit>\n");
  return 2;
}
