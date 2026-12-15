#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

struct child_args { const char *fifo; int ready; int signal_number; int code; pid_t owner; };

static int child(void *value) {
    struct child_args *args = value;
    if (args->owner && (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != args->owner)) _exit(94);
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    // The adopting Node process owns the peer of descriptor 3. Its exit
    // wakes the adopted child even before the first command is written.
    int gate = args->fifo ? open(args->fifo, O_RDWR | O_CLOEXEC) : 3;
    if (gate < 0) _exit(90);
    if (write(args->ready, "r", 1) != 1) _exit(91);
    close(args->ready);
    char command;
    if (read(gate, &command, 1) != 1 || command != 'e') _exit(92);
    close(gate);
    if (args->signal_number) {
        signal(args->signal_number, SIG_DFL);
        kill(getpid(), args->signal_number);
        _exit(93);
    }
    _exit(args->code);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--probe-observation") == 0) {
        siginfo_t info = {0};
        int rc = waitid(P_ALL, 0, &info, WEXITED | WNOWAIT | WNOHANG | __WALL);
        if (rc == 0 || errno == ECHILD) puts("supported");
        else if (errno == EINVAL) puts("unsupported");
        else { perror("waitid capability"); return 11; }
        return 0;
    }
    if (argc == 5 && strcmp(argv[1], "--trace") == 0) {
        const pid_t parent = getpid();
        const pid_t pid = fork();
        if (pid < 0) return 9;
        if (pid == 0) {
            if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != parent ||
                ptrace(PTRACE_TRACEME, 0, NULL, NULL) != 0) _exit(94);
            raise(SIGSTOP);
            _exit(42);
        }
        siginfo_t info = {0};
        if (waitid(P_PID, pid, &info, WEXITED | WSTOPPED | WNOWAIT) == 0 &&
            info.si_pid == pid && info.si_code == CLD_TRAPPED) {
            char number[32];
            snprintf(number, sizeof(number), "%d", pid);
            execl(argv[2], argv[2], argv[3], argv[4], number, (char *)NULL);
        }
        // waitid used WNOWAIT, so this child still belongs to us.
        kill(pid, SIGKILL);
        waitpid(pid, NULL, __WALL);
        return 10;
    }
    int launch = argc == 7 && strcmp(argv[1], "--launch") == 0;
    if (!launch && !(argc == 3 && strcmp(argv[1], "--adopt") == 0)) return 2;
    const char *fifo = launch ? argv[2] : NULL;
    if (fifo && mkfifo(fifo, 0600) != 0) return 3;
    int ready[2];
    if (pipe(ready) != 0) return 4;
    int signal_number = 0;
    if (!launch) {
        if (strcmp(argv[2], "signal") == 0) signal_number = SIGTERM;
        if (strcmp(argv[2], "rtmin") == 0) signal_number = SIGRTMIN;
        if (strcmp(argv[2], "rtmax") == 0) signal_number = SIGRTMAX;
    }
    struct child_args args = { fifo, ready[1], signal_number, launch ? 42 : 23, launch ? getpid() : 0 };
    pid_t pid;
    if (launch) {
        // No exit signal: __WALL is required. Exec keeps this direct child
        // attached to the same parent PID without reparenting it to SIGCHLD.
        void *stack = malloc(1024 * 1024);
        if (!stack) return 5;
        pid = clone(child, (char *)stack + 1024 * 1024, 0, &args);
    } else {
        pid = fork();
        if (pid == 0) child(&args);
    }
    if (pid < 0) return 6;
    close(ready[1]);
    char response;
    if (read(ready[0], &response, 1) != 1 || response != 'r') return 7;
    close(ready[0]);
    if (launch) {
        char number[32];
        snprintf(number, sizeof(number), "%d", pid);
        char *command[] = { argv[3], argv[4], argv[5], argv[6], number, argv[2], NULL };
        execv(argv[3], command);
        kill(pid, SIGKILL);
        waitpid(pid, NULL, __WALL);
        return 8;
    }
    printf("%d %d\n", pid, signal_number);
    fflush(stdout);
    // The blocked grandchild is now adopted by the Node subreaper.
    return 0;
}
