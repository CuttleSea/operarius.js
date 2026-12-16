/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* enc51drv — operarius.js Stage 5.1 reference driver for the libopus encoder
   (SILK, hybrid and CELT). Built by tools/fetch-reference.sh into the
   reference directory.

   enc51drv <channels> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr>
            <auto|silk|hybrid|celt> <in.f32> [schedule]
     Encodes raw 48 kHz float PCM (little-endian, interleaved; whole frames
     only, a partial last frame is dropped) the way operarius.js's
     OpusEncoder does for its modes 'auto', 'silk' and 'hybrid':
     OPUS_APPLICATION_AUDIO, complexity 10, bandwidth and channel count
     chosen by libopus, OPUS_SET_FORCE_MODE for a forced mode, the tonality
     analysis off (the encoder is called through opus_encode_native() with
     no analysis input, so no analysis result is ever valid), no FEC, DTX or
     DRED. frame_size is 120, 240, 480, 960, 1920 or 2880. The optional
     schedule is a comma-separated list of frame:bitrate:mode changes
     applied before that frame is encoded (bitrate as above, mode as
     above). Writes an opus_demo bit-stream to stdout: for every packet,
     u32 BE length, u32 BE OPUS_GET_FINAL_RANGE, then the packet. */
#ifdef HAVE_CONFIG_H
#include "config.h"
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"
#include "opus_private.h"

static void wrbe(unsigned v) {
  unsigned char b[4] = { v >> 24, v >> 16, v >> 8, v };
  fwrite(b, 1, 4, stdout);
}

static int parse_rate(const char *s, int *out) {
  if (!strcmp(s, "auto")) *out = OPUS_AUTO;
  else if (!strcmp(s, "max")) *out = OPUS_BITRATE_MAX;
  else {
    char *e;
    long v = strtol(s, &e, 10);
    if (*e || v < 1 || v > 1500000) return -1;
    *out = (int)v;
  }
  return 0;
}

static int parse_mode(const char *s, int *out) {
  if (!strcmp(s, "auto")) *out = OPUS_AUTO;
  else if (!strcmp(s, "silk")) *out = MODE_SILK_ONLY;
  else if (!strcmp(s, "hybrid")) *out = MODE_HYBRID;
  else if (!strcmp(s, "celt")) *out = MODE_CELT_ONLY;
  else return -1;
  return 0;
}

#define MAX_FRAME 2880
#define MAX_CHANGES 64

int main(int argc, char **argv) {
  int err, ch, frame, bitrate, mode, nchanges = 0;
  int at[MAX_CHANGES], rates[MAX_CHANGES], modes[MAX_CHANGES];
  long n = 0;
  FILE *in;
  OpusEncoder *enc;
  static float pcm[MAX_FRAME * 2];
  static unsigned char packet[1276 * 3];
  if (argc != 7 && argc != 8) {
    fprintf(stderr, "usage: enc51drv <channels> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> "
                    "<auto|silk|hybrid|celt> <in.f32> [frame:bitrate:mode,...]\n");
    return 2;
  }
  ch = atoi(argv[1]);
  frame = atoi(argv[2]);
  if (ch < 1 || ch > 2 || (frame != 120 && frame != 240 && frame != 480 && frame != 960 && frame != 1920 &&
                           frame != 2880)) {
    fprintf(stderr, "bad channels or frame size\n");
    return 2;
  }
  if (parse_rate(argv[3], &bitrate) || parse_mode(argv[5], &mode)) {
    fprintf(stderr, "bad bitrate or mode\n");
    return 2;
  }
  if (argc == 8) {
    char *s = argv[7];
    while (*s) {
      char r[32], m[16];
      int f, used = 0;
      if (nchanges == MAX_CHANGES || sscanf(s, "%d:%31[^:]:%15[^,]%n", &f, r, m, &used) != 3 || f < 0 ||
          parse_rate(r, &rates[nchanges]) || parse_mode(m, &modes[nchanges])) {
        fprintf(stderr, "bad schedule\n");
        return 2;
      }
      at[nchanges++] = f;
      s += used;
      if (*s == ',') s++;
      else if (*s) { fprintf(stderr, "bad schedule\n"); return 2; }
    }
  }
  enc = opus_encoder_create(48000, ch, OPUS_APPLICATION_AUDIO, &err);
  if (err != OPUS_OK) { fprintf(stderr, "encoder: %d\n", err); return 2; }
  if (opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(10)) != OPUS_OK ||
      opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate)) != OPUS_OK ||
      opus_encoder_ctl(enc, OPUS_SET_FORCE_MODE(mode)) != OPUS_OK) {
    fprintf(stderr, "bad setting\n");
    return 2;
  }
  if (!strcmp(argv[4], "cbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR(0));
  else if (!strcmp(argv[4], "vbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(0));
  else if (!strcmp(argv[4], "cvbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(1));
  else err = OPUS_BAD_ARG;
  if (err != OPUS_OK) { fprintf(stderr, "bad vbr setting\n"); return 2; }
  in = fopen(argv[6], "rb");
  if (!in) { perror(argv[6]); return 2; }
  while (fread(pcm, sizeof(float), (size_t)(frame * ch), in) == (size_t)(frame * ch)) {
    opus_uint32 rng = 0;
    opus_int32 len;
    for (int i = 0; i < nchanges; i++) {
      if (at[i] == n) {
        opus_encoder_ctl(enc, OPUS_SET_BITRATE(rates[i]));
        opus_encoder_ctl(enc, OPUS_SET_FORCE_MODE(modes[i]));
      }
    }
    len = opus_encode_native(enc, pcm, frame, packet, sizeof(packet), 24, NULL, 0, 0, -2, ch, downmix_float, 1);
    if (len < 0) { fprintf(stderr, "encode: %d\n", (int)len); return 1; }
    opus_encoder_ctl(enc, OPUS_GET_FINAL_RANGE(&rng));
    wrbe((unsigned)len);
    wrbe(rng);
    fwrite(packet, 1, (size_t)len, stdout);
    n++;
  }
  fclose(in);
  opus_encoder_destroy(enc);
  return 0;
}
