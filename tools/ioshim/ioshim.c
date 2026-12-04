/* LD_PRELOAD ioctl logger for phoenix (glibc 2.23, armv5). Freestanding: raw syscalls, no libc.
 * Logs I2C_RDWR (0x707) messages and spidev ioctls ('k') to $IOSHIM_LOG (default /dso/etc/ours/tr/io.log).
 * Build: armv5l-linux-musleabi-gcc -O2 -fPIC -shared -nostdlib -o ioshim.so ioshim.c */
typedef unsigned char u8; typedef unsigned short u16; typedef unsigned int u32; typedef unsigned long long u64;

extern int *__errno_location(void);   /* resolved from glibc at runtime */

static long sc3(long n, long a, long b, long c) {
  register long r7 asm("r7") = n; register long r0 asm("r0") = a; register long r1 asm("r1") = b; register long r2 asm("r2") = c;
  asm volatile("svc 0" : "+r"(r0) : "r"(r7), "r"(r1), "r"(r2) : "memory");
  return r0;
}
#define NR_write 4
#define NR_open 5
#define NR_ioctl 54
#define NR_gettid 224
#define NR_clock_gettime 263

static int logfd = -1, nrec = 0;
#define MAXREC 30000

struct i2c_msg { u16 addr, flags, len; u8 *buf; };
struct i2c_rdwr { struct i2c_msg *msgs; u32 nmsgs; };
struct spi_tr { u64 tx, rx; u32 len, speed; u16 delay; u8 bits, cs_change, txn, rxn, wdelay, pad; };

static char *hx(char *p, u32 v, int digits) {
  for (int i = digits - 1; i >= 0; i--) { u32 d = (v >> (i * 4)) & 15; *p++ = d < 10 ? '0' + d : 'a' + d - 10; }
  return p;
}
static char *str(char *p, const char *s) { while (*s) *p++ = *s++; return p; }
static char *bytes(char *p, const u8 *b, u32 n, u32 cap) {
  if (!b) return str(p, "-");
  if (n > cap) n = cap;
  for (u32 i = 0; i < n; i++) p = hx(p, b[i], 2);
  return p;
}
static char *head(char *p, const char *tag) {
  struct { long s, ns; } ts;
  sc3(NR_clock_gettime, 1, (long)&ts, 0);
  p = hx(p, ts.s, 5); *p++ = '.'; p = hx(p, ts.ns, 8); *p++ = ' ';
  p = hx(p, sc3(NR_gettid, 0, 0, 0), 4); *p++ = ' ';
  return str(p, tag);
}
static void emit(char *buf, char *p) {
  if (logfd < 0) {
    logfd = sc3(NR_open, (long)"/dso/etc/ours/tr/io.log", 01 | 0100 | 02000 | 0400000, 0644); /* WRONLY|CREAT|APPEND|CLOEXEC */
    if (logfd < 0) return;
  }
  *p++ = '\n';
  sc3(NR_write, logfd, (long)buf, p - buf);
  nrec++;
}

int ioctl(int fd, unsigned long req, void *arg) {
  long r = sc3(NR_ioctl, fd, req, (long)arg);
  int is_i2c = req == 0x707, is_spi = ((req >> 8) & 0xff) == 0x6b;
  if ((is_i2c || is_spi) && nrec < MAXREC) {
    char buf[9200], *p = buf;
    if (is_i2c && arg) {
      struct i2c_rdwr *d = arg;
      p = head(p, "I2C r="); p = hx(p, r, 2);
      for (u32 i = 0; i < d->nmsgs && i < 8; i++) {
        struct i2c_msg *m = &d->msgs[i];
        *p++ = ' '; p = hx(p, m->addr, 2); *p++ = (m->flags & 1) ? 'R' : 'W'; p = bytes(p, m->buf, m->len, 32);
      }
    } else if (is_spi && ((req >> 30) & 1) && (req & 0xff) == 0 && arg) {
      u32 n = ((req >> 16) & 0x3fff) / 32;
      struct spi_tr *t = arg;
      p = head(p, "SPI r="); p = hx(p, r, 4);
      for (u32 i = 0; i < n && i < 2; i++) {
        *p++ = ' '; p = hx(p, t[i].len, 4); *p++ = 'c'; p = hx(p, t[i].cs_change, 1); *p++ = ':';
        p = bytes(p, (u8 *)(u32)t[i].tx, t[i].len, t[i].rx ? 40 : 4200); *p++ = '/';
        p = bytes(p, (u8 *)(u32)t[i].rx, t[i].len, 40);
      }
    } else {
      p = head(p, "SPIX req="); p = hx(p, req, 8); p = str(p, " r="); p = hx(p, r, 4);
      if (arg) { p = str(p, " v="); p = hx(p, *(u32 *)arg, 8); }
    }
    emit(buf, p);
  }
  if (r < 0 && r > -4096) { *__errno_location() = -r; return -1; }
  return r;
}
