#include "local_llm.h"

#include <llama.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_bool cancelled = false;
static struct llama_model *model = NULL;
static struct llama_context *context = NULL;
static bool backend_ready = false;

static void fail(char *error, size_t error_len, const char *message) {
    if (error && error_len) snprintf(error, error_len, "%s", message);
}

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static void release_locked(void) {
    if (context) llama_free(context);
    if (model) llama_model_free(model);
    context = NULL;
    model = NULL;
}

static void quiet_log(enum ggml_log_level level, const char *text, void *user) {
    (void)user;
    if (level == GGML_LOG_LEVEL_ERROR) fputs(text, stderr);
}

int assistant_llm_load(const char *path, int32_t context_tokens, int32_t threads,
                       int32_t gpu_layers, char *error, size_t error_len) {
    pthread_mutex_lock(&lock);
    if (!backend_ready) {
        llama_log_set(quiet_log, NULL);
        llama_backend_init();
        backend_ready = true;
    }
    release_locked();
    struct llama_model_params model_params = llama_model_default_params();
    model_params.n_gpu_layers = gpu_layers;
    model_params.use_mmap = true;
    model_params.use_mlock = false;
    model = llama_model_load_from_file(path, model_params);
    if (!model) {
        pthread_mutex_unlock(&lock);
        fail(error, error_len, "The on-device model file could not be loaded.");
        return -1;
    }
    struct llama_context_params context_params = llama_context_default_params();
    context_params.n_ctx = (uint32_t)context_tokens;
    context_params.n_batch = 512;
    context_params.n_ubatch = 512;
    context_params.n_threads = threads;
    context_params.n_threads_batch = threads;
    context_params.no_perf = true;
    context = llama_init_from_model(model, context_params);
    if (!context) {
        release_locked();
        pthread_mutex_unlock(&lock);
        fail(error, error_len, "The on-device model context could not be created.");
        return -1;
    }
    pthread_mutex_unlock(&lock);
    return 0;
}

bool assistant_llm_loaded(void) {
    pthread_mutex_lock(&lock);
    bool loaded = model != NULL && context != NULL;
    pthread_mutex_unlock(&lock);
    return loaded;
}

void assistant_llm_cancel(void) { atomic_store(&cancelled, true); }

void assistant_llm_unload(void) {
    atomic_store(&cancelled, true);
    pthread_mutex_lock(&lock);
    release_locked();
    pthread_mutex_unlock(&lock);
}

// Length of the longest prefix that ends on a complete UTF-8 sequence.
static size_t complete_utf8_prefix(const char *text, size_t len) {
    size_t i = len;
    size_t back = 0;
    while (i > 0 && back < 4) {
        unsigned char c = (unsigned char)text[i - 1];
        if ((c & 0xC0) != 0x80) {
            size_t need = c < 0x80 ? 1 : (c >> 5) == 0x6 ? 2 : (c >> 4) == 0xE ? 3 : (c >> 3) == 0x1E ? 4 : 1;
            return (back + 1 >= need) ? len : i - 1;
        }
        i--;
        back++;
    }
    return len;
}

int assistant_llm_generate(const char *system_prompt, const char *user_prompt,
                           int32_t max_tokens, assistant_llm_piece_cb on_piece,
                           void *user, assistant_llm_stats *stats, char *error,
                           size_t error_len) {
    pthread_mutex_lock(&lock);
    atomic_store(&cancelled, false);
    if (!model || !context) {
        pthread_mutex_unlock(&lock);
        fail(error, error_len, "The on-device model is not loaded.");
        return -1;
    }
    const struct llama_vocab *vocab = llama_model_get_vocab(model);
    const char *template_text = llama_model_chat_template(model, NULL);
    struct llama_chat_message messages[2];
    int message_count = 0;
    if (system_prompt && system_prompt[0]) messages[message_count++] = (struct llama_chat_message){"system", system_prompt};
    messages[message_count++] = (struct llama_chat_message){"user", user_prompt};
    int needed = llama_chat_apply_template(template_text, messages, message_count, true, NULL, 0);
    if (needed < 0) {
        pthread_mutex_unlock(&lock);
        fail(error, error_len, "The on-device model chat template is unsupported.");
        return -1;
    }
    // Qwen3's documented non-thinking form: an empty reasoning block is part of
    // the assistant prefix, so the model answers directly.
    const char *no_think = "<think>\n\n</think>\n\n";
    size_t prompt_len = (size_t)needed + strlen(no_think);
    char *prompt = malloc(prompt_len + 1);
    llama_chat_apply_template(template_text, messages, message_count, true, prompt, needed + 1);
    prompt[needed] = '\0';
    if (strstr(prompt, "<|im_start|>")) strcat(prompt, no_think);

    int32_t n_ctx = (int32_t)llama_n_ctx(context);
    int32_t token_cap = n_ctx;
    llama_token *tokens = malloc(sizeof(llama_token) * (size_t)token_cap);
    int32_t prompt_tokens = llama_tokenize(vocab, prompt, (int32_t)strlen(prompt), tokens, token_cap, true, true);
    free(prompt);
    if (prompt_tokens < 0 || prompt_tokens + max_tokens > n_ctx) {
        free(tokens);
        pthread_mutex_unlock(&lock);
        fail(error, error_len, "This prompt is too long for the on-device model's context.");
        return -1;
    }

    llama_memory_clear(llama_get_memory(context), true);
    struct llama_sampler_chain_params chain_params = llama_sampler_chain_default_params();
    chain_params.no_perf = true;
    struct llama_sampler *sampler = llama_sampler_chain_init(chain_params);
    llama_sampler_chain_add(sampler, llama_sampler_init_top_k(20));
    llama_sampler_chain_add(sampler, llama_sampler_init_top_p(0.8f, 1));
    llama_sampler_chain_add(sampler, llama_sampler_init_temp(0.7f));
    llama_sampler_chain_add(sampler, llama_sampler_init_dist(LLAMA_DEFAULT_SEED));

    double start = now_ms();
    double first_token = 0;
    int32_t generated = 0;
    int result = 0;
    char piece[256];
    char pending[1024];
    size_t pending_len = 0;
    struct llama_batch batch = llama_batch_get_one(tokens, prompt_tokens);
    llama_token next = 0;
    for (;;) {
        if (atomic_load(&cancelled)) { result = 1; break; }
        if (llama_decode(context, batch) != 0) {
            fail(error, error_len, "The on-device model stopped while decoding.");
            result = -1;
            break;
        }
        next = llama_sampler_sample(sampler, context, -1);
        if (llama_vocab_is_eog(vocab, next) || generated >= max_tokens) break;
        if (generated == 0) first_token = now_ms() - start;
        generated++;
        int n = llama_token_to_piece(vocab, next, piece, (int32_t)sizeof(piece), 0, false);
        if (n > 0 && pending_len + (size_t)n < sizeof(pending)) {
            memcpy(pending + pending_len, piece, (size_t)n);
            pending_len += (size_t)n;
            size_t ready = complete_utf8_prefix(pending, pending_len);
            if (ready > 0) {
                char out[1025];
                memcpy(out, pending, ready);
                out[ready] = '\0';
                memmove(pending, pending + ready, pending_len - ready);
                pending_len -= ready;
                if (on_piece && !on_piece(out, user)) { result = 1; break; }
            }
        }
        batch = llama_batch_get_one(&next, 1);
    }
    double total = now_ms() - start;
    llama_sampler_free(sampler);
    free(tokens);
    if (stats) {
        stats->first_token_ms = first_token;
        stats->total_ms = total;
        stats->prompt_tokens = prompt_tokens;
        stats->generated_tokens = generated;
        double decode_ms = total - first_token;
        stats->tokens_per_second = (generated > 1 && decode_ms > 0) ? (generated - 1) * 1000.0 / decode_ms : 0;
        stats->context_tokens = n_ctx;
    }
    pthread_mutex_unlock(&lock);
    if (result == 1) fail(error, error_len, "The on-device reply was cancelled.");
    return result;
}
