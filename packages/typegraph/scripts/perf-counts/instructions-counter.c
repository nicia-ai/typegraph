#define _GNU_SOURCE
#include <errno.h>
#include <linux/perf_event.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int pipefd[2];
  if (pipe(pipefd) != 0) { perror("pipe"); return 2; }
  pid_t child = fork();
  if (child < 0) { perror("fork"); return 2; }
  if (child == 0) {
    char start;
    close(pipefd[1]);
    if (read(pipefd[0], &start, 1) != 1) _exit(127);
    close(pipefd[0]);
    execvp(argv[1], argv + 1);
    _exit(127);
  }
  close(pipefd[0]);
  struct perf_event_attr attr;
  memset(&attr, 0, sizeof(attr));
  attr.size = sizeof(attr);
  attr.type = PERF_TYPE_HARDWARE;
  attr.config = PERF_COUNT_HW_INSTRUCTIONS;
  attr.disabled = 1;
  attr.exclude_kernel = 1;
  attr.exclude_hv = 1;
  attr.inherit = 0;
  attr.enable_on_exec = 1;
  attr.read_format = PERF_FORMAT_TOTAL_TIME_ENABLED | PERF_FORMAT_TOTAL_TIME_RUNNING;
  int counter = syscall(SYS_perf_event_open, &attr, child, -1, -1, 0);
  if (counter < 0) {
    perror("perf_event_open");
    close(pipefd[1]);
    waitpid(child, NULL, 0);
    return 2;
  }
  if (write(pipefd[1], "x", 1) != 1) { perror("start"); return 2; }
  close(pipefd[1]);
  int status;
  if (waitpid(child, &status, 0) != child) { perror("waitpid"); return 2; }
  uint64_t result[3];
  if (read(counter, result, sizeof(result)) != sizeof(result)) {
    perror("counter read");
    return 2;
  }
  close(counter);
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    fprintf(stderr, "counter child failed: %d\n", status);
    return 2;
  }
  if (result[2] < result[1]) {
    fprintf(stderr, "instruction counter was multiplexed: running %llu < enabled %llu\n",
      (unsigned long long)result[2], (unsigned long long)result[1]);
    return 2;
  }
  printf("ICOUNT %llu\n", (unsigned long long)result[0]);
  return 0;
}
