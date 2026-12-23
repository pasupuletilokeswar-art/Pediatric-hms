"""Self-hosted clinical voice transcription (Faster-Whisper) and structured extraction (Ollama)."""
from __future__ import annotations

import json
import os
import re
import tempfile
import urllib.error
import urllib.request
from typing import Any

from sqlalchemy import text

WHISPER_MODEL_SIZE = os.getenv("WHISPER_MODEL_SIZE", "large-v3")
WHISPER_DEVICE = os.getenv("WHISPER_DEVICE", "auto")
WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://127.0.0.1:11434").rstrip("/")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5:7b")
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "http://192.168.1.100:8700/v1").rstrip("/")
LLM_MODEL = os.getenv("LLM_MODEL", "qwen3-vl-8b")

_whisper_model: Any = None


def get_voice_health() -> dict[str, Any]:
    """Return availability of Faster-Whisper and Ollama without making paid API calls."""
    whisper_available = False
    whisper_error: str | None = None
    try:
        import faster_whisper  # noqa: F401
        whisper_available = True
    except Exception as exc:
        whisper_error = f"faster-whisper not installed: {exc}"

    ollama_available = False
    ollama_error: str | None = None
    try:
        req = urllib.request.Request(f"{LLM_BASE_URL}/models", method="GET")
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            if resp.status == 200:
                ollama_available = True
    except Exception as exc:
        ollama_error = f"LLM endpoint unreachable at {LLM_BASE_URL}: {exc}"

    return {
        "whisper_available": whisper_available,
        "whisper_model": WHISPER_MODEL_SIZE,
        "whisper_error": whisper_error,
        "ollama_available": ollama_available,
        "ollama_model": OLLAMA_MODEL,
        "ollama_base_url": OLLAMA_BASE_URL,
        "ollama_error": ollama_error,
    }


def _load_whisper_model():
    global _whisper_model
    if _whisper_model is None:
        from faster_whisper import WhisperModel
        _whisper_model = WhisperModel(
            WHISPER_MODEL_SIZE,
            device=WHISPER_DEVICE,
            compute_type=WHISPER_COMPUTE_TYPE,
        )
    return _whisper_model


def transcribe_audio_bytes(audio_bytes: bytes, suffix: str = ".webm", language: str = "auto") -> dict[str, Any]:
    """Transcribe audio bytes to English using Faster-Whisper with VAD and immediate temp-file cleanup."""
    if not audio_bytes:
        raise ValueError("Empty audio recording.")

    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        model = _load_whisper_model()
        lang_arg = None if language in ("auto", "", None) else language
        segments_iter, info = model.transcribe(
            tmp_path,
            language=lang_arg,
            task="translate",  # Outputs English for English, Telugu, Hindi, and mixed speech
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
        )
        segments = []
        texts = []
        for seg in segments_iter:
            seg_text = (seg.text or "").strip()
            if seg_text:
                segments.append({
                    "start": round(float(seg.start), 2),
                    "end": round(float(seg.end), 2),
                    "text": seg_text,
                })
                texts.append(seg_text)
        return {
            "transcript": " ".join(texts).strip(),
            "detected_language": getattr(info, "language", None),
            "segments": segments,
        }
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


EXTRACTION_SYSTEM_PROMPT = """You are a clinical documentation assistant for a hospital OPD.
Extract ONLY explicitly dictated clinical information from the transcript into strict JSON.
Rules:
1. NEVER invent, assume, or infer diagnoses, medicines, dosages, or vitals not explicitly stated.
2. Put ONLY patient-reported symptoms/complaints in "symptoms". Put ONLY explicitly dictated diagnoses (e.g. "viral fever", "acute bronchitis") in "diagnosis". NEVER infer a diagnosis from symptoms alone, and NEVER put an explicitly dictated diagnosis into "symptoms".
3. Preserve negations (e.g., "no fever", "denies chest pain") in symptoms/advice as negated.
4. Ignore cancelled or corrected instructions (use only the final corrected value, and add a warning if ambiguous).
5. Return ONLY valid JSON matching this exact schema:
{
  "symptoms": "string or empty",
  "diagnosis": "string or empty",
  "vitals": {
    "bp": "string or empty (e.g. 120/80)",
    "pulse": "string or empty (number/min)",
    "temp": "string or empty (e.g. 98.6)",
    "weight": "string or empty (kg)",
    "spo2": "string or empty (%)"
  },
  "labs": {
    "fbs": "string or empty",
    "ppbs": "string or empty",
    "hba1c": "string or empty",
    "tchol": "string or empty",
    "ldl": "string or empty",
    "tgl": "string or empty",
    "vitd": "string or empty"
  },
  "medicines": [
    {
      "medicine_name": "string",
      "dosage": "string",
      "frequency": "string (e.g. 1-0-1, OD, BD, TDS, SOS)",
      "duration": "string (e.g. 5 days)",
      "instructions": "string (e.g. After food)"
    }
  ],
  "lab_tests": ["string"],
  "advice": "string or empty (doctor advice, diet, precautions)",
  "follow_up_date": "YYYY-MM-DD or empty",
  "warnings": ["string (any ambiguous, conflicting, or uncertain items)"]
}"""


def extract_clinical_json(transcript: str) -> dict[str, Any]:
    """Call local OpenAI-compatible LLM endpoint to extract structured clinical data from transcript."""
    if not transcript.strip():
        return _empty_extraction()

    payload = {
        "model": LLM_MODEL,
        "messages": [
            {"role": "system", "content": EXTRACTION_SYSTEM_PROMPT},
            {"role": "user", "content": f"Transcript:\n{transcript}"},
        ],
        "temperature": 0.0,
    }
    req = urllib.request.Request(
        f"{LLM_BASE_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60.0) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    content = (((body.get("choices") or [{}])[0].get("message") or {}).get("content")) or "{}"
    content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip(), flags=re.IGNORECASE)
    raw = json.loads(content)
    return validate_extracted_data(raw)


def _empty_extraction() -> dict[str, Any]:
    return {
        "symptoms": "",
        "diagnosis": "",
        "vitals": {"bp": "", "pulse": "", "temp": "", "weight": "", "spo2": ""},
        "labs": {"fbs": "", "ppbs": "", "hba1c": "", "tchol": "", "ldl": "", "tgl": "", "vitd": ""},
        "medicines": [],
        "lab_tests": [],
        "advice": "",
        "follow_up_date": "",
        "warnings": [],
    }


def validate_extracted_data(raw: dict[str, Any]) -> dict[str, Any]:
    """Deterministic validation and sanitization of LLM-extracted clinical fields."""
    out = _empty_extraction()
    if not isinstance(raw, dict):
        return out

    out["symptoms"] = str(raw.get("symptoms") or "").strip()
    out["diagnosis"] = str(raw.get("diagnosis") or "").strip()
    out["advice"] = str(raw.get("advice") or "").strip()

    fdate = str(raw.get("follow_up_date") or "").strip()
    if re.match(r"^\d{4}-\d{2}-\d{2}$", fdate):
        out["follow_up_date"] = fdate

    vitals = raw.get("vitals") or {}
    if isinstance(vitals, dict):
        for k in out["vitals"]:
            out["vitals"][k] = str(vitals.get(k) or "").strip()

    labs = raw.get("labs") or {}
    if isinstance(labs, dict):
        for k in out["labs"]:
            out["labs"][k] = str(labs.get(k) or "").strip()

    meds = raw.get("medicines") or []
    if isinstance(meds, list):
        for m in meds:
            if not isinstance(m, dict):
                continue
            name = str(m.get("medicine_name") or "").strip()
            if not name:
                continue
            out["medicines"].append({
                "medicine_name": name,
                "dosage": str(m.get("dosage") or "").strip(),
                "frequency": str(m.get("frequency") or "").strip(),
                "duration": str(m.get("duration") or "").strip(),
                "instructions": str(m.get("instructions") or "").strip(),
            })

    tests = raw.get("lab_tests") or []
    if isinstance(tests, list):
        out["lab_tests"] = [str(t).strip() for t in tests if str(t).strip()]

    warnings = raw.get("warnings") or []
    if isinstance(warnings, list):
        out["warnings"] = [str(w).strip() for w in warnings if str(w).strip()]

    return out


def match_pharmacy_and_labs(db: Any, extracted: dict[str, Any]) -> dict[str, Any]:
    """Match extracted medicines against pharmacy_medicines and lab tests against diag_catalogue."""
    warnings = list(extracted.get("warnings") or [])

    if extracted.get("medicines"):
        try:
            rows = db.execute(text("SELECT DISTINCT medicine_name FROM pharmacy_medicines WHERE medicine_name IS NOT NULL")).fetchall()
            master_meds = [str(r[0]).strip() for r in rows if r[0]]
            for med in extracted["medicines"]:
                q = med["medicine_name"].lower()
                exact = [m for m in master_meds if m.lower() == q]
                if exact:
                    med["medicine_name"] = exact[0]
                    med["matched"] = True
                else:
                    partial = [m for m in master_meds if q in m.lower() or m.lower() in q]
                    if len(partial) == 1:
                        med["medicine_name"] = partial[0]
                        med["matched"] = True
                    elif len(partial) > 1:
                        med["matched"] = False
                        warnings.append(f"Ambiguous medicine '{med['medicine_name']}': matches {', '.join(partial[:3])}")
                    else:
                        med["matched"] = False
                        warnings.append(f"Medicine '{med['medicine_name']}' not found in pharmacy master.")
        except Exception:
            pass

    if extracted.get("lab_tests"):
        try:
            rows = db.execute(text("SELECT DISTINCT test_name FROM diag_catalogue WHERE test_name IS NOT NULL")).fetchall()
            master_tests = [str(r[0]).strip() for r in rows if r[0]]
            matched_tests: list[str] = []
            for t in extracted["lab_tests"]:
                q = t.lower()
                exact = [mt for mt in master_tests if mt.lower() == q]
                if exact:
                    matched_tests.append(exact[0])
                else:
                    partial = [mt for mt in master_tests if q in mt.lower() or mt.lower() in q]
                    if len(partial) == 1:
                        matched_tests.append(partial[0])
                    else:
                        matched_tests.append(t)
                        if not partial:
                            warnings.append(f"Lab test '{t}' not found in laboratory master.")
            extracted["lab_tests"] = matched_tests
        except Exception:
            pass

    extracted["warnings"] = warnings
    return extracted
