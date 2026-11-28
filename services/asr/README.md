# ASR Service (`services/asr`)

## Overview
Shared local HTTP speech-to-text service hosting a single preloaded ASR model per process (`[app.py:app]`). Supports two selectable backends via `WORTLAUT_ASR_BACKEND` (`[app.py:resolve_asr_backend]`): `qwen3` (`Qwen/Qwen3-ASR-1.7B-hf` via Transformers/PyTorch, 30 languages, context prompt & language gating) and `parakeet` (`istupakov/parakeet-tdt-0.6b-v3-onnx` via `onnx-asr`/ONNX Runtime, 25 European languages, CPU INT8 or CUDA FP32). Ships two Python 3.14 container builds: `[Dockerfile]` (GPU + both backends) and `[Dockerfile.cpu]` (lightweight multi-arch CPU-only Parakeet ONNX).

## Interface
- **HTTP Endpoints (`[app.py:app]`)**:
  - `GET /health/live` (`[app.py:live]`): Liveness probe; returns `{"status": "alive"}` or `503` if `[app.py:accelerator_failed]` is set.
  - `GET /health/ready` (`[app.py:ready]`): Readiness probe; returns `503` while `[app.py:model]` is `None` or `[app.py:accelerator_failed]` is set, otherwise returns backend metadata (`status`, `backend`, `device`, `quantization`, `model`, `model_revision`, `supports_context_prompt`, `supported_languages`, `default_languages`).
  - `POST /v1/transcribe` (`[app.py:transcribe]`): Transcribes raw mono PCM16/16kHz audio body (`<= MAX_BYTES`) and returns `{job_id, pcm_sha256, text, language, words, truncated}`.
    - Headers: `Authorization: Bearer <WORTLAUT_ASR_TOKEN>`, `X-Job-Id` (64 lowercase hex chars), optional `X-Asr-Context-B64` (base64 UTF-8, max 2048 bytes header, normalized to 600 chars via `[app.py:_decode_context_header]`), `X-Primary-Language` (max 64 chars), `X-Asr-Languages` (max 512 chars).
- **Model Adapters & Core Functions**:
  - `[app.py:QwenASR]`: Transformers backend (`backend="qwen3"`, `supports_context_prompt=True`, `supported_languages=QWEN_ASR_LANGUAGES`); `transcribe(audio, *, context_prompt, primary_language, allowed_languages)`.
  - `[app.py:ParakeetASR]`: ONNX Runtime backend (`backend="parakeet"`, `supports_context_prompt=False`, `supported_languages=PARAKEET_ASR_LANGUAGES`); `transcribe(audio, *, context_prompt, primary_language, allowed_languages)`.
  - `[app.py:load_model]`, `[app.py:resolve_asr_backend]`, `[app.py:parse_allowed_languages]`, `[app.py:normalize_audio_rms]`, `[app.py:apply_language_step_gate]`, `[app.py:assemble_words]`, `[app.py:assemble_parakeet_words]`, `[app.py:infer]`, `[app.py:lifespan]`.
- **Configuration Environment Variables**:
  - `WORTLAUT_ASR_TOKEN` (required), `WORTLAUT_ASR_BACKEND` (`qwen3` | `parakeet`), `WORTLAUT_ASR_DEVICE` (`auto` | `cuda`/`gpu` | `cpu` | `mps`), `WORTLAUT_ASR_ALLOW_CPU` (`1`/`true`/`yes`), `WORTLAUT_ASR_QUANTIZATION` (`auto` | `bfloat16`/`float16`/`float32` | `int8`/`fp32`), `WORTLAUT_ASR_MODEL_REPO`, `WORTLAUT_ASR_MODEL_REVISION`, `WORTLAUT_ASR_LANGUAGES` (default `*`), `HF_HOME` / `XDG_CACHE_HOME`.
- **Container Entrypoints**:
  - `[Dockerfile]`: GPU image (`torch`, `transformers`, `onnx-asr`, `onnxruntime-gpu`, `nvidia-curand`), non-root UID `10001`, port `8000`, `uvicorn app:app --workers 1 --limit-concurrency 4 --timeout-graceful-shutdown 180`.
  - `[Dockerfile.cpu]`: CPU-only Parakeet image (`onnx-asr`, `onnxruntime`, no PyTorch/CUDA), defaults `WORTLAUT_ASR_BACKEND=parakeet`, `WORTLAUT_ASR_DEVICE=cpu`, `WORTLAUT_ASR_QUANTIZATION=int8`.

## Invariants
- **Fail-closed startup & auth**: `[app.py:lifespan]` raises `RuntimeError("ASR credential missing")` if `WORTLAUT_ASR_TOKEN` is unset. `[app.py:transcribe]` enforces constant-time bearer comparison (`secrets.compare_digest`) and validates `X-Job-Id` as exactly 64 lowercase hex characters (`401`/`400`).
- **Strict audio framing**: Body must be non-empty, even-length mono PCM16/16kHz (`400` otherwise) and strictly `<= MAX_BYTES` (`16000 * 2 * 32` = 32 s, `413` on overflow during streaming read).
- **Single-flight serialized inference**: `[app.py:infer]` acquires global non-blocking `[app.py:lock]`; concurrent requests immediately receive `429` with `Retry-After: 5`. Lock ownership stays with the synchronous threadpool execution even if the HTTP client disconnects.
- **Accelerator fault isolation**: Fatal PyTorch `AcceleratorError` or fatal ONNX CUDA/cuDNN/cuBLAS errors (`[app.py:_classify_onnx_gpu_error]`) permanently latch `[app.py:accelerator_failed]`, causing `/health/live`, `/health/ready`, and `/v1/transcribe` to return `503` so the orchestrator restarts the process. Transient GPU OOM clears CUDA cache (`torch.cuda.empty_cache`) and returns `503` with `Retry-After: 30` without latching failure.
- **No accidental CPU fallback**: In `auto` device mode, both `[app.py:_load_qwen3_model]` and `[app.py:_load_parakeet_model]` raise `RuntimeError` when no GPU is available unless `WORTLAUT_ASR_DEVICE=cpu` or `WORTLAUT_ASR_ALLOW_CPU=true`.
- **Audio leveling & boundary padding**: `[app.py:normalize_audio_rms]` lifts active speech toward `TARGET_RMS = 0.1` (-20 dBFS) capped at `+15 dB` (`MAX_NORMALIZE_GAIN`) and `-1 dBFS` peak (`PEAK_CEILING`), leaving silence below `MIN_ACTIVE_RMS = 0.002` untouched; both backends pad `0.3 s` (`PAD_SAMPLES = 4800`) of zero silence on both ends before inference.
- **Hallucination & script gating (Qwen3)**: `[app.py:apply_language_step_gate]` forces `None` (empty transcript) when acoustic probability mass on allowed languages (plus Dutch/Danish kin for German) is `< MIN_SPEECH_LANG_PROB` (`0.02`), suppresses short `< 3.5 s` cross-script CJK hallucinations in Latin-script meetings, biases logits toward `primary_language`, and masks non-Latin BPE tokens (`[app.py:QwenASR._scan_non_latin_script_token_ids]`) when Latin-only languages are active. Decoding is deterministic (`do_sample=False`) with hard token cap `PREFIX_TOKENS + ceil(duration * TOKENS_PER_SECOND)` (`truncated=True` if `<|im_end|>` is missing).
- **Word timing consistency (Parakeet)**: `[app.py:assemble_parakeet_words]` strips `pad_seconds`, clamps timestamps to `[0, duration]`, and enforces all-or-nothing word timing (strips `start`/`end` from all words if any word lacks valid timestamps).
- **Symlink-free ONNX cache**: `[app.py:_parakeet_local_dir]` downloads Parakeet external `.onnx.data` files into a flat `local_dir` under `HF_HOME`/`XDG_CACHE_HOME`/`/tmp` so ONNX Runtime >= 1.20 accepts external data weights.

## Side Effects
- **Model downloads & disk cache**: `[app.py:_load_qwen3_model]` (`AutoProcessor.from_pretrained`, `AutoModelForMultimodalLM.from_pretrained`) and `[app.py:_load_parakeet_model]` (`huggingface_hub.snapshot_download`) fetch pinned Hugging Face model revisions into `HF_HOME` (`/model-cache` in containers).
- **GPU/CPU memory & FFI**: Loads model weights into CUDA/MPS/CPU memory (`[app.py:_move_network_to_device]` clones safetensors mmap pages before CUDA copy); `[app.py:_cuda_device_present]` probes `libcuda.so.1` via `ctypes`; `[app.py:_load_parakeet_model]` invokes `onnxruntime.preload_dlls(cuda=True, cudnn=True)` on CUDA; `[app.py:infer]` calls `torch.cuda.empty_cache()` on OOM.
- **Process-global mutable state**: Mutates module globals `[app.py:model]`, `[app.py:lock]`, `[app.py:accelerator_failed]`, and `[app.py:QwenASR._forbidden_tensor_cache]`.

## Verification
- Run: `uv run --directory services/meeting pytest tests/test_gpu_service.py`
