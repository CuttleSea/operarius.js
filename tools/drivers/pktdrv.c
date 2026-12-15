/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* pktdrv — operarius.js Stage 1 reference driver for the libopus packet layer.
   Usage: pktdrv file.bit   (opus_demo bit-stream: u32 BE length, u32 BE range,
   payload). For every packet it writes (little-endian u32 words) the results
   of opus_packet_parse_impl (normal and self-delimited), the frame-count and
   duration helpers, and the repacketizer: cat, out, out_range per frame, a
   too-small buffer, a bad range, and joining the split frames back; then it
   joins consecutive packets in groups of 2, 3, 4, 6 (cycling).
   Built by tools/fetch-reference.sh into the reference directory. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"
#include "opus_private.h"

#define BIG (1 << 17)
static unsigned char out[BIG], out2[BIG], split[48][1280 + 8];

static void wr(unsigned v) {
  unsigned char b[4] = { v, v >> 8, v >> 16, v >> 24 };
  fwrite(b, 1, 4, stdout);
}
static void wrbytes(const unsigned char *p, int n) {
  wr((unsigned)n);
  if (n > 0) fwrite(p, 1, n, stdout);
  for (int k = n > 0 ? n : 0; k % 4; k++) putchar(0);
}
/* An out/out_range result: the return code, then the bytes when positive. */
static void wrout(int ret, const unsigned char *p) {
  wr((unsigned)ret);
  if (ret > 0) wrbytes(p, ret);
}

static void parse(const unsigned char *p, int n, int sd) {
  unsigned char toc = 0;
  const unsigned char *frames[48];
  opus_int16 size[48];
  int payload_offset = 0;
  opus_int32 packet_offset = 0, padding_len = 0;
  const unsigned char *padding = NULL;
  int ret = opus_packet_parse_impl(p, n, sd, &toc, frames, size, &payload_offset, &packet_offset, &padding, &padding_len);
  wr((unsigned)ret);
  if (ret > 0) {
    wr(toc); wr(payload_offset); wr(packet_offset); wr(padding ? (unsigned)(padding - p) : 0xFFFFFFFFu); wr(padding_len);
    for (int i = 0; i < ret; i++) { wr((unsigned)size[i]); wr((unsigned)(frames[i] - p)); }
  }
}

int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "usage: pktdrv file.bit\n"); return 2; }
  FILE *f = fopen(argv[1], "rb");
  if (!f) { perror(argv[1]); return 2; }
  int cap = 0, np = 0;
  unsigned char **pk = NULL;
  int *pl = NULL;
  unsigned char h[8];
  while (fread(h, 1, 8, f) == 8) {
    int n = h[0] << 24 | h[1] << 16 | h[2] << 8 | h[3];
    if (np == cap) { cap = cap * 2 + 64; pk = realloc(pk, cap * sizeof *pk); pl = realloc(pl, cap * sizeof *pl); }
    pk[np] = malloc(n + 1);
    if (n && fread(pk[np], 1, n, f) != (size_t)n) { fprintf(stderr, "truncated\n"); return 2; }
    pl[np++] = n;
  }
  fclose(f);
  wr(np);
  OpusRepacketizer *rp = opus_repacketizer_create(), *rp2 = opus_repacketizer_create();
  for (int k = 0; k < np; k++) {
    const unsigned char *p = pk[k];
    int n = pl[k];
    parse(p, n, 0);
    parse(p, n, 1);
    wr((unsigned)opus_packet_get_nb_frames(p, n));
    wr((unsigned)opus_packet_get_nb_samples(p, n, 48000));
    if (n >= 1) {
      wr((unsigned)opus_packet_get_samples_per_frame(p, 48000));
      wr((unsigned)opus_packet_get_samples_per_frame(p, 8000));
      wr((unsigned)opus_packet_get_bandwidth(p));
      wr((unsigned)opus_packet_get_nb_channels(p));
    }
    /* split and join back */
    opus_repacketizer_init(rp);
    int r = opus_repacketizer_cat(rp, p, n);
    wr((unsigned)r);
    if (r == OPUS_OK) {
      int nb = opus_repacketizer_get_nb_frames(rp);
      wr(nb);
      int full = opus_repacketizer_out(rp, out, BIG);
      wrout(full, out);
      if (full > 0) wr((unsigned)opus_repacketizer_out(rp, out2, full - 1));
      wr((unsigned)opus_repacketizer_out_range(rp, 0, nb + 1, out2, BIG));
      int sl[48];
      for (int i = 0; i < nb; i++) {
        sl[i] = opus_repacketizer_out_range(rp, i, i + 1, split[i], sizeof split[i]);
        wrout(sl[i], split[i]);
      }
      opus_repacketizer_init(rp2);
      for (int i = 0; i < nb; i++) if (sl[i] > 0) wr((unsigned)opus_repacketizer_cat(rp2, split[i], sl[i]));
      if (opus_repacketizer_get_nb_frames(rp2) > 0) wrout(opus_repacketizer_out(rp2, out2, BIG), out2);
    }
  }
  /* joins of consecutive packets */
  static const int G[4] = { 2, 3, 4, 6 };
  int g = 0;
  for (int k = 0; k < np; g++) {
    int end = k + G[g % 4];
    if (end > np) end = np;
    opus_repacketizer_init(rp);
    for (; k < end; k++) wr((unsigned)opus_repacketizer_cat(rp, pk[k], pl[k]));
    int nb = opus_repacketizer_get_nb_frames(rp);
    wr(nb);
    if (nb > 0) {
      wrout(opus_repacketizer_out(rp, out, BIG), out);
      if (nb > 1) wrout(opus_repacketizer_out_range(rp, 1, nb, out, BIG), out);
    }
  }
  fflush(stdout);
  return 0;
}
