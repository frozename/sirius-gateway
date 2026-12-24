# Local Splash with Qwen4

Set OPENAI_BASE_URL to the HTTP loopback endpoint on 127.0.0.1, configure
the OpenAI adapter credential for that endpoint and enable
SIRIUS_QWEN_SPLASH=1. Keep gateway authentication enabled. For large
requests, SIRIUS_BODY_LIMIT_BYTES controls the Fastify request size limit.
The default remains 1 MiB. Size the limit for the serialized request and
allow enough idle time for cold prefill.

Discovery expects the Splash-owned mlx-community/Qwen4-35B-A3B-4bit
model with max_model_len 524288. The previous Qwen4-35B-A3B-oQ4e-mtp
client identifier is a routing alias only. It does not describe the
quantization or prediction head in use.

Chat completions preserve assistant reasoning_content separately from
visible text and tool calls for this local target. Streaming clients
receive separate reasoning deltas and optional cache and reasoning counts.
Requests using chat_template_kwargs.reasoning_effort high with a 16384
token output limit default to a 12288 token thinking budget. An explicit
thinking_token_budget overrides this default. The server determines the
actual completion length. Saved reasoning uses context space on later
requests. Other OpenAI targets receive neither the replay field nor
the Splash thinking budget.

The same loopback configuration supports the mixed-precision Splash target
`local/Qwen4-35B-A3B-oQ4e-mtp`. It also requires Splash ownership and
524288 tokens for discovery. Deploy one target at a time so that the
legacy alias resolves to one model. Both profiles use DFlash2.

The local Splash route also recognizes Jundot/Qwen4-35B-A3B-oQ4h-mtp
with oQh v2 weights. The Pi alias is unchanged. Check the backend model
ID to determine the active checkpoint.
