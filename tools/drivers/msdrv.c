/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* msdrv — operarius.js Stage 5 reference driver for libopus's multistream
   decoder and encoder. Built by tools/fetch-reference.sh into the reference
   directory.

   msdrv dec <channels> <streams> <coupled> <mapping,...> <file.bit>
     Decodes an opus_demo bit-stream (u32 BE length, u32 BE range, payload;
     length 0 = a lost packet, concealed) with opus_multistream_decode_float()
     at 48 kHz, frame_size 5760. For every packet it writes (little-endian
     32-bit words): the return value, OPUS_GET_FINAL_RANGE, then
     return * channels float samples (as their bits).

   msdrv enc <channels> <family> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> <in.f32>
     Encodes raw 48 kHz float PCM (little-endian, interleaved; whole frames
     only) with opus_multistream_surround_encoder_create(family),
     OPUS_APPLICATION_RESTRICTED_CELT, complexity 10, max_data_bytes
     (1277 * 6 + 2) * streams (as libopusenc), the way operarius.js's
     OpusMultistreamEncoder does: the tonality analysis off (every stream is
     encoded through opus_encode_native() with no analysis input), and
     outside the surround mode (family 0 and 255, family 1 with one or two
     channels) every stream is set to fullband and its channel count forced.
     The first line on stderr is "layout <streams> <coupled> <mapping...>".
     Writes an opus_demo bit-stream to stdout: for every packet, u32 BE
     length, u32 BE OPUS_GET_FINAL_RANGE, then the packet.

   msdrv enc <channels> <family> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> <in.f32> <auto|silk|hybrid>
     The same for operarius.js's modes 'auto', 'silk' and 'hybrid' (Stage
     5.1): OPUS_APPLICATION_AUDIO, OPUS_SET_FORCE_MODE for 'silk' and
     'hybrid', frame_size up to 2880, and no stream setting of our own
     (bandwidth and channel count as libopus chooses them). */
#ifdef HAVE_CONFIG_H
#include "config.h"
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"
#include "opus_multistream.h"
#include "opus_private.h"

/* Every stream encoder is called with no analysis input, as encdrv does. */
static opus_int32 encode_no_analysis(OpusEncoder *st, const opus_res *pcm, int frame_size,
    unsigned char *data, opus_int32 out_data_bytes, int lsb_depth, const void *analysis_pcm,
    opus_int32 analysis_size, int c1, int c2, int analysis_channels, downmix_func downmix, int float_api) {
  (void)analysis_pcm;
  (void)analysis_size;
  return opus_encode_native(st, pcm, frame_size, data, out_data_bytes, lsb_depth,
                            NULL, 0, c1, c2, analysis_channels, downmix, float_api);
}
#define opus_encode_native encode_no_analysis
/* libopus's own multistream encoder, compiled here with that one change. */
#include "opus_multistream_encoder.c"
#undef opus_encode_native

static void wr(unsigned v) {
  unsigned char b[4] = { v, v >> 8, v >> 16, v >> 24 };
  fwrite(b, 1, 4, stdout);
}

static void wrbe(unsigned v) {
  unsigned char b[4] = { v >> 24, v >> 16, v >> 8, v };
  fwrite(b, 1, 4, stdout);
}

static unsigned be32(const unsigned char *b) {
  return (unsigned)b[0] << 24 | (unsigned)b[1] << 16 | (unsigned)b[2] << 8 | b[3];
}

#define MAX_DEC 5760

static int dec(char **argv) {
  int ch, streams, coupled, err;
  unsigned char mapping[255];
  const char *p;
  FILE *f;
  OpusMSDecoder *d;
  static float pcm[MAX_DEC * 255];
  static unsigned char data[255 * 1277 * 6];
  unsigned char h[8];
  ch = atoi(argv[2]);
  streams = atoi(argv[3]);
  coupled = atoi(argv[4]);
  if (ch < 1 || ch > 255) return 2;
  p = argv[5];
  for (int i = 0; i < ch; i++) {
    char *e;
    long v = strtol(p, &e, 10);
    if (e == p || v < 0 || v > 255) { fprintf(stderr, "bad mapping\n"); return 2; }
    mapping[i] = (unsigned char)v;
    p = *e == ',' ? e + 1 : e;
  }
  d = opus_multistream_decoder_create(48000, ch, streams, coupled, mapping, &err);
  if (err != OPUS_OK) { fprintf(stderr, "decoder: %d\n", err); return 2; }
  f = fopen(argv[6], "rb");
  if (!f) { perror(argv[6]); return 2; }
  while (fread(h, 1, 8, f) == 8) {
    unsigned len = be32(h);
    opus_uint32 rng = 0;
    int ret;
    if (len > sizeof(data)) { fprintf(stderr, "bad length %u\n", len); return 2; }
    if (fread(data, 1, len, f) != len) { fprintf(stderr, "short read\n"); return 2; }
    ret = opus_multistream_decode_float(d, len ? data : NULL, (opus_int32)len, pcm, MAX_DEC, 0);
    opus_multistream_decoder_ctl(d, OPUS_GET_FINAL_RANGE(&rng));
    wr((unsigned)ret);
    wr(rng);
    if (ret > 0) fwrite(pcm, sizeof(float), (size_t)ret * (size_t)ch, stdout);
  }
  fclose(f);
  opus_multistream_decoder_destroy(d);
  return 0;
}

static int enc(char **argv, const char *mode) {
  int ch, family, frame, bitrate, err, streams, coupled, force = OPUS_AUTO;
  unsigned char mapping[8];
  OpusMSEncoder *e;
  FILE *in;
  float *pcm;
  unsigned char *packet;
  int max;
  ch = atoi(argv[2]);
  family = atoi(argv[3]);
  frame = atoi(argv[4]);
  if (ch < 1 || ch > 8 || (frame != 120 && frame != 240 && frame != 480 && frame != 960 &&
                           (!mode || (frame != 1920 && frame != 2880)))) {
    fprintf(stderr, "bad channels or frame size\n");
    return 2;
  }
  if (mode) {
    if (!strcmp(mode, "silk")) force = MODE_SILK_ONLY;
    else if (!strcmp(mode, "hybrid")) force = MODE_HYBRID;
    else if (strcmp(mode, "auto")) { fprintf(stderr, "bad mode\n"); return 2; }
  }
  if (!strcmp(argv[5], "auto")) bitrate = OPUS_AUTO;
  else if (!strcmp(argv[5], "max")) bitrate = OPUS_BITRATE_MAX;
  else bitrate = atoi(argv[5]);
  e = opus_multistream_surround_encoder_create(48000, ch, family, &streams, &coupled, mapping,
                                               mode ? OPUS_APPLICATION_AUDIO : OPUS_APPLICATION_RESTRICTED_CELT, &err);
  if (err != OPUS_OK) { fprintf(stderr, "encoder: %d\n", err); return 2; }
  fprintf(stderr, "layout %d %d", streams, coupled);
  for (int i = 0; i < ch; i++) fprintf(stderr, " %d", mapping[i]);
  fprintf(stderr, "\n");
  if (opus_multistream_encoder_ctl(e, OPUS_SET_COMPLEXITY(10)) != OPUS_OK ||
      opus_multistream_encoder_ctl(e, OPUS_SET_BITRATE(bitrate)) != OPUS_OK ||
      opus_multistream_encoder_ctl(e, OPUS_SET_FORCE_MODE(force)) != OPUS_OK) {
    fprintf(stderr, "bad setting\n");
    return 2;
  }
  if (!strcmp(argv[6], "cbr")) err = opus_multistream_encoder_ctl(e, OPUS_SET_VBR(0));
  else if (!strcmp(argv[6], "vbr")) err = opus_multistream_encoder_ctl(e, OPUS_SET_VBR_CONSTRAINT(0));
  else if (!strcmp(argv[6], "cvbr")) err = opus_multistream_encoder_ctl(e, OPUS_SET_VBR_CONSTRAINT(1));
  else err = OPUS_BAD_ARG;
  if (err != OPUS_OK) { fprintf(stderr, "bad mode\n"); return 2; }
  if (!mode && !(family == 1 && ch > 2)) {
    for (int s = 0; s < streams; s++) {
      OpusEncoder *se;
      if (opus_multistream_encoder_ctl(e, OPUS_MULTISTREAM_GET_ENCODER_STATE(s, &se)) != OPUS_OK ||
          opus_encoder_ctl(se, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_FULLBAND)) != OPUS_OK ||
          opus_encoder_ctl(se, OPUS_SET_FORCE_CHANNELS(s < coupled ? 2 : 1)) != OPUS_OK) {
        fprintf(stderr, "bad stream setting\n");
        return 2;
      }
    }
  }
  in = fopen(argv[7], "rb");
  if (!in) { perror(argv[7]); return 2; }
  max = (1277 * 6 + 2) * streams;
  pcm = malloc(sizeof(float) * (size_t)(frame * ch));
  packet = malloc((size_t)max);
  while (fread(pcm, sizeof(float), (size_t)(frame * ch), in) == (size_t)(frame * ch)) {
    opus_uint32 rng = 0;
    opus_int32 len = opus_multistream_encode_float(e, pcm, frame, packet, max);
    if (len < 0) { fprintf(stderr, "encode: %d\n", (int)len); return 1; }
    opus_multistream_encoder_ctl(e, OPUS_GET_FINAL_RANGE(&rng));
    wrbe((unsigned)len);
    wrbe(rng);
    fwrite(packet, 1, (size_t)len, stdout);
  }
  fclose(in);
  free(pcm);
  free(packet);
  opus_multistream_encoder_destroy(e);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 7 && !strcmp(argv[1], "dec")) return dec(argv);
  if (argc == 8 && !strcmp(argv[1], "enc")) return enc(argv, NULL);
  if (argc == 9 && !strcmp(argv[1], "enc")) return enc(argv, argv[8]);
  fprintf(stderr, "usage: msdrv dec <channels> <streams> <coupled> <mapping,...> <file.bit>\n"
                    "       msdrv enc <channels> <family> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> <in.f32> [auto|silk|hybrid]\n");
  return 2;
}
