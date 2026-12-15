#include <pthread.h>
#include <pthread_np.h>
#include <stdio.h>

static void *hold_threads(void *main_tid) {
    printf("%d %d\n", *(int *)main_tid, pthread_getthreadid_np());
    fflush(stdout);
    getchar();
    return NULL;
}

int main(void) {
    int main_tid = pthread_getthreadid_np();
    pthread_t thread;
    if (pthread_create(&thread, NULL, hold_threads, &main_tid) != 0) return 1;
    return pthread_join(thread, NULL) != 0;
}
