#ifndef ASSISTANT_LOCAL_LLM_H
#define ASSISTANT_LOCAL_LLM_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// One tool-less text model per process. Every call is serialized by the shim.

typedef struct {
    double first_token_ms;
    double total_ms;
    int32_t prompt_tokens;
    int32_t generated_tokens;
    double tokens_per_second;
    int32_t context_tokens;
} assistant_llm_stats;

// Returns false to stop generation early.
typedef bool (*assistant_llm_piece_cb)(const char *piece, void *user);

int assistant_llm_load(const char *path, int32_t context_tokens, int32_t threads,
                       int32_t gpu_layers, char *error, size_t error_len);
bool assistant_llm_loaded(void);
int assistant_llm_generate(const char *system_prompt, const char *user_prompt,
                           int32_t max_tokens, assistant_llm_piece_cb on_piece,
                           void *user, assistant_llm_stats *stats, char *error,
                           size_t error_len);
void assistant_llm_cancel(void);
void assistant_llm_unload(void);

#ifdef __cplusplus
}
#endif

#endif
