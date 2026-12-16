#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef CLONE_NEWTIME
#define CLONE_NEWTIME 0x80
#endif

/* Fork into the namespace for children before starting a multithreaded reader. */
int main(int argc, char **argv) {
    if (argc < 3) return 2;
    if (unshare(CLONE_NEWTIME) < 0) { perror("unshare"); return 1; }
    int fd = open("/proc/self/timens_offsets", O_WRONLY | O_CLOEXEC);
    if (fd < 0) { perror("open timens_offsets"); return 1; }
    size_t length = strlen(argv[1]);
    if (write(fd, argv[1], length) != (ssize_t)length) { perror("write timens_offsets"); return 1; }
    if (close(fd) < 0) { perror("close timens_offsets"); return 1; }
    pid_t child = fork();
    if (child < 0) { perror("fork"); return 1; }
    if (child == 0) {
        execv(argv[2], argv + 2);
        perror("execv");
        _exit(1);
    }
    int status;
    while (waitpid(child, &status, 0) < 0) {
        if (errno == EINTR) continue;
        perror("waitpid");
        return 1;
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
