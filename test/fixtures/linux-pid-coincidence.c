#define _GNU_SOURCE
#include <errno.h>
#include <linux/sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

/* Run only in two fresh, nested PID namespaces. The child has the same
 * numeric PID in both, while procfs still belongs to the outer namespace. */
int main(int argc, char **argv) {
    if (argc < 2 || getpid() != 1) return 1;
#if defined(SYS_clone3) && defined(CLONE_ARGS_SIZE_VER1)
    pid_t ids[] = {41, 41};
    struct clone_args args = {
        .exit_signal = SIGCHLD, .set_tid = (uintptr_t)ids, .set_tid_size = 2
    };
    pid_t child = syscall(SYS_clone3, &args, sizeof(args));
    if (child == -1 && (errno == ENOSYS || errno == EPERM || errno == E2BIG)) return 77;
    if (child == -1) { perror("clone3"); return 1; }
    if (child == 0) {
        execv(argv[1], &argv[1]);
        _exit(1);
    }
    int status;
    while (waitpid(child, &status, 0) == -1) {
        if (errno != EINTR) return 1;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
#else
    (void)argv;
    return 77;
#endif
}
