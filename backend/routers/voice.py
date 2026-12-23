"""FastAPI router for self-hosted AI voice consultation (Faster-Whisper + Ollama)."""
from __future__ import annotations

import os
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from deps import get_db, require_permissions
from voice_consultation import (
    extract_clinical_json,
    get_voice_health,
    match_pharmacy_and_labs,
    transcribe_audio_bytes,
)

router = APIRouter(prefix="/api/voice", tags=["voice"])


@router.get("/health")
def voice_health(_user=Depends(require_permissions("clinical.author"))):
    """Check availability of local Faster-Whisper and Ollama services."""
    return get_voice_health()


@router.post("/transcribe-and-extract")
async def transcribe_and_extract(
    audio: UploadFile = File(...),
    patient_id: str = Form(...),
    appointment_id: str = Form(""),
    language: str = Form("auto"),
    consent_confirmed: bool = Form(False),
    live_transcript: str = Form(""),
    db=Depends(get_db),
    _user=Depends(require_permissions("clinical.author")),
):
    """Transcribe clinical audio to English and extract structured OPD consultation fields."""
    if not consent_confirmed:
        raise HTTPException(status_code=400, detail="Patient/doctor recording consent is required.")
    if not patient_id.strip():
        raise HTTPException(status_code=400, detail="patient_id is required to bind the recording.")

    audio_bytes = await audio.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Uploaded audio file is empty.")

    _, ext = os.path.splitext(audio.filename or "recording.webm")
    suffix = ext if ext else ".webm"

    try:
        stt = transcribe_audio_bytes(audio_bytes, suffix=suffix, language=language)
    except ImportError as exc:
        if live_transcript.strip():
            stt = {
                "transcript": live_transcript.strip(),
                "detected_language": language,
                "segments": [{"start": 0.0, "end": 0.0, "text": live_transcript.strip()}],
            }
        else:
            raise HTTPException(
                status_code=503,
                detail=f"Speech recognition service unavailable: {exc}. Install faster-whisper (or use Chrome/Edge live speech).",
            ) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Speech recognition failed: {exc}") from exc

    transcript = stt.get("transcript", "")
    try:
        extracted = extract_clinical_json(transcript)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Clinical extraction LLM (Ollama) unavailable or failed: {exc}",
        ) from exc

    extracted = match_pharmacy_and_labs(db, extracted)
    return {
        "patient_id": patient_id,
        "appointment_id": appointment_id,
        "transcript": transcript,
        "detected_language": stt.get("detected_language"),
        "segments": stt.get("segments", []),
        "extracted": extracted,
    }


class ExtractTextRequest(BaseModel):
    transcript: str
    patient_id: str
    appointment_id: str = ""


@router.post("/extract-from-text")
def extract_from_text(
    body: ExtractTextRequest,
    db=Depends(get_db),
    _user=Depends(require_permissions("clinical.author")),
):
    """Re-extract structured clinical fields from a manually edited transcript."""
    if not body.patient_id.strip():
        raise HTTPException(status_code=400, detail="patient_id is required.")
    try:
        extracted = extract_clinical_json(body.transcript)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Clinical extraction LLM unavailable or failed: {exc}",
        ) from exc
    extracted = match_pharmacy_and_labs(db, extracted)
    return {
        "patient_id": body.patient_id,
        "appointment_id": body.appointment_id,
        "transcript": body.transcript,
        "extracted": extracted,
    }
