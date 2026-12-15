/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* encdrv — operarius.js Stage 4 reference driver for the libopus encoder
   (CELT-only). Built by tools/fetch-reference.sh into the reference
   directory.

   encdrv <channels> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> <in.f32>
     Encodes raw 48 kHz float PCM (little-endian, interleaved; whole frames
     only, a partial last frame is dropped) the way operarius.js's
     OpusEncoder does: OPUS_APPLICATION_RESTRICTED_CELT, complexity 10,
     fullband, the channel count forced, the tonality analysis off (the
     encoder is called through opus_encode_native() with no analysis input,
     so no analysis result is ever valid). Writes an opus_demo
     bit-stream to stdout: for every packet, u32 BE length, u32 BE
     OPUS_GET_FINAL_RANGE, then the packet.

   encdrv tables
     Writes this CPU's SSE approximate reciprocal and reciprocal square root
     (rcpps, rsqrtps; the reference build's PVQ search uses them), as
     little-endian float bits: 4096 rcp values for 1 + k/4096, then 4096
     rsqrt values for 1 + k/4096 and 4096 for 2 * (1 + k/4096); then 4096
     check triples (input, rcp, rsqrt) over random positive inputs. Exits 3
     when not built for x86 SSE.

   encdrv pvq
     Runs libopus's PVQ searches on vectors read from stdin, each as u32 LE
     K, u32 LE N (2..176), then N float32 LE. For each it writes the
     portable search (op_pvq_search_c) and, on x86 SSE2, the SSE2 one
     (op_pvq_search_sse2), each as float32 LE yy then N int32 LE pulses (the
     SSE2 pair is all zeros when not built for x86 SSE2). */
#ifdef HAVE_CONFIG_H
#include "config.h"
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus.h"
#include "opus_private.h"
#include "vq.h"
#if defined(OPUS_X86_MAY_HAVE_SSE2)
#include "x86/vq_sse.h"
#endif
#if defined(__SSE__)
#include <xmmintrin.h>
#endif

static void wr(unsigned v) {
  unsigned char b[4] = { v, v >> 8, v >> 16, v >> 24 };
  fwrite(b, 1, 4, stdout);
}

static void wrbe(unsigned v) {
  unsigned char b[4] = { v >> 24, v >> 16, v >> 8, v };
  fwrite(b, 1, 4, stdout);
}

static void wrf(float x) {
  unsigned v;
  memcpy(&v, &x, 4);
  wr(v);
}

static int tables(void) {
#if defined(__SSE__)
  unsigned s = 12345;
  for (int k = 0; k < 4096; k++) wrf(_mm_cvtss_f32(_mm_rcp_ss(_mm_set_ss(1.f + k / 4096.f))));
  for (int k = 0; k < 4096; k++) wrf(_mm_cvtss_f32(_mm_rsqrt_ss(_mm_set_ss(1.f + k / 4096.f))));
  for (int k = 0; k < 4096; k++) wrf(_mm_cvtss_f32(_mm_rsqrt_ss(_mm_set_ss(2.f * (1.f + k / 4096.f)))));
  for (int k = 0; k < 4096; k++) {
    unsigned b;
    float x;
    s = s * 1664525u + 1013904223u;
    /* exponents 2^-60 .. 2^67 */
    b = ((67u + (s >> 25)) << 23) | ((s * 2654435761u) >> 9);
    memcpy(&x, &b, 4);
    wrf(x);
    wrf(_mm_cvtss_f32(_mm_rcp_ss(_mm_set_ss(x))));
    wrf(_mm_cvtss_f32(_mm_rsqrt_ss(_mm_set_ss(x))));
  }
  return 0;
#else
  return 3;
#endif
}

static int pvq(void) {
  unsigned char h[8];
  float x[176 + 3], X[176 + 3];
  int iy[176 + 3];
  while (fread(h, 1, 8, stdin) == 8) {
    int K = h[0] | h[1] << 8 | h[2] << 16 | h[3] << 24;
    int N = h[4] | h[5] << 8 | h[6] << 16 | h[7] << 24;
    if (K < 1 || K > 1 << 20 || N < 2 || N > 176) { fprintf(stderr, "pvq: bad K or N\n"); return 2; }
    if (fread(x, sizeof(float), (size_t)N, stdin) != (size_t)N) { fprintf(stderr, "pvq: truncated\n"); return 2; }
    memcpy(X, x, sizeof(float) * N);
    wrf(op_pvq_search_c(X, iy, K, N, 0));
    for (int j = 0; j < N; j++) wr((unsigned)iy[j]);
#if defined(OPUS_X86_MAY_HAVE_SSE2)
    memcpy(X, x, sizeof(float) * N);
    wrf(op_pvq_search_sse2(X, iy, K, N, 0));
    for (int j = 0; j < N; j++) wr((unsigned)iy[j]);
#else
    for (int j = 0; j <= N; j++) wr(0);
#endif
  }
  return 0;
}

#define MAX_FRAME 960

int main(int argc, char **argv) {
  int err, ch, frame, bitrate;
  FILE *in;
  OpusEncoder *enc;
  static float pcm[MAX_FRAME * 2];
  static unsigned char packet[1276];
  if (argc == 2 && !strcmp(argv[1], "tables")) return tables();
  if (argc == 2 && !strcmp(argv[1], "pvq")) return pvq();
  if (argc != 6) {
    fprintf(stderr, "usage: encdrv <channels> <frame_size> <bitrate|auto|max> <cbr|vbr|cvbr> <in.f32>\n"
                    "       encdrv tables\n       encdrv pvq < vectors\n");
    return 2;
  }
  ch = atoi(argv[1]);
  frame = atoi(argv[2]);
  if (ch < 1 || ch > 2 || (frame != 120 && frame != 240 && frame != 480 && frame != 960)) {
    fprintf(stderr, "bad channels or frame size\n");
    return 2;
  }
  if (!strcmp(argv[3], "auto")) bitrate = OPUS_AUTO;
  else if (!strcmp(argv[3], "max")) bitrate = OPUS_BITRATE_MAX;
  else bitrate = atoi(argv[3]);
  enc = opus_encoder_create(48000, ch, OPUS_APPLICATION_RESTRICTED_CELT, &err);
  if (err != OPUS_OK) { fprintf(stderr, "encoder: %d\n", err); return 2; }
  if (opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(10)) != OPUS_OK ||
      opus_encoder_ctl(enc, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_FULLBAND)) != OPUS_OK ||
      opus_encoder_ctl(enc, OPUS_SET_FORCE_CHANNELS(ch)) != OPUS_OK ||
      opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate)) != OPUS_OK) {
    fprintf(stderr, "bad setting\n");
    return 2;
  }
  if (!strcmp(argv[4], "cbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR(0));
  else if (!strcmp(argv[4], "vbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(0));
  else if (!strcmp(argv[4], "cvbr")) err = opus_encoder_ctl(enc, OPUS_SET_VBR_CONSTRAINT(1));
  else err = OPUS_BAD_ARG;
  if (err != OPUS_OK) { fprintf(stderr, "bad mode\n"); return 2; }
  in = fopen(argv[5], "rb");
  if (!in) { perror(argv[5]); return 2; }
  while (fread(pcm, sizeof(float), (size_t)(frame * ch), in) == (size_t)(frame * ch)) {
    opus_uint32 rng = 0;
    opus_int32 len = opus_encode_native(enc, pcm, frame, packet, sizeof(packet), 24,
                                        NULL, 0, 0, -2, ch, downmix_float, 1);
    if (len < 0) { fprintf(stderr, "encode: %d\n", (int)len); return 1; }
    opus_encoder_ctl(enc, OPUS_GET_FINAL_RANGE(&rng));
    wrbe((unsigned)len);
    wrbe(rng);
    fwrite(packet, 1, (size_t)len, stdout);
  }
  fclose(in);
  opus_encoder_destroy(enc);
  return 0;
}
