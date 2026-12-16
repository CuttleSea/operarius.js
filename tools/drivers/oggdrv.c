/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* oggdrv — operarius.js Stage 5 reference driver for opusfile (Ogg Opus
   reading). Built by tools/fetch-reference.sh into the reference directory.

   oggdrv <file.opus> <out.f32>
     Opens the file with op_open_file() and reads it to the end with
     op_read_float() (48 kHz float, interleaved, the header's output gain
     applied). Writes the samples (little-endian float32) to <out.f32>, and
     a description to stdout, one "key value" per line:
       open <error code, 0 on success>        (nothing more on failure)
       links <count>
       serialno <the first link's serial number>
       head <version> <channels> <pre_skip> <input_sample_rate> <output_gain>
            <mapping_family> <stream_count> <coupled_count> <mapping...>
       vendor <hex>
       comment <hex>                           (once per comment)
       pcm_total <op_pcm_total(of, -1)>
       raw_total <op_raw_total(of, -1)>
       read <samples per channel> <link>       (once per op_read_float()
                                                call that returned samples;
                                                consecutive calls of the same
                                                link are merged)
       error <op_read_float() error code>      (once per negative return)
       samples <total samples per channel read>
     A link whose channel count differs from the first's is still written
     interleaved with its own channel count. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <opusfile.h>

static void hex(const char *key, const unsigned char *s, size_t n) {
  printf("%s ", key);
  for (size_t i = 0; i < n; i++) printf("%02x", s[i]);
  printf("\n");
}

#define BUF (120 * 48 * 8)

int main(int argc, char **argv) {
  int err = 0;
  OggOpusFile *of;
  FILE *out;
  static float pcm[BUF * 255 / 8 + 1];
  long long total = 0;
  int last_li = -2;
  long long run = 0;
  if (argc != 3) {
    fprintf(stderr, "usage: oggdrv <file.opus> <out.f32>\n");
    return 2;
  }
  of = op_open_file(argv[1], &err);
  printf("open %d\n", of ? 0 : err);
  if (!of) return 0;
  out = fopen(argv[2], "wb");
  if (!out) { perror(argv[2]); return 2; }
  {
    const OpusHead *h = op_head(of, 0);
    const OpusTags *t = op_tags(of, 0);
    printf("links %d\n", op_link_count(of));
    printf("serialno %u\n", (unsigned)op_serialno(of, 0));
    printf("head %d %d %u %u %d %d %d %d", h->version, h->channel_count, h->pre_skip,
           (unsigned)h->input_sample_rate, h->output_gain, h->mapping_family, h->stream_count, h->coupled_count);
    for (int i = 0; i < h->channel_count; i++) printf(" %d", h->mapping[i]);
    printf("\n");
    hex("vendor", (const unsigned char *)t->vendor, strlen(t->vendor));
    for (int i = 0; i < t->comments; i++) hex("comment", (const unsigned char *)t->user_comments[i], (size_t)t->comment_lengths[i]);
    printf("pcm_total %lld\n", (long long)op_pcm_total(of, -1));
    printf("raw_total %lld\n", (long long)op_raw_total(of, -1));
  }
  for (;;) {
    int li = -1;
    int ret = op_read_float(of, pcm, (int)(sizeof(pcm) / sizeof(pcm[0])), &li);
    if (ret == 0) break;
    if (ret < 0) {
      if (run) printf("read %lld %d\n", run, last_li);
      run = 0;
      last_li = -2;
      printf("error %d\n", ret);
      if (ret != OP_HOLE) break;
      continue;
    }
    {
      int ch = op_channel_count(of, li);
      fwrite(pcm, sizeof(float), (size_t)ret * (size_t)ch, out);
    }
    if (li != last_li && run) {
      printf("read %lld %d\n", run, last_li);
      run = 0;
    }
    last_li = li;
    run += ret;
    total += ret;
  }
  if (run) printf("read %lld %d\n", run, last_li);
  printf("samples %lld\n", total);
  fclose(out);
  op_free(of);
  return 0;
}
