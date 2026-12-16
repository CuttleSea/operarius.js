/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* silkenctables — operarius.js Stage 5.1 table dumper. Prints the SILK
   encoder-only tables of the reference libopus as a JavaScript module body:
   pulse and rate-level bit costs, the NLSF rate tables, LTP gain costs and
   gains, the pitch search ranges, the transition (variable low-pass)
   filters, the 2/3 down-sampler and the SNR target-rate tables of
   control_SNR.c. tools/gen-silk-enc-tables.mjs writes it to
   silk/enc_tables.js. Built by tools/fetch-reference.sh against libopus.a. */
#include <stdio.h>
#include "main.h"
#include "tables.h"
#include "pitch_est_defines.h"
#include "resampler_rom.h"
/* control_SNR.c keeps its target-rate tables static: compile it in under
   another function name to reach them. */
#define silk_control_SNR silkenctables_control_SNR
#include "control_SNR.c"
#undef silk_control_SNR

static void ints(const char *name, const char *type, const long *v, int n) {
  printf("export const %s = new %s([", name, type);
  for (int i = 0; i < n; i++) printf("%s%s%ld", i ? "," : "", i % 16 ? " " : "\n  ", v[i]);
  printf("\n]);\n");
}
static long buf[4096];
#define DUMP(name, type, arr, n) do { \
  for (int i_ = 0; i_ < (n); i_++) buf[i_] = (long)(arr)[i_]; \
  ints(name, type, buf, (n)); } while (0)

int main(void) {
  DUMP("MAX_PULSES_TABLE", "Uint8Array", silk_max_pulses_table, 4);
  DUMP("PULSES_PER_BLOCK_BITS_Q5", "Uint8Array", &silk_pulses_per_block_BITS_Q5[0][0], (N_RATE_LEVELS - 1) * (SILK_MAX_PULSES + 2));
  DUMP("RATE_LEVELS_BITS_Q5", "Uint8Array", &silk_rate_levels_BITS_Q5[0][0], 2 * (N_RATE_LEVELS - 1));
  DUMP("NLSF_CB_NB_MB_EC_RATES_Q5", "Uint8Array", silk_NLSF_CB_NB_MB.ec_Rates_Q5, 72);
  DUMP("NLSF_CB_WB_EC_RATES_Q5", "Uint8Array", silk_NLSF_CB_WB.ec_Rates_Q5, 72);
  DUMP("LTP_VQ_SIZES", "Int8Array", silk_LTP_vq_sizes, NB_LTP_CBKS);
  for (int k = 0; k < NB_LTP_CBKS; k++) {
    char n[64];
    int sz = silk_LTP_vq_sizes[k];
    sprintf(n, "LTP_GAIN_BITS_Q5_%d", k); DUMP(n, "Uint8Array", silk_LTP_gain_BITS_Q5_ptrs[k], sz);
    sprintf(n, "LTP_VQ_GAIN_Q7_%d", k); DUMP(n, "Uint8Array", silk_LTP_vq_gain_ptrs_Q7[k], sz);
  }
  printf("export const LTP_GAIN_BITS_Q5_PTRS = [LTP_GAIN_BITS_Q5_0, LTP_GAIN_BITS_Q5_1, LTP_GAIN_BITS_Q5_2];\n");
  printf("export const LTP_VQ_GAIN_PTRS_Q7 = [LTP_VQ_GAIN_Q7_0, LTP_VQ_GAIN_Q7_1, LTP_VQ_GAIN_Q7_2];\n");
  DUMP("LAG_RANGE_STAGE3", "Int8Array", &silk_Lag_range_stage3[0][0][0], (SILK_PE_MAX_COMPLEX + 1) * PE_MAX_NB_SUBFR * 2);
  DUMP("LAG_RANGE_STAGE3_10_MS", "Int8Array", &silk_Lag_range_stage3_10_ms[0][0], (PE_MAX_NB_SUBFR >> 1) * 2);
  DUMP("NB_CBK_SEARCHS_STAGE3", "Int8Array", silk_nb_cbk_searchs_stage3, SILK_PE_MAX_COMPLEX + 1);
  DUMP("TRANSITION_LP_B_Q28", "Int32Array", &silk_Transition_LP_B_Q28[0][0], TRANSITION_INT_NUM * TRANSITION_NB);
  DUMP("TRANSITION_LP_A_Q28", "Int32Array", &silk_Transition_LP_A_Q28[0][0], TRANSITION_INT_NUM * TRANSITION_NA);
  DUMP("RESAMPLER_2_3_COEFS_LQ", "Int16Array", silk_Resampler_2_3_COEFS_LQ, 6);
  DUMP("TARGET_RATE_NB_21", "Uint8Array", silk_TargetRate_NB_21, 117 - 10);
  DUMP("TARGET_RATE_MB_21", "Uint8Array", silk_TargetRate_MB_21, 165 - 10);
  DUMP("TARGET_RATE_WB_21", "Uint8Array", silk_TargetRate_WB_21, 201 - 10);
  return 0;
}
