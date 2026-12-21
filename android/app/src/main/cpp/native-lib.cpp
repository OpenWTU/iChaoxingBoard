#include <jni.h>
#include <atomic>
#include <cstdlib>
#include <cstring>
#include <pthread.h>
#include <unistd.h>
#include <android/log.h>
#include "node.h"

static const char *TAG = "ChaoxingNode";
static int pipe_stdout[2] = {-1, -1};
static int pipe_stderr[2] = {-1, -1};
static std::atomic_bool g_log_redirected{false};

static void *redirect_stderr(void *) {
    char buf[4096];
    ssize_t n;
    while ((n = read(pipe_stderr[0], buf, sizeof(buf) - 1)) > 0) {
        if (buf[n - 1] == '\n') --n;
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_ERROR, TAG, buf);
    }
    return nullptr;
}

static void *redirect_stdout(void *) {
    char buf[4096];
    ssize_t n;
    while ((n = read(pipe_stdout[0], buf, sizeof(buf) - 1)) > 0) {
        if (buf[n - 1] == '\n') --n;
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_INFO, TAG, buf);
    }
    return nullptr;
}

static int start_log_redirect() {
    bool expected = false;
    if (!g_log_redirected.compare_exchange_strong(expected, true)) {
        return 0;
    }
    setvbuf(stdout, nullptr, _IOLBF, 0);
    if (pipe(pipe_stdout) == -1) return -1;
    dup2(pipe_stdout[1], STDOUT_FILENO);
    close(pipe_stdout[1]);
    pipe_stdout[1] = -1;

    setvbuf(stderr, nullptr, _IOLBF, 0);
    if (pipe(pipe_stderr) == -1) return -1;
    dup2(pipe_stderr[1], STDERR_FILENO);
    close(pipe_stderr[1]);
    pipe_stderr[1] = -1;

    pthread_t out_thread, err_thread;
    if (pthread_create(&out_thread, nullptr, redirect_stdout, nullptr) != 0) return -1;
    pthread_detach(out_thread);
    if (pthread_create(&err_thread, nullptr, redirect_stderr, nullptr) != 0) return -1;
    pthread_detach(err_thread);
    return 0;
}

extern "C" JNIEXPORT jint JNICALL
Java_cn_openwtu_ichaoxingboard_NodeRunner_startNodeWithArguments(
        JNIEnv *env, jobject /* this */, jobjectArray arguments) {
    if (arguments == nullptr) return -1;
    jsize argc = env->GetArrayLength(arguments);
    if (argc <= 0) return -1;

    size_t bytes = 0;
    for (jsize i = 0; i < argc; i++) {
        auto jarg = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        if (jarg != nullptr) {
            const char *arg = env->GetStringUTFChars(jarg, nullptr);
            if (arg) {
                bytes += strlen(arg) + 1;
                env->ReleaseStringUTFChars(jarg, arg);
            } else {
                bytes += 1;
            }
            env->DeleteLocalRef(jarg);
        } else {
            bytes += 1;
        }
    }
    if (bytes == 0) bytes = 1;

    char *buffer = static_cast<char *>(calloc(bytes, sizeof(char)));
    if (!buffer) return -1;
    char **argv = static_cast<char **>(calloc(static_cast<size_t>(argc) + 1, sizeof(char *)));
    if (!argv) { free(buffer); return -1; }

    char *cursor = buffer;
    for (jsize i = 0; i < argc; i++) {
        auto jarg = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        argv[i] = cursor;
        if (jarg != nullptr) {
            const char *arg = env->GetStringUTFChars(jarg, nullptr);
            if (arg) {
                size_t len = strlen(arg);
                memcpy(cursor, arg, len + 1);
                cursor += len + 1;
                env->ReleaseStringUTFChars(jarg, arg);
            } else {
                *cursor++ = '\0';
            }
            env->DeleteLocalRef(jarg);
        } else {
            *cursor++ = '\0';
        }
    }
    argv[argc] = nullptr;

    if (start_log_redirect() == -1) {
        __android_log_write(ANDROID_LOG_ERROR, TAG, "failed to redirect Node logs");
    }
    int result = node::Start(static_cast<int>(argc), argv);
    free(argv);
    free(buffer);
    return result;
}
