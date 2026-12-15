/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* celttables — operarius.js Stage 2 table dumper. Prints the CELT tables of
   the reference libopus as a JavaScript module body: the static 48 kHz / 960
   mode (bands, allocation vectors, pulse cache, window, MDCT and FFT tables),
   the PVQ codeword counts (cwrs.c) and the coarse-energy model
   (quant_bands.c). After every float table it prints a "//bits" comment line
   with the exact IEEE-754 bit patterns, which tools/gen-celt-tables.mjs
   checks before writing celt/tables.js. Built by tools/fetch-reference.sh.
   It includes cwrs.c and quant_bands.c to reach their static tables. */
#include <stdio.h>
#include <string.h>
#include "cwrs.c"
#include "quant_bands.c"
#include "modes.h"

static void f32(const char *name, const float *v, int n) {
  printf("export const %s = f32([", name);
  for (int i = 0; i < n; i++) {
    printf("%s%s%.9g", i ? "," : "", i % 8 ? " " : "\n  ", v[i]);
  }
  printf("\n]);\n");
  /* exact bit patterns, checked by the generator */
  printf("//bits %s", name);
  for (int i = 0; i < n; i++) { unsigned u; memcpy(&u, &v[i], 4); printf(" %08x", u); }
  printf("\n");
}
#define INTS(name, type, v, n) do { \
  printf("export const %s = new %s([", name, type); \
  for (int i_ = 0; i_ < (n); i_++) printf("%s%s%ld", i_ ? "," : "", i_ % 16 ? " " : "\n  ", (long)(v)[i_]); \
  printf("\n]);\n"); } while (0)

int main(void) {
  const CELTMode *m = opus_custom_mode_create(48000, 960, NULL);
  printf("// mode %d Hz, overlap %d, %d bands (%d effective), maxLM %d, %d short MDCTs of %d\n",
         m->Fs, m->overlap, m->nbEBands, m->effEBands, m->maxLM, m->nbShortMdcts, m->shortMdctSize);
  printf("export const MODE = { Fs: %d, overlap: %d, nbEBands: %d, effEBands: %d, maxLM: %d, nbShortMdcts: %d, shortMdctSize: %d, nbAllocVectors: %d, mdctN: %d, mdctMaxShift: %d, cacheSize: %d };\n",
         m->Fs, m->overlap, m->nbEBands, m->effEBands, m->maxLM, m->nbShortMdcts, m->shortMdctSize, m->nbAllocVectors, m->mdct.n, m->mdct.maxshift, m->cache.size);
  f32("PREEMPH", m->preemph, 4);
  INTS("EBANDS", "Int16Array", m->eBands, m->nbEBands + 1);
  INTS("ALLOC_VECTORS", "Uint8Array", m->allocVectors, m->nbAllocVectors * m->nbEBands);
  INTS("LOGN", "Int16Array", m->logN, m->nbEBands);
  f32("WINDOW", m->window, m->overlap);
  INTS("CACHE_INDEX", "Int16Array", m->cache.index, m->nbEBands * (m->maxLM + 2));
  INTS("CACHE_BITS", "Uint8Array", m->cache.bits, m->cache.size);
  INTS("CACHE_CAPS", "Uint8Array", m->cache.caps, (m->maxLM + 1) * 2 * m->nbEBands);
  /* MDCT twiddles: sum of N/2 + N/4 + ... over maxshift+1 sizes */
  {
    int n = 0, N = m->mdct.n;
    for (int s = 0; s <= m->mdct.maxshift; s++) { N >>= 1; n += N; }
    f32("MDCT_TRIG", m->mdct.trig, n);
  }
  for (int s = 0; s <= m->mdct.maxshift; s++) {
    const kiss_fft_state *st = m->mdct.kfft[s];
    char name[64];
    printf("export const FFT%d = { nfft: %d, shift: %d, factors: new Int16Array([", s, st->nfft, st->shift);
    for (int i = 0; i < 2 * MAXFACTORS; i++) printf("%s%d", i ? ", " : "", st->factors[i]);
    printf("]) };\n");
    INTS((sprintf(name, "FFT%d_BITREV", s), name), "Int16Array", st->bitrev, st->nfft);
    if (s == 0) f32("FFT_TWIDDLES", (const float *)st->twiddles, 2 * st->nfft);
    else if (st->twiddles != m->mdct.kfft[0]->twiddles) { fprintf(stderr, "unexpected twiddles\n"); return 1; }
  }
  /* The FFT scale (1/nfft) of each MDCT size, used by the forward MDCT */
  {
    float scale[4];
    for (int s = 0; s <= m->mdct.maxshift; s++) scale[s] = m->mdct.kfft[s]->scale;
    f32("FFT_SCALE", scale, m->mdct.maxshift + 1);
  }
  f32("E_MEANS", eMeans, 25);
  f32("PRED_COEF", pred_coef, 4);
  f32("BETA_COEF", beta_coef, 4);
  f32("BETA_INTRA", &beta_intra, 1);
  INTS("E_PROB_MODEL", "Uint8Array", &e_prob_model[0][0][0], 4 * 2 * 42);
  INTS("PVQ_U_DATA", "Uint32Array", CELT_PVQ_U_DATA, (int)(sizeof(CELT_PVQ_U_DATA) / sizeof(CELT_PVQ_U_DATA[0])));
  printf("export const PVQ_U_ROW = new Int32Array([");
  for (int i = 0; i < 15; i++) printf("%s%d", i ? ", " : "", (int)(CELT_PVQ_U_ROW[i] - CELT_PVQ_U_DATA));
  printf("]);\n");
  return 0;
}
