/* SPDX-License-Identifier: LGPL-3.0-or-later */
/* ogglivedrv — operarius.js Stage 5.1 reference driver for opusfile reading
   a live (unseekable) stream. Built by tools/fetch-reference.sh into the
   reference directory.

   ogglivedrv <file.opus> <out.f32>
     Opens the file through op_open_callbacks() with a read callback only
     (no seek, no tell: opusfile's streaming mode, as for a network stream)
     and reads it to the end with op_read_float() (48 kHz float,
     interleaved, each link with its own channel count, the header's output
     gain applied). Writes the samples (little-endian float32) to <out.f32>,
     and a description to stdout, one "key value" per line:
       open <error code, 0 on success>        (nothing more on failure)
       link <index> <channels> <serial>       (when op_read_float() first
                                               returns samples of a link)
       read <samples per channel> <link>       (consecutive calls of the same
                                                link merged)
       error <op_read_float() error code>      (once per negative return;
                                                reading goes on after OP_HOLE)
       samples <total samples per channel read> */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <opusfile.h>

static int read_cb(void *stream, unsigned char *ptr, int nbytes) {
  return (int)fread(ptr, 1, (size_t)nbytes, (FILE *)stream);
}

#define BUF (120 * 48 * 8)

int main(int argc, char **argv) {
  int err = 0;
  OggOpusFile *of;
  FILE *in, *out;
  OpusFileCallbacks cb = { read_cb, NULL, NULL, NULL };
  static float pcm[BUF * 255 / 8 + 1];
  long long total = 0;
  int last_li = -2, seen_li = -1;
  long long run = 0;
  if (argc != 3) {
    fprintf(stderr, "usage: ogglivedrv <file.opus> <out.f32>\n");
    return 2;
  }
  in = fopen(argv[1], "rb");
  if (!in) { perror(argv[1]); return 2; }
  of = op_open_callbacks(in, &cb, NULL, 0, &err);
  printf("open %d\n", of ? 0 : err);
  if (!of) { fclose(in); return 0; }
  out = fopen(argv[2], "wb");
  if (!out) { perror(argv[2]); return 2; }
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
    if (li != seen_li) {
      if (run) printf("read %lld %d\n", run, last_li);
      run = 0;
      last_li = li;
      seen_li = li;
      printf("link %d %d %u\n", li, op_channel_count(of, li), (unsigned)op_serialno(of, li));
    }
    fwrite(pcm, sizeof(float), (size_t)ret * (size_t)op_channel_count(of, li), out);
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
  fclose(in);
  return 0;
}
