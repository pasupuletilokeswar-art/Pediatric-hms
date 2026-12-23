# AI-Powered Clinical Voice Assistant (Self-Hosted)

## Overview
- **Frontend**: `VoiceConsultationBar` in `Pediatric-hms/frontend/src/components/VoiceConsultationBar.tsx`, integrated into `DoctorPrescriptionPage.tsx`.
- **Backend**: `Pediatric-hms/backend/voice_consultation.py` and `Pediatric-hms/backend/routers/voice.py` (`/api/voice/health`, `/api/voice/transcribe-and-extract`).
- **Speech-to-Text**: Self-hosted `faster-whisper` (default `large-v3`, `vad_filter=True`, `task="translate"` for English, Telugu, Hindi, and mixed speech).
- **Clinical Extraction**: Local `Ollama` LLM (`qwen2.5:7b` by default) with strict JSON schema, deterministic validation, and pharmacy/lab master matching.

## Installation & Setup
1. **Install Python dependency**:
   ```bash
   pip install faster-whisper
   ```
2. **Install & run Ollama** (local LLM):
   ```bash
   ollama pull qwen2.5:7b
   ollama serve
   ```
3. **Optional Environment Variables** (`Pediatric-hms/backend/.env`):
   - `WHISPER_MODEL_SIZE=large-v3` (or `medium` / `small` for CPU-only machines)
   - `WHISPER_DEVICE=auto` (`cpu` or `cuda`)
   - `WHISPER_COMPUTE_TYPE=int8`
   - `OLLAMA_BASE_URL=http://127.0.0.1:11434`
   - `OLLAMA_MODEL=qwen2.5:7b`

## Current Environment Limitations
- `faster-whisper` and `ollama` are not pre-installed on this machine; `/api/voice/transcribe-and-extract` will return HTTP `503` until both are installed and running.
- Live transcript preview in the browser uses the Web Speech API (`SpeechRecognition`), which is supported in Chrome/Edge and gracefully skipped in unsupported browsers.
