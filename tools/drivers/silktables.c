/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* silktables — operarius.js Stage 3 table dumper. Prints the SILK decoder
   tables of the reference libopus as a JavaScript module body: entropy
   coding tables, codebooks (NLSF, LTP, pitch contours), gain/LSF/stereo
   tables and the resampler coefficients. tools/gen-silk-tables.mjs writes it
   to silk/tables.js. Built by tools/fetch-reference.sh against libopus.a. */
#include <stdio.h>
#include "main.h"
#include "tables.h"
#include "pitch_est_defines.h"
#include "resampler_rom.h"

static void ints(const char *name, const char *type, const long *v, int n) {
  printf("export const %s = new %s([", name, type);
  for (int i = 0; i < n; i++) printf("%s%s%ld", i ? "," : "", i % 16 ? " " : "\n  ", v[i]);
  printf("\n]);\n");
}
static long buf[4096];
#define DUMP(name, type, arr, n) do { \
  for (int i_ = 0; i_ < (n); i_++) buf[i_] = (long)(arr)[i_]; \
  ints(name, type, buf, (n)); } while (0)

static void nlsf_cb(const char *name, const silk_NLSF_CB_struct *cb) {
  char n[96];
  int nv = cb->nVectors, o = cb->order;
  printf("// %s: %d vectors, order %d\n", name, nv, o);
  sprintf(n, "%s_CB1_NLSF_Q8", name); DUMP(n, "Uint8Array", cb->CB1_NLSF_Q8, nv * o);
  sprintf(n, "%s_CB1_WGHT_Q9", name); DUMP(n, "Int16Array", cb->CB1_Wght_Q9, nv * o);
  sprintf(n, "%s_CB1_ICDF", name); DUMP(n, "Uint8Array", cb->CB1_iCDF, 2 * nv);
  sprintf(n, "%s_PRED_Q8", name); DUMP(n, "Uint8Array", cb->pred_Q8, 2 * (o - 1));
  sprintf(n, "%s_EC_SEL", name); DUMP(n, "Uint8Array", cb->ec_sel, nv * o / 2);
  sprintf(n, "%s_EC_ICDF", name); DUMP(n, "Uint8Array", cb->ec_iCDF, 72);
  sprintf(n, "%s_DELTA_MIN_Q15", name); DUMP(n, "Int16Array", cb->deltaMin_Q15, o + 1);
  printf("export const %s = { nVectors: %d, order: %d, quantStepSize_Q16: %d, invQuantStepSize_Q6: %d,\n"
         "  CB1_NLSF_Q8: %s_CB1_NLSF_Q8, CB1_Wght_Q9: %s_CB1_WGHT_Q9, CB1_iCDF: %s_CB1_ICDF, pred_Q8: %s_PRED_Q8,\n"
         "  ec_sel: %s_EC_SEL, ec_iCDF: %s_EC_ICDF, deltaMin_Q15: %s_DELTA_MIN_Q15 };\n",
         name, nv, o, cb->quantStepSize_Q16, cb->invQuantStepSize_Q6, name, name, name, name, name, name, name);
}

int main(void) {
  DUMP("GAIN_ICDF", "Uint8Array", &silk_gain_iCDF[0][0], 3 * N_LEVELS_QGAIN / 8);
  DUMP("DELTA_GAIN_ICDF", "Uint8Array", silk_delta_gain_iCDF, MAX_DELTA_GAIN_QUANT - MIN_DELTA_GAIN_QUANT + 1);
  DUMP("PITCH_LAG_ICDF", "Uint8Array", silk_pitch_lag_iCDF, 2 * (PITCH_EST_MAX_LAG_MS - PITCH_EST_MIN_LAG_MS));
  DUMP("PITCH_DELTA_ICDF", "Uint8Array", silk_pitch_delta_iCDF, 21);
  DUMP("PITCH_CONTOUR_ICDF", "Uint8Array", silk_pitch_contour_iCDF, 34);
  DUMP("PITCH_CONTOUR_NB_ICDF", "Uint8Array", silk_pitch_contour_NB_iCDF, 11);
  DUMP("PITCH_CONTOUR_10_MS_ICDF", "Uint8Array", silk_pitch_contour_10_ms_iCDF, 12);
  DUMP("PITCH_CONTOUR_10_MS_NB_ICDF", "Uint8Array", silk_pitch_contour_10_ms_NB_iCDF, 3);
  DUMP("PULSES_PER_BLOCK_ICDF", "Uint8Array", &silk_pulses_per_block_iCDF[0][0], N_RATE_LEVELS * (SILK_MAX_PULSES + 2));
  DUMP("RATE_LEVELS_ICDF", "Uint8Array", &silk_rate_levels_iCDF[0][0], 2 * (N_RATE_LEVELS - 1));
  DUMP("SHELL_CODE_TABLE0", "Uint8Array", silk_shell_code_table0, 152);
  DUMP("SHELL_CODE_TABLE1", "Uint8Array", silk_shell_code_table1, 152);
  DUMP("SHELL_CODE_TABLE2", "Uint8Array", silk_shell_code_table2, 152);
  DUMP("SHELL_CODE_TABLE3", "Uint8Array", silk_shell_code_table3, 152);
  DUMP("SHELL_CODE_TABLE_OFFSETS", "Uint8Array", silk_shell_code_table_offsets, SILK_MAX_PULSES + 1);
  DUMP("LSB_ICDF", "Uint8Array", silk_lsb_iCDF, 2);
  DUMP("SIGN_ICDF", "Uint8Array", silk_sign_iCDF, 42);
  DUMP("UNIFORM3_ICDF", "Uint8Array", silk_uniform3_iCDF, 3);
  DUMP("UNIFORM4_ICDF", "Uint8Array", silk_uniform4_iCDF, 4);
  DUMP("UNIFORM5_ICDF", "Uint8Array", silk_uniform5_iCDF, 5);
  DUMP("UNIFORM6_ICDF", "Uint8Array", silk_uniform6_iCDF, 6);
  DUMP("UNIFORM8_ICDF", "Uint8Array", silk_uniform8_iCDF, 8);
  DUMP("NLSF_EXT_ICDF", "Uint8Array", silk_NLSF_EXT_iCDF, 7);
  DUMP("LTP_PER_INDEX_ICDF", "Uint8Array", silk_LTP_per_index_iCDF, 3);
  for (int k = 0; k < NB_LTP_CBKS; k++) {
    char n[64];
    int sz = silk_LTP_vq_sizes[k];
    sprintf(n, "LTP_GAIN_ICDF_%d", k); DUMP(n, "Uint8Array", silk_LTP_gain_iCDF_ptrs[k], sz);
    sprintf(n, "LTP_VQ_Q7_%d", k); DUMP(n, "Int8Array", silk_LTP_vq_ptrs_Q7[k], sz * LTP_ORDER);
  }
  printf("export const LTP_GAIN_ICDF_PTRS = [LTP_GAIN_ICDF_0, LTP_GAIN_ICDF_1, LTP_GAIN_ICDF_2];\n");
  printf("export const LTP_VQ_PTRS_Q7 = [LTP_VQ_Q7_0, LTP_VQ_Q7_1, LTP_VQ_Q7_2];\n");
  DUMP("LTPSCALE_ICDF", "Uint8Array", silk_LTPscale_iCDF, 3);
  DUMP("LTPSCALES_TABLE_Q14", "Int16Array", silk_LTPScales_table_Q14, 3);
  DUMP("TYPE_OFFSET_VAD_ICDF", "Uint8Array", silk_type_offset_VAD_iCDF, 4);
  DUMP("TYPE_OFFSET_NO_VAD_ICDF", "Uint8Array", silk_type_offset_no_VAD_iCDF, 2);
  DUMP("STEREO_PRED_QUANT_Q13", "Int16Array", silk_stereo_pred_quant_Q13, STEREO_QUANT_TAB_SIZE);
  DUMP("STEREO_PRED_JOINT_ICDF", "Uint8Array", silk_stereo_pred_joint_iCDF, 25);
  DUMP("STEREO_ONLY_CODE_MID_ICDF", "Uint8Array", silk_stereo_only_code_mid_iCDF, 2);
  DUMP("LBRR_FLAGS_2_ICDF", "Uint8Array", silk_LBRR_flags_iCDF_ptr[0], 3);
  DUMP("LBRR_FLAGS_3_ICDF", "Uint8Array", silk_LBRR_flags_iCDF_ptr[1], 7);
  printf("export const LBRR_FLAGS_ICDF_PTR = [LBRR_FLAGS_2_ICDF, LBRR_FLAGS_3_ICDF];\n");
  DUMP("NLSF_INTERPOLATION_FACTOR_ICDF", "Uint8Array", silk_NLSF_interpolation_factor_iCDF, 5);
  DUMP("QUANTIZATION_OFFSETS_Q10", "Int16Array", &silk_Quantization_Offsets_Q10[0][0], 4);
  DUMP("LSF_COS_TAB_FIX_Q12", "Int16Array", silk_LSFCosTab_FIX_Q12, LSF_COS_TAB_SZ_FIX + 1);
  DUMP("CB_LAGS_STAGE2", "Int8Array", &silk_CB_lags_stage2[0][0], PE_MAX_NB_SUBFR * PE_NB_CBKS_STAGE2_EXT);
  DUMP("CB_LAGS_STAGE3", "Int8Array", &silk_CB_lags_stage3[0][0], PE_MAX_NB_SUBFR * PE_NB_CBKS_STAGE3_MAX);
  DUMP("CB_LAGS_STAGE2_10_MS", "Int8Array", &silk_CB_lags_stage2_10_ms[0][0], (PE_MAX_NB_SUBFR >> 1) * PE_NB_CBKS_STAGE2_10MS);
  DUMP("CB_LAGS_STAGE3_10_MS", "Int8Array", &silk_CB_lags_stage3_10_ms[0][0], (PE_MAX_NB_SUBFR >> 1) * PE_NB_CBKS_STAGE3_10MS);
  nlsf_cb("NLSF_CB_NB_MB", &silk_NLSF_CB_NB_MB);
  nlsf_cb("NLSF_CB_WB", &silk_NLSF_CB_WB);
  DUMP("RESAMPLER_3_4_COEFS", "Int16Array", silk_Resampler_3_4_COEFS, 2 + 3 * RESAMPLER_DOWN_ORDER_FIR0 / 2);
  DUMP("RESAMPLER_2_3_COEFS", "Int16Array", silk_Resampler_2_3_COEFS, 2 + 2 * RESAMPLER_DOWN_ORDER_FIR0 / 2);
  DUMP("RESAMPLER_1_2_COEFS", "Int16Array", silk_Resampler_1_2_COEFS, 2 + RESAMPLER_DOWN_ORDER_FIR1 / 2);
  DUMP("RESAMPLER_1_3_COEFS", "Int16Array", silk_Resampler_1_3_COEFS, 2 + RESAMPLER_DOWN_ORDER_FIR2 / 2);
  DUMP("RESAMPLER_1_4_COEFS", "Int16Array", silk_Resampler_1_4_COEFS, 2 + RESAMPLER_DOWN_ORDER_FIR2 / 2);
  DUMP("RESAMPLER_1_6_COEFS", "Int16Array", silk_Resampler_1_6_COEFS, 2 + RESAMPLER_DOWN_ORDER_FIR2 / 2);
  DUMP("RESAMPLER_FRAC_FIR_12", "Int16Array", &silk_resampler_frac_FIR_12[0][0], 12 * RESAMPLER_ORDER_FIR_12 / 2);
  DUMP("RESAMPLER_UP2_HQ_0", "Int16Array", silk_resampler_up2_hq_0, 3);
  DUMP("RESAMPLER_UP2_HQ_1", "Int16Array", silk_resampler_up2_hq_1, 3);
  return 0;
}
