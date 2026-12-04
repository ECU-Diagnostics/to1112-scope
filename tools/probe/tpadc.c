#include <stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <string.h>
int main(int c, char **v) {
  for (int k = 0; k < 2; k++) {
    int fd = open("/dev/tp_adc", k ? O_RDONLY : O_RDWR);
    unsigned char b[16]; memset(b, 0xee, sizeof b);
    int n = read(fd, b, 4);
    printf("mode %d fd %d read %d errno %d bytes %02x %02x %02x %02x\n", k, fd, n, n < 0 ? errno : 0, b[0], b[1], b[2], b[3]);
    n = read(fd, b, 16);
    printf("  read16 %d\n", n);
    close(fd);
  }
  return 0;
}
