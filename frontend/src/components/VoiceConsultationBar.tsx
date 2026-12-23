import React, { useEffect, useRef, useState } from "react";
import { apiFetch, reportError } from "../lib/api";

export type VoiceExtractedData = {
  symptoms: string;
  diagnosis: string;
  vitals: {
    bp: string;
    pulse: string;
    temp: string;
    weight: string;
    spo2: string;
  };
  labs: {
    fbs: string;
    ppbs: string;
    hba1c: string;
    tchol: string;
    ldl: string;
    tgl: string;
    vitd: string;
  };
  medicines: Array<{
    medicine_name: string;
    dosage: string;
    frequency: string;
    duration: string;
    instructions: string;
    matched?: boolean;
  }>;
  lab_tests: string[];
  advice: string;
  follow_up_date: string;
  warnings: string[];
};

type Props = {
  patientId: string;
  appointmentId: string;
  setNotice: (notice: { type: "success" | "error" | "info"; message: string } | null) => void;
  onApplyExtracted: (data: VoiceExtractedData, transcript: string, overwriteExisting: boolean) => void;
  onUndoAutofill: () => void;
  canUndo: boolean;
};

type RecState = "idle" | "recording" | "paused" | "processing";

export default function VoiceConsultationBar({
  patientId,
  appointmentId,
  setNotice,
  onApplyExtracted,
  onUndoAutofill,
  canUndo,
}: Props) {
  const [recState, setRecState] = useState<RecState>("idle");
  const [durationSec, setDurationSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [language, setLanguage] = useState<"auto" | "en" | "te" | "hi">("auto");
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [lastResult, setLastResult] = useState<{
    transcript: string;
    warnings: string[];
  } | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const speechRecRef = useRef<any>(null);
  const abortCtrlRef = useRef<AbortController | null>(null);

  const cleanupMedia = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (speechRecRef.current) {
      try {
        speechRecRef.current.stop();
      } catch {
        // ignore
      }
      speechRecRef.current = null;
    }
    if (audioCtxRef.current) {
      try {
        void audioCtxRef.current.close();
      } catch {
        // ignore
      }
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    mediaRecorderRef.current = null;
    setMicLevel(0);
  };

  // Abort recording or in-flight processing immediately if the doctor switches patients
  useEffect(() => {
    if (abortCtrlRef.current) {
      abortCtrlRef.current.abort();
      abortCtrlRef.current = null;
    }
    if (recState !== "idle") {
      cleanupMedia();
      chunksRef.current = [];
      setRecState("idle");
      setDurationSec(0);
      setLiveTranscript("");
    }
    setLastResult(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patientId]);

  useEffect(() => () => cleanupMedia(), []);

  const startLiveSpeechPreview = () => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) return;
    try {
      const sr = new SR();
      sr.continuous = true;
      sr.interimResults = true;
      sr.lang = language === "te" ? "te-IN" : language === "hi" ? "hi-IN" : "en-IN";
      sr.onresult = (event: any) => {
        let text = "";
        for (let i = 0; i < event.results.length; i++) {
          text += event.results[i][0].transcript + " ";
        }
        setLiveTranscript(text.trim());
      };
      sr.onerror = () => {};
      sr.start();
      speechRecRef.current = sr;
    } catch {
      // Browser does not support Web Speech API; Faster-Whisper will still transcribe
    }
  };

  const handleStart = async () => {
    if (!patientId) {
      setNotice({ type: "error", message: "Select a patient before starting a voice consultation." });
      return;
    }
    if (!consentConfirmed) {
      setNotice({ type: "error", message: "Please confirm recording consent before starting the microphone." });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;
      chunksRef.current = [];

      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.start(500);
      mediaRecorderRef.current = recorder;

      // Mic activity meter
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          analyser.getByteFrequencyData(data);
          const avg = data.reduce((a, b) => a + b, 0) / data.length;
          setMicLevel(Math.min(100, Math.round((avg / 128) * 100)));
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      }

      setDurationSec(0);
      setLiveTranscript("");
      setLastResult(null);
      timerRef.current = window.setInterval(() => setDurationSec((s) => s + 1), 1000);
      startLiveSpeechPreview();
      setRecState("recording");
    } catch (err: any) {
      cleanupMedia();
      setNotice({
        type: "error",
        message: err?.name === "NotAllowedError"
          ? "Microphone permission denied. Allow microphone access in your browser settings."
          : `Could not access microphone: ${err?.message || err}`,
      });
    }
  };

  const handlePauseResume = () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    if (recState === "recording" && rec.state === "recording") {
      rec.pause();
      if (timerRef.current) window.clearInterval(timerRef.current);
      setRecState("paused");
    } else if (recState === "paused" && rec.state === "paused") {
      rec.resume();
      timerRef.current = window.setInterval(() => setDurationSec((s) => s + 1), 1000);
      setRecState("recording");
    }
  };

  const handleCancel = () => {
    if (abortCtrlRef.current) {
      abortCtrlRef.current.abort();
      abortCtrlRef.current = null;
    }
    cleanupMedia();
    chunksRef.current = [];
    setRecState("idle");
    setDurationSec(0);
    setLiveTranscript("");
  };

  const handleStopAndAutofill = async () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    setRecState("processing");

    const blob: Blob = await new Promise((resolve) => {
      rec.onstop = () => {
        resolve(new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" }));
      };
      if (rec.state !== "inactive") rec.stop();
      else resolve(new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" }));
    });

    cleanupMedia();

    const form = new FormData();
    form.append("audio", blob, "consultation.webm");
    form.append("patient_id", patientId);
    form.append("appointment_id", appointmentId || "");
    form.append("language", language);
    form.append("consent_confirmed", "true");
    if (liveTranscript.trim()) {
      form.append("live_transcript", liveTranscript.trim());
    }

    const ctrl = new AbortController();
    abortCtrlRef.current = ctrl;

    try {
      const data = await apiFetch("/api/voice/transcribe-and-extract", {
        method: "POST",
        body: form,
        signal: ctrl.signal,
      });
      const extracted: VoiceExtractedData = data.extracted;
      const transcript: string = data.transcript || "";
      setLastResult({ transcript, warnings: extracted.warnings || [] });
      onApplyExtracted(extracted, transcript, overwriteExisting);
      setNotice({
        type: "success",
        message: "Voice consultation processed. Review highlighted fields before saving.",
      });
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        reportError(setNotice, err, "Voice consultation failed");
      }
    } finally {
      abortCtrlRef.current = null;
      setRecState("idle");
    }
  };

  const fmtTime = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

  return (
    <div
      style={{
        marginBottom: "14px",
        padding: "12px 16px",
        borderRadius: "10px",
        border: recState === "recording" ? "1.5px solid #dc2626" : "1px solid #cbd5e1",
        background: recState === "recording" ? "#fef2f2" : "#f8fafc",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {recState === "idle" && (
            <button
              type="button"
              onClick={() => void handleStart()}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "8px 16px",
                borderRadius: "8px",
                border: "none",
                background: "#1B3B5A",
                color: "#ffffff",
                fontWeight: 700,
                fontSize: "13.5px",
                cursor: "pointer",
              }}
            >
              <span>🎙️</span>
              <span>Start Voice Consultation</span>
            </button>
          )}

          {(recState === "recording" || recState === "paused") && (
            <>
              <span style={{ fontWeight: 700, color: "#dc2626", fontSize: "13.5px" }}>
                {recState === "recording" ? "● Recording" : "⏸ Paused"} · {fmtTime(durationSec)}
              </span>
              <div
                title={`Mic level: ${micLevel}%`}
                style={{ width: "64px", height: "8px", borderRadius: "4px", background: "#e2e8f0", overflow: "hidden" }}
              >
                <div style={{ width: `${micLevel}%`, height: "100%", background: "#16a34a", transition: "width 0.1s" }} />
              </div>
              <button
                type="button"
                onClick={handlePauseResume}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#fff", fontWeight: 600, fontSize: "12.5px", cursor: "pointer" }}
              >
                {recState === "recording" ? "Pause" : "Resume"}
              </button>
              <button
                type="button"
                onClick={() => void handleStopAndAutofill()}
                style={{ padding: "6px 14px", borderRadius: "6px", border: "none", background: "#16a34a", color: "#fff", fontWeight: 700, fontSize: "12.5px", cursor: "pointer" }}
              >
                Stop &amp; Autofill
              </button>
              <button
                type="button"
                onClick={handleCancel}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #fca5a5", background: "#fff", color: "#dc2626", fontWeight: 600, fontSize: "12.5px", cursor: "pointer" }}
              >
                Cancel
              </button>
            </>
          )}

          {recState === "processing" && (
            <span style={{ fontWeight: 700, color: "#1B3B5A", fontSize: "13.5px" }}>
              ⏳ Transcribing &amp; extracting clinical fields...
            </span>
          )}

          {canUndo && recState === "idle" && (
            <button
              type="button"
              onClick={onUndoAutofill}
              style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #f59e0b", background: "#fffbeb", color: "#92400e", fontWeight: 600, fontSize: "12.5px", cursor: "pointer" }}
            >
              ↩ Undo Voice Autofill
            </button>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", fontSize: "12px", color: "#334155" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
            <input type="checkbox" checked={consentConfirmed} onChange={(e) => setConsentConfirmed(e.target.checked)} />
            <span>Consent obtained</span>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
            <input type="checkbox" checked={overwriteExisting} onChange={(e) => setOverwriteExisting(e.target.checked)} />
            <span>Overwrite manual fields</span>
          </label>
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value as any)}
            style={{ padding: "4px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
          >
            <option value="auto">Auto (EN/TE/HI)</option>
            <option value="en">English</option>
            <option value="te">Telugu</option>
            <option value="hi">Hindi</option>
          </select>
        </div>
      </div>

      {liveTranscript && (recState === "recording" || recState === "paused") && (
        <div style={{ marginTop: "8px", padding: "8px 10px", borderRadius: "6px", background: "#ffffff", border: "1px solid #e2e8f0", fontSize: "12.5px", color: "#334155" }}>
          <strong>Live Preview:</strong> {liveTranscript}
        </div>
      )}

      {lastResult && (
        <div style={{ marginTop: "8px", padding: "8px 10px", borderRadius: "6px", background: "#ffffff", border: "1px solid #cbd5e1", fontSize: "12px", color: "#334155" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "4px" }}>
            <strong>Transcript (editable — fix any speech mistakes and re-apply):</strong>
            <button
              type="button"
              disabled={recState === "processing" || !lastResult.transcript.trim()}
              onClick={async () => {
                setRecState("processing");
                try {
                  const data = await apiFetch("/api/voice/extract-from-text", {
                    method: "POST",
                    body: JSON.stringify({
                      transcript: lastResult.transcript,
                      patient_id: patientId,
                      appointment_id: appointmentId || "",
                    }),
                  });
                  const extracted: VoiceExtractedData = data.extracted;
                  setLastResult({ transcript: data.transcript || lastResult.transcript, warnings: extracted.warnings || [] });
                  onApplyExtracted(extracted, data.transcript || lastResult.transcript, true);
                  setNotice({ type: "success", message: "Updated fields from edited transcript." });
                } catch (err: any) {
                  reportError(setNotice, err, "Re-extraction failed");
                } finally {
                  setRecState("idle");
                }
              }}
              style={{ padding: "4px 10px", borderRadius: "6px", border: "none", background: "#1B3B5A", color: "#fff", fontWeight: 600, fontSize: "11.5px", cursor: "pointer" }}
            >
              Apply Edited Transcript
            </button>
          </div>
          <textarea
            rows={2}
            value={lastResult.transcript}
            onChange={(e) => setLastResult({ ...lastResult, transcript: e.target.value })}
            style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", fontFamily: "inherit", resize: "vertical" }}
          />
          {lastResult.warnings.length > 0 && (
            <div style={{ marginTop: "4px", color: "#b45309" }}>
              <strong>Review Warnings:</strong> {lastResult.warnings.join(" | ")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
