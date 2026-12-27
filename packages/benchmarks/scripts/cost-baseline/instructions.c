/*
 * A Node.js addon that returns this thread's retired user-space instructions.
 * Build: see README.md. Returns -1 where the kernel offers no counter.
 */
#define _GNU_SOURCE
#include <linux/perf_event.h>
#include <node_api.h>
#include <stdint.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static int counter = -2;

static napi_value read_counter(napi_env env, napi_callback_info info) {
  (void)info;
  if (counter == -2) {
    struct perf_event_attr attributes;
    memset(&attributes, 0, sizeof attributes);
    attributes.type = PERF_TYPE_HARDWARE;
    attributes.size = sizeof attributes;
    attributes.config = PERF_COUNT_HW_INSTRUCTIONS;
    attributes.exclude_kernel = 1;
    attributes.exclude_hv = 1;
    counter = (int)syscall(SYS_perf_event_open, &attributes, 0, -1, -1, 0);
  }
  int64_t value = -1;
  if (counter >= 0 && read(counter, &value, sizeof value) != sizeof value)
    value = -1;
  napi_value result;
  napi_create_double(env, (double)value, &result);
  return result;
}

NAPI_MODULE_INIT() {
  (void)exports;
  napi_value function;
  napi_create_function(env, "instructions", NAPI_AUTO_LENGTH, read_counter,
                       NULL, &function);
  return function;
}
