#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <stdio.h>
#include <signal.h>
#include <errno.h>
#ifdef __linux__
#include <pthread.h>
#include <stdint.h>

static void *survive_leader(void *arg) {
    int gate = (int)(intptr_t)arg;
    char command;
    if (read(gate, &command, 1) != 1 || command != 'p') _exit(10);
    puts("alive");
    fflush(stdout);
    if (read(gate, &command, 1) != 1 || command != 'e') _exit(11);
    _exit(23);
}
#endif

int main(void) {
    int gate[2];
    if (pipe(gate) != 0) return 1;
    pid_t child = fork();
    if (child < 0) return 2;
    if (child == 0) {
        close(gate[1]);
#ifdef __linux__
        pthread_t survivor;
        if (pthread_create(&survivor, NULL, survive_leader, (void *)(intptr_t)gate[0])) _exit(9);
        pthread_exit(NULL);
#else
        char command;
        if (read(gate[0], &command, 1) != 1) _exit(3);
        _exit(23);
#endif
    }
    close(gate[0]);
    printf("%d\n", child);
    fflush(stdout);
    int command = getchar();
#ifdef __linux__
    if (command == 'p') {
        if (write(gate[1], "p", 1) != 1) return 12;
        command = getchar();
    }
#endif
    if (command != 'e') { kill(child, SIGKILL); waitpid(child, NULL, 0); return 4; }
    if (write(gate[1], "e", 1) != 1) return 5;
    close(gate[1]);
    siginfo_t observation;
    // Observe termination without consuming the child's kernel identity.
    while (waitid(P_PID, child, &observation, WEXITED | WNOWAIT) != 0) {
        if (errno != EINTR) return 6;
    }
    puts("zombie");
    fflush(stdout);
    if (getchar() != 'r') return 7;
    if (waitpid(child, NULL, 0) != child) return 8;
    return 0;
}
