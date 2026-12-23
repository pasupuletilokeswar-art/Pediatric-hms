import React, { useState, useEffect, useMemo, useRef } from "react";
import { formatTimeIST } from "../lib/format";
import { cleanCountryCode, splitStoredPhone, toWhatsAppNumber } from "../lib/phone";
import type { Dispatch, SetStateAction } from "react";
import { apiFetch, reportError, getHospitalCode } from "../lib/api";
import { API_BASE } from "../lib/constants";
import type { DoctorSchedule, Notice } from "../types";
import BrandLogo from "../components/BrandLogo";
import { fitMm, useBranding } from "../lib/branding";
import { buildHospaiPrintFooterCss } from "../lib/printViaIframe";
import VoiceConsultationBar, { type VoiceExtractedData } from "../components/VoiceConsultationBar";

type Props = {
  setNotice: Dispatch<SetStateAction<Notice | null>>;
  onOpenPatient?: (patientId: string) => void;
  onNavigate?: (pageId: string) => void;
  /** Doctor-linked login: prescriptions are always signed as this doctor (the API enforces it). */
  scopedDoctor?: string | null;
};

export type QueueItem = {
  id: string;
  token: string;
  name: string;
  uhid: string;
  ageGender: string;
  doctor: string;
  department: string;
  appointmentTime: string;
  status: "Waiting" | "In Consultation" | "Completed";
  visitType: string;
  phone?: string;
  appointmentId?: number;
  consultationFee?: number | string;
  paymentMode?: string;
  symptoms?: string;
  notes?: string;
  appointmentDate?: string;
};

export type MedicineItem = {
  id: string;
  medicine_name: string;
  dosage: string;
  frequency: string;
  is_custom?: boolean;
  freq_m?: string;
  freq_a?: string;
  freq_n?: string;
  duration: string;
  instructions: string;
};

type SavedMedicine = { medicine_name: string; dosage: string; frequency: string; duration: string; instructions: string };

type RxSuggestions = {
  source: "doctor" | "all" | null;
  prescription_count: number;
  medicines: (SavedMedicine & { count: number })[];
  lab_tests: { name: string; count: number }[];
};

/** Editor row for a medicine read from OCR or past prescriptions */
function toMedicineItem(m: SavedMedicine, id: string): MedicineItem {
  return {
    id,
    medicine_name: m.medicine_name,
    dosage: m.dosage || "",
    frequency: m.frequency || "",
    duration: m.duration || "",
    instructions: m.instructions || "",
  };
}

type OcrPrescriptionFields = {
  patient_name: string;
  patient_age: string;
  patient_gender: string;
  symptoms: string;
  diagnosis: string;
  vitals: { bp: string; pulse: string; temperature: string; weight: string; spo2: string };
  labs: { fbs: string; ppbs: string; hba1c: string; total_cholesterol: string; ldl: string; tgl: string; vitamin_d: string };
  medicines: { medicine_name: string; dosage: string; frequency: string; duration: string; instructions: string }[];
  lab_tests: string;
  advice: string;
  follow_up_date: string;
};

const WhatsAppIcon = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <path d="M12.031 2C6.504 2 2 6.504 2 12.031c0 1.954.563 3.778 1.536 5.32L2 22l4.821-1.503a10.007 10.007 0 0 0 5.21 1.534h.005c5.526 0 10.03-4.504 10.03-10.031A10.02 10.02 0 0 0 12.031 2zm0 18.272a8.23 8.23 0 0 1-4.214-1.157l-.302-.18-2.862.893.908-2.793-.197-.313A8.216 8.216 0 0 1 3.784 12.03c0-4.549 3.7-8.249 8.249-8.249 4.547 0 8.246 3.7 8.246 8.25 0 4.548-3.7 8.241-8.248 8.241zm4.52-6.177c-.248-.124-1.465-.723-1.692-.806-.228-.083-.393-.124-.559.124-.166.248-.642.806-.786.971-.145.166-.29.186-.538.062-.248-.124-1.049-.387-1.997-1.233-.738-.658-1.237-1.472-1.382-1.72-.145-.248-.016-.382.108-.506.112-.111.248-.29.373-.435.124-.145.166-.248.248-.414.083-.166.042-.311-.02-.435-.063-.124-.559-1.348-.766-1.846-.201-.485-.406-.419-.559-.427l-.476-.008c-.166 0-.435.062-.663.311-.228.248-.87 1.056-.87 2.574s1.099 2.984 1.253 3.191c.155.207 2.164 3.305 5.244 4.634.733.317 1.305.506 1.751.648.736.234 1.406.201 1.936.122.591-.088 1.815-.742 2.072-1.458.257-.716.257-1.33.18-1.458-.076-.124-.241-.186-.489-.31z" />
  </svg>
);

export const DEFAULT_FREQUENCIES: string[] = [
  "1-0-1",
  "1-0-0",
  "0-0-1",
  "1-1-1",
  "0-1-0",
  "1-0-1-0",
  "1-1-1-1",
  "SOS",
  "Stat",
  "OD",
  "BD",
  "TDS",
  "QID",
  "Alternate Days",
  "Weekly Once",
];

export const FREQUENCIES_STORAGE_KEY = "hospai_prescription_frequencies";

export function getStoredFrequencies(): string[] {
  try {
    const raw = localStorage.getItem(FREQUENCIES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch {
    // fallback
  }
  return DEFAULT_FREQUENCIES;
}

interface FrequencyComboboxProps {
  value: string;
  onChange: (val: string) => void;
  options: string[];
  onAddOption: (opt: string) => void;
  onDeleteOption: (opt: string) => void;
  onResetDefaults?: () => void;
  placeholder?: string;
}

export const FrequencyCombobox: React.FC<FrequencyComboboxProps> = ({
  value,
  onChange,
  options,
  onAddOption,
  onDeleteOption,
  onResetDefaults,
  placeholder = "e.g. 1-0-1 / SOS",
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [newOption, setNewOption] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen]);

  const handleAddNew = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = newOption.trim();
    if (!trimmed) return;
    onAddOption(trimmed);
    onChange(trimmed);
    setNewOption("");
  };

  const hasCustomTypedValue = value && value.trim() && !options.includes(value.trim());

  return (
    <div ref={containerRef} style={{ position: "relative", width: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", position: "relative" }}>
        <input
          type="text"
          className="table-input"
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setIsOpen(true)}
          style={{
            paddingRight: "26px",
            fontWeight: 600,
            fontSize: "12.5px",
            height: "32px",
            borderRadius: "4px",
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          title="Toggle frequency dropdown menu"
          aria-label="Toggle frequency dropdown menu"
          style={{
            position: "absolute",
            right: "4px",
            top: "50%",
            transform: "translateY(-50%)",
            background: "transparent",
            border: "none",
            color: "#64748b",
            cursor: "pointer",
            padding: "4px 6px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: "3px",
            fontSize: "10px",
          }}
        >
          {isOpen ? "▲" : "▼"}
        </button>
      </div>

      {isOpen && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            width: "235px",
            background: "#ffffff",
            border: "1.5px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px -5px rgba(15, 23, 42, 0.2), 0 8px 10px -6px rgba(15, 23, 42, 0.1)",
            zIndex: 1000,
            padding: "6px",
          }}
        >
          {/* Header */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "4px 6px 6px",
              borderBottom: "1px solid #f1f5f9",
              fontSize: "11px",
              fontWeight: 700,
              color: "#334155",
            }}
          >
            <span>Frequencies ({options.length})</span>
            {onResetDefaults && (
              <button
                type="button"
                onClick={onResetDefaults}
                style={{
                  background: "none",
                  border: "none",
                  color: "#0284c7",
                  fontSize: "10.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  padding: 0,
                  textDecoration: "underline",
                }}
                title="Restore default frequencies"
              >
                Reset Defaults
              </button>
            )}
          </div>

          {/* Quick-add current typed text if not yet in options */}
          {hasCustomTypedValue && (
            <div style={{ padding: "4px 2px", borderBottom: "1px solid #f1f5f9" }}>
              <button
                type="button"
                onClick={() => {
                  onAddOption(value.trim());
                }}
                style={{
                  width: "100%",
                  textAlign: "left",
                  background: "#f0fdf4",
                  border: "1px dashed #86efac",
                  borderRadius: "5px",
                  padding: "4px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "#166534",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
                title={`Add "${value.trim()}" to saved frequency list`}
              >
                <span>+ Save &quot;{value.trim()}&quot; to list</span>
                <span style={{ fontSize: "12px" }}>↵</span>
              </button>
            </div>
          )}

          {/* Scrollable list of options with delete icon */}
          <div
            style={{
              maxHeight: "160px",
              overflowY: "auto",
              margin: "4px 0",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
            }}
          >
            {options.length === 0 ? (
              <div style={{ padding: "10px", fontSize: "11px", color: "#94a3b8", textAlign: "center" }}>
                No options in list. Add below!
              </div>
            ) : (
              options.map((opt) => {
                const isSelected = opt === value;
                return (
                  <div
                    key={opt}
                    onClick={() => {
                      onChange(opt);
                      setIsOpen(false);
                    }}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "5px 8px",
                      borderRadius: "5px",
                      cursor: "pointer",
                      fontSize: "12px",
                      fontWeight: isSelected ? 700 : 500,
                      background: isSelected ? "#e0f2fe" : "#ffffff",
                      color: isSelected ? "#0369a1" : "#1e293b",
                    }}
                    onMouseEnter={(e) => {
                      if (!isSelected) (e.currentTarget as HTMLDivElement).style.background = "#f8fafc";
                    }}
                    onMouseLeave={(e) => {
                      if (!isSelected) (e.currentTarget as HTMLDivElement).style.background = "#ffffff";
                    }}
                  >
                    <span>{opt}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteOption(opt);
                      }}
                      title={`Remove "${opt}" from dropdown list`}
                      style={{
                        background: "transparent",
                        border: "none",
                        color: "#94a3b8",
                        cursor: "pointer",
                        fontSize: "13px",
                        lineHeight: 1,
                        padding: "2px 5px",
                        borderRadius: "3px",
                        fontWeight: 700,
                      }}
                      onMouseEnter={(e) => {
                        (e.currentTarget as HTMLButtonElement).style.color = "#ef4444";
                        (e.currentTarget as HTMLButtonElement).style.background = "#fee2e2";
                      }}
                      onMouseLeave={(e) => {
                        (e.currentTarget as HTMLButtonElement).style.color = "#94a3b8";
                        (e.currentTarget as HTMLButtonElement).style.background = "transparent";
                      }}
                    >
                      ✕
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Manage: Add new option input form */}
          <div
            style={{
              paddingTop: "6px",
              borderTop: "1px solid #f1f5f9",
            }}
          >
            <form
              onSubmit={handleAddNew}
              style={{
                display: "flex",
                gap: "4px",
                alignItems: "center",
              }}
            >
              <input
                type="text"
                placeholder="New option (e.g. 2-0-2)..."
                value={newOption}
                onChange={(e) => setNewOption(e.target.value)}
                style={{
                  flex: 1,
                  padding: "4px 6px",
                  fontSize: "11px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  outline: "none",
                }}
              />
              <button
                type="button"
                onClick={() => handleAddNew()}
                disabled={!newOption.trim()}
                style={{
                  background: newOption.trim() ? "#0284c7" : "#e2e8f0",
                  color: newOption.trim() ? "#ffffff" : "#94a3b8",
                  border: "none",
                  borderRadius: "4px",
                  padding: "4px 8px",
                  fontSize: "11px",
                  fontWeight: 700,
                  cursor: newOption.trim() ? "pointer" : "default",
                  whiteSpace: "nowrap",
                }}
              >
                + Add
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default function DoctorPrescriptionPage({ setNotice, onOpenPatient, onNavigate, scopedDoctor }: Props) {
  const docBrand = useBranding();
  // Today's date
  const [selectedDate, setSelectedDate] = useState(() => new Date().toLocaleDateString("en-CA"));

  // Queue state
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [queueStatusFilter, setQueueStatusFilter] = useState<"In Consultation" | "Waiting" | "ALL">("In Consultation");
  const [queueSearch, setQueueSearch] = useState("");
  const [selectedDepartment, setSelectedDepartment] = useState("All Departments");
  const [selectedDoctor, setSelectedDoctor] = useState("All Doctors");
  const [departmentsList, setDepartmentsList] = useState<string[]>([]);
  const [doctorsList, setDoctorsList] = useState<string[]>([]);
  const [isQueueCollapsed, setIsQueueCollapsed] = useState(false);

  // Active Patient Prescription State
  const [activeQueueItem, setActiveQueueItem] = useState<QueueItem | null>(null);
  const [patientUhid, setPatientUhid] = useState("");
  const [patientName, setPatientName] = useState("");
  const [patientAge, setPatientAge] = useState("");
  const [patientGender, setPatientGender] = useState("Male");
  const [patientPhone, setPatientPhone] = useState("");
  const [patientPhoneCode, setPatientPhoneCode] = useState("+91");
  // Patient details filled from the queue / registered-patient list are locked: they come from the patient's record.
  const [patientLocked, setPatientLocked] = useState(false);
  // Doctor and department come from Doctor Scheduling (OP module).
  const [schedules, setSchedules] = useState<DoctorSchedule[]>([]);
  const [doctorName, setDoctorNameState] = useState(scopedDoctor || "");
  const setDoctorName = (name: string) => setDoctorNameState(scopedDoctor || name);
  const [department, setDepartment] = useState("");
  const [appointmentId, setAppointmentId] = useState<number | null>(null);
  const [appointmentToken, setAppointmentToken] = useState("");
  const [visitType, setVisitType] = useState("OP Consultation");

  // Clinical Details
  const [symptoms, setSymptoms] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [vitalsBp, setVitalsBp] = useState("");
  const [vitalsPulse, setVitalsPulse] = useState("");
  const [vitalsTemp, setVitalsTemp] = useState("");
  const [vitalsWeight, setVitalsWeight] = useState("");
  const [vitalsSpo2, setVitalsSpo2] = useState("");
  const [loadingVitals, setLoadingVitals] = useState(false);
  const [latestVitalsRecord, setLatestVitalsRecord] = useState<{
    id?: number;
    bp?: string | null;
    pulse?: number | string | null;
    temperature?: number | string | null;
    weight?: number | string | null;
    height?: number | string | null;
    spo2?: number | string | null;
    recorded_at?: string;
  } | null>(null);
  const [vitalsSourceUhid, setVitalsSourceUhid] = useState<string>("");

  // Lab Results / Parameters Box
  const [labFbs, setLabFbs] = useState("");
  const [labPpbs, setLabPpbs] = useState("");
  const [labHba1c, setLabHba1c] = useState("");
  const [labTchol, setLabTchol] = useState("");
  const [labLdl, setLabLdl] = useState("");
  const [labTgl, setLabTgl] = useState("");
  const [labVitd, setLabVitd] = useState("");

  // Manageable frequency dropdown options (persisted across sessions)
  const [frequencyOptions, setFrequencyOptions] = useState<string[]>(getStoredFrequencies);

  const handleAddFrequencyOption = (newOpt: string) => {
    const trimmed = newOpt.trim();
    if (!trimmed) return;
    if (frequencyOptions.includes(trimmed)) return;
    const updated = [...frequencyOptions, trimmed];
    setFrequencyOptions(updated);
    try {
      localStorage.setItem(FREQUENCIES_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // ignore
    }
  };

  const handleDeleteFrequencyOption = (optToDelete: string) => {
    const updated = frequencyOptions.filter((opt) => opt !== optToDelete);
    setFrequencyOptions(updated);
    try {
      localStorage.setItem(FREQUENCIES_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // ignore
    }
  };

  const handleResetFrequencyOptions = () => {
    setFrequencyOptions(DEFAULT_FREQUENCIES);
    try {
      localStorage.setItem(FREQUENCIES_STORAGE_KEY, JSON.stringify(DEFAULT_FREQUENCIES));
    } catch {
      // ignore
    }
  };

  // Medicines List - Starts with clean empty fields without dummy data
  const [medicines, setMedicines] = useState<MedicineItem[]>([
    {
      id: "med-1",
      medicine_name: "",
      dosage: "",
      frequency: "",
      duration: "",
      instructions: "",
    },
  ]);

  // Lab Tests & Advice
  const [labTests, setLabTests] = useState("");
  const [advice, setAdvice] = useState("");
  const [voiceSnapshot, setVoiceSnapshot] = useState<any>(null);
  const [followUpDate, setFollowUpDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 5);
    return d.toLocaleDateString("en-CA");
  });
  const [sendToPharmacy, setSendToPharmacy] = useState(true);

  // Search registered patients manually & Directory
  const [patientSearchTerm, setPatientSearchTerm] = useState("");
  const [searchingPatient, setSearchingPatient] = useState(false);
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [registeredPatients, setRegisteredPatients] = useState<any[]>([]);
  const [loadingRegisteredPatients, setLoadingRegisteredPatients] = useState(false);
  const [patientDirectoryModalOpen, setPatientDirectoryModalOpen] = useState(false);
  const [topViewMode, setTopViewMode] = useState<"queue" | "directory">("queue");
  const [uhidDropdownOpen, setUhidDropdownOpen] = useState(false);
  const [directorySearch, setDirectorySearch] = useState("");

  // Submitting / completing
  const [submitting, setSubmitting] = useState(false);

  // Saved & Older prescriptions for the selected patient (displayed at bottom instead of autofilling)
  const [previousPrescriptions, setPreviousPrescriptions] = useState<any[]>([]);
  const [loadingPreviousPrescriptions, setLoadingPreviousPrescriptions] = useState(false);
  const [previewOlderRx, setPreviewOlderRx] = useState<any | null>(null);
  const [printingOlderRx, setPrintingOlderRx] = useState<any | null>(null);

  // OCR auto-fill: upload a prescription image, Qwen OCR reads it, consultation fields are filled in.
  const [ocrScanning, setOcrScanning] = useState(false);
  const [ocrFileName, setOcrFileName] = useState("");
  const [ocrPreviewUrl, setOcrPreviewUrl] = useState("");

  useEffect(() => () => {
    if (ocrPreviewUrl) URL.revokeObjectURL(ocrPreviewUrl);
  }, [ocrPreviewUrl]);

  const applyOcrPrescription = (f: OcrPrescriptionFields): string[] => {
    const filled: string[] = [];
    const put = (value: string, setter: (v: string) => void, label: string) => {
      if (value) {
        setter(value);
        filled.push(label);
      }
    };
    // Patient identity normally comes from the queue; only fill what is still blank.
    if (!patientLocked) {
      if (!patientName.trim()) put(f.patient_name, setPatientName, "Patient name");
      if (!patientAge.trim()) put(f.patient_age, setPatientAge, "Age");
      if (!patientGender.trim() || !patientUhid.trim()) put(f.patient_gender, setPatientGender, "Gender");
    }
    put(f.symptoms, setSymptoms, "Symptoms");
    put(f.diagnosis, setDiagnosis, "Diagnosis");
    put(f.vitals.bp, setVitalsBp, "BP");
    put(f.vitals.pulse, setVitalsPulse, "Pulse");
    // A scanned sheet may carry a Celsius reading; the field is in degrees Fahrenheit.
    const scannedTemp = parseFloat(String(f.vitals.temperature || "").replace(/[^0-9.]/g, ""));
    put(Number.isFinite(scannedTemp) ? String(scannedTemp < 50 ? Math.round((scannedTemp * 9 / 5 + 32) * 10) / 10 : scannedTemp) : "", setVitalsTemp, "Temperature");
    put(f.vitals.weight, setVitalsWeight, "Weight");
    put(f.vitals.spo2, setVitalsSpo2, "SpO2");
    put(f.labs.fbs, setLabFbs, "FBS");
    put(f.labs.ppbs, setLabPpbs, "PPBS");
    put(f.labs.hba1c, setLabHba1c, "HbA1c");
    put(f.labs.total_cholesterol, setLabTchol, "T. Chol");
    put(f.labs.ldl, setLabLdl, "LDL");
    put(f.labs.tgl, setLabTgl, "TGL");
    put(f.labs.vitamin_d, setLabVitd, "Vit-D");
    put(f.lab_tests, setLabTests, "Lab tests");
    put(f.advice, setAdvice, "Advice");
    put(f.follow_up_date, setFollowUpDate, "Follow-up date");
    if (f.medicines.length) {
      const stamp = Date.now();
      const scanned: MedicineItem[] = f.medicines.map((m, i) => toMedicineItem(m, `med-ocr-${stamp}-${i}`));
      // Replace blank placeholder rows, keep any medicines the doctor already entered.
      setMedicines((prev) => [...prev.filter((m) => m.medicine_name.trim()), ...scanned]);
      filled.push(`${scanned.length} medicine${scanned.length > 1 ? "s" : ""}`);
    }
    return filled;
  };

  const handleOcrUpload = async (file: File | undefined) => {
    if (!file) return;
    if (file.type && !file.type.startsWith("image/")) {
      setNotice({ type: "warning", message: "Please upload an image file (JPG, PNG, WEBP, TIFF, BMP, GIF...)." });
      return;
    }
    // The server checks the UHID / patient name printed on the sheet against this patient,
    // so a patient has to be selected before a prescription can be uploaded.
    if (!patientUhid.trim()) {
      setNotice({ type: "warning", message: "Select the patient first, then upload their prescription so the UHID and patient name can be checked." });
      return;
    }
    setOcrFileName(file.name);
    setOcrPreviewUrl(URL.createObjectURL(file));
    setOcrScanning(true);
    try {
      const body = new FormData();
      body.append("patient_id", patientUhid.trim());
      body.append("file", file);
      const baseUrl = (API_BASE || "").replace(/\/+$/, "").replace(/\/api$/, "");
      const response = await fetch(`${baseUrl}/api/ocr/prescription-fields`, {
        method: "POST",
        body,
        credentials: "include",
        headers: { "X-Hospital-Code": getHospitalCode() },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw Object.assign(new Error(data?.detail || data?.error || "OCR failed."), { status: response.status });
      }
      const filled = applyOcrPrescription(data.fields as OcrPrescriptionFields);
      const verifiedBy = data?.identity?.verified_by ? `Patient verified by ${data.identity.verified_by}. ` : "";
      setNotice(
        filled.length
          ? { type: "success", message: `${verifiedBy}OCR filled: ${filled.join(", ")}. Please verify before saving the prescription.` }
          : { type: "warning", message: "No prescription details could be read from this image. Try a clearer photo." }
      );
    } catch (err) {
      // A prescription for another patient (or one that can't be confirmed) is refused with the
      // server's message ("UHID doesn't match", "Patient name doesn't match", ...); nothing is filled in.
      setOcrFileName("");
      setOcrPreviewUrl("");
      reportError(setNotice, err as any, "OCR failed.");
    } finally {
      setOcrScanning(false);
    }
  };
  const printSheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ schedules?: DoctorSchedule[] }>("/api/op/doctor-schedules")
      .then((data) => { if (!cancelled) setSchedules((data?.schedules || []).filter((s) => s.doctor_name && s.status !== "leave")); })
      .catch(() => { /* non-blocking: fields stay editable from the patient's own doctor */ });
    return () => { cancelled = true; };
  }, []);

  // doctor -> department as set in Doctor Scheduling
  const scheduleDepartments = useMemo(() => {
    const map = new Map<string, string>();
    schedules.forEach((s) => { if (s.department && !map.has(String(s.doctor_name))) map.set(String(s.doctor_name), String(s.department)); });
    return map;
  }, [schedules]);
  const departmentOptions = useMemo(() => {
    const set = new Set<string>(Array.from(scheduleDepartments.values()));
    if (department) set.add(department);
    return Array.from(set).sort();
  }, [scheduleDepartments, department]);
  const doctorOptions = useMemo(() => {
    const set = new Set<string>();
    scheduleDepartments.forEach((dept, doc) => { if (!department || dept === department) set.add(doc); });
    if (doctorName) set.add(doctorName);
    return Array.from(set).sort();
  }, [scheduleDepartments, department, doctorName]);
  const chooseDoctor = (name: string) => {
    setDoctorName(name);
    const dept = scheduleDepartments.get(name);
    if (dept) setDepartment(dept);
  };
  // Without a patient-specific doctor, a scoped doctor (or the only scheduled one) fills the fields.
  useEffect(() => {
    if (doctorName || !schedules.length) return;
    const first = scopedDoctor || (scheduleDepartments.size === 1 ? Array.from(scheduleDepartments.keys())[0] : "");
    if (first) chooseDoctor(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedules, scopedDoctor]);
  useEffect(() => {
    // A scoped doctor's department always follows their schedule.
    if (scopedDoctor && scheduleDepartments.has(scopedDoctor)) setDepartment(scheduleDepartments.get(scopedDoctor)!);
  }, [scopedDoctor, scheduleDepartments]);

  // Fetch live queue from backend
  const fetchLiveQueue = async () => {
    setLoadingQueue(true);
    try {
      const data = await apiFetch<{ appointments?: Array<any> }>(`/api/appointments?date=${selectedDate}`);
      const appointments = (data?.appointments || []).filter((a) => {
        const vt = String(a.visit_type || "").trim().toLowerCase();
        return vt !== "emergency" && vt !== "ip";
      });

      const depts = new Set<string>();
      const docs = new Set<string>();

      const mapped: QueueItem[] = appointments.map((a) => {
        const ag = [a.age, a.gender].filter(Boolean).join(" / ");
        const rawStatus = String(a.status || "").trim().toLowerCase();
        const status: "Waiting" | "In Consultation" | "Completed" =
          ["in_consultation", "in consultation", "consulting"].includes(rawStatus)
            ? "In Consultation"
            : ["completed", "done", "consulted", "finished"].includes(rawStatus)
            ? "Completed"
            : "Waiting";

        if (a.department) depts.add(String(a.department).trim());
        if (a.doctor_name) docs.add(String(a.doctor_name).trim());

        const timeStr =
          a.appointment_time ||
          (formatTimeIST(a.appointment_date) || "-");

        return {
          id: String(a.id),
          token: String(a.token_no || a.id),
          name: a.patient_name || a.registered_patient_name || a.patient_id || "Patient",
          uhid: a.patient_id || "",
          ageGender: ag,
          doctor: a.doctor_name || "-",
          department: a.department || "-",
          appointmentTime: timeStr,
          status,
          visitType: a.visit_type || "OP Consultation",
          phone: a.phone || a.mobile || "",
          appointmentId: a.id,
          consultationFee: a.consultation_fee ?? a.fee,
          paymentMode: a.payment_mode,
          symptoms: a.symptoms || a.chief_complaint || "",
          notes: a.notes,
          appointmentDate: a.appointment_date,
        };
      });

      setQueue(mapped);
      setDepartmentsList(Array.from(depts).filter(Boolean).sort());
      setDoctorsList(Array.from(docs).filter(Boolean).sort());

      // If active patient exists, update their status reference from the freshly fetched appointments
      if (activeQueueItem) {
        const updatedActive = mapped.find((item) => item.appointmentId === activeQueueItem.appointmentId);
        if (updatedActive) {
          setActiveQueueItem(updatedActive);
        }
      }
    } catch (err) {
      // keep existing queue
    } finally {
      setLoadingQueue(false);
    }
  };

  useEffect(() => {
    void fetchLiveQueue();
  }, [selectedDate]);

  // Also pre-fetch common inventory medicines if available
  const [pharmacyMeds, setPharmacyMeds] = useState<{ medicine_name?: string; brand_name?: string }[]>([]);
  useEffect(() => {
    apiFetch<{ medicines?: any[] }>("/api/pharmacy/medicines")
      .then((res) => {
        if (res?.medicines && Array.isArray(res.medicines)) {
          setPharmacyMeds(res.medicines);
        }
      })
      .catch(() => {});
  }, []);

  // Medicines / tests usually prescribed for this diagnosis, from saved prescriptions (the doctor's own first).
  const [rxSuggestions, setRxSuggestions] = useState<RxSuggestions | null>(null);
  useEffect(() => {
    const term = diagnosis.trim();
    if (term.length < 3) {
      setRxSuggestions(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ diagnosis: term });
      if (doctorName.trim()) params.set("doctor_name", doctorName.trim());
      apiFetch<RxSuggestions>(`/api/prescriptions/suggestions?${params.toString()}`)
        .then((res) => { if (!cancelled) setRxSuggestions(res); })
        .catch(() => { if (!cancelled) setRxSuggestions(null); });
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [diagnosis, doctorName]);

  const suggestedMedicines = useMemo(() => {
    const present = new Set(medicines.map((m) => m.medicine_name.trim().toLowerCase()).filter(Boolean));
    return (rxSuggestions?.medicines || []).filter((m) => !present.has(m.medicine_name.trim().toLowerCase()));
  }, [rxSuggestions, medicines]);

  const suggestedLabTests = useMemo(() => {
    const present = new Set(labTests.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
    return (rxSuggestions?.lab_tests || []).filter((t) => !present.has(t.name.trim().toLowerCase()));
  }, [rxSuggestions, labTests]);

  const handleAddSuggestedMedicines = (list: SavedMedicine[]) => {
    const stamp = Date.now();
    // Replace blank placeholder rows, keep any medicines the doctor already entered.
    setMedicines((prev) => [
      ...prev.filter((m) => m.medicine_name.trim()),
      ...list.map((m, i) => toMedicineItem(m, `med-sug-${stamp}-${i}`)),
    ]);
    setNotice({ type: "success", message: `Added ${list.length === 1 ? list[0].medicine_name : `${list.length} medicines`}. Review dosage before saving.` });
  };

  // Fetch all registered patients from hospital database for UHID selection
  const fetchAllRegisteredPatients = async () => {
    setLoadingRegisteredPatients(true);
    try {
      const res = await apiFetch<{ patients?: any[] }>("/api/patients");
      if (res?.patients && Array.isArray(res.patients)) {
        setRegisteredPatients(res.patients);
      }
    } catch {
      // non-fatal
    } finally {
      setLoadingRegisteredPatients(false);
    }
  };

  useEffect(() => {
    void fetchAllRegisteredPatients();
  }, []);

  const getPatientFullName = (p: any) => {
    if (!p) return "";
    const parts = [p.name, p.middle_name, p.last_name].filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
    return p.full_name || p.patient_name || p.name || "Registered Patient";
  };

  // Filtered queue items
  const filteredQueue = useMemo(() => {
    const qTerm = queueSearch.trim().toLowerCase();
    const docTerm = selectedDoctor.trim().toLowerCase();
    const deptTerm = selectedDepartment.trim().toLowerCase();

    return queue.filter((item) => {
      // Do NOT show completed patients in the active queue!
      if (item.status === "Completed") {
        return false;
      }

      // Filter by active consultation tab
      if (queueStatusFilter === "In Consultation" && item.status !== "In Consultation") {
        return false;
      }
      if (queueStatusFilter === "Waiting" && item.status !== "Waiting") {
        return false;
      }

      // Department filter
      if (selectedDepartment !== "All Departments" && item.department.toLowerCase() !== deptTerm) {
        return false;
      }
      // Doctor filter
      if (selectedDoctor !== "All Doctors" && item.doctor.toLowerCase() !== docTerm) {
        return false;
      }

      // Search only narrows the queue shown above -- it never reaches outside it.
      if (qTerm) {
        const matches =
          item.name.toLowerCase().includes(qTerm) ||
          item.token.toLowerCase().includes(qTerm) ||
          item.uhid.toLowerCase().includes(qTerm) ||
          (item.phone || "").toLowerCase().includes(qTerm);
        if (!matches) return false;
      }

      return true;
    });
  }, [queue, queueStatusFilter, selectedDepartment, selectedDoctor, queueSearch]);

  // Counts
  const queueCounts = useMemo(() => {
    const waiting = queue.filter((i) => i.status === "Waiting").length;
    const inConsultation = queue.filter((i) => i.status === "In Consultation").length;
    const completed = queue.filter((i) => i.status === "Completed").length;
    return {
      all: waiting + inConsultation,
      waiting,
      inConsultation,
      completed,
    };
  }, [queue]);

  // Registered patients displayed in top directory view
  const displayedRegistered = useMemo(() => {
    if (!queueSearch.trim()) return registeredPatients;
    const q = queueSearch.trim().toLowerCase();
    return registeredPatients.filter((p) => {
      const pid = (p.patient_id || p.id || "").toLowerCase();
      const name = getPatientFullName(p).toLowerCase();
      const phone = (p.phone || "").toLowerCase();
      return pid.includes(q) || name.includes(q) || phone.includes(q);
    });
  }, [queueSearch, registeredPatients]);

  // Matching registered patients for live UHID input autocomplete
  const matchingUhidPatients = useMemo(() => {
    if (!patientUhid.trim()) return [];
    const q = patientUhid.trim().toLowerCase();
    return registeredPatients.filter((p) => {
      const pid = (p.patient_id || p.id || "").toLowerCase();
      const name = getPatientFullName(p).toLowerCase();
      const phone = (p.phone || "").toLowerCase();
      return pid.includes(q) || name.includes(q) || phone.includes(q);
    }).slice(0, 6);
  }, [patientUhid, registeredPatients]);

  // Filtered patients for Directory Modal
  const modalFilteredPatients = useMemo(() => {
    if (!directorySearch.trim()) return registeredPatients;
    const q = directorySearch.trim().toLowerCase();
    return registeredPatients.filter((p) => {
      const pid = (p.patient_id || p.id || "").toLowerCase();
      const name = getPatientFullName(p).toLowerCase();
      const phone = (p.phone || "").toLowerCase();
      return pid.includes(q) || name.includes(q) || phone.includes(q);
    });
  }, [directorySearch, registeredPatients]);

  // Auto-fill vitals from latest recorded patient vitals
  const loadPatientLatestVitals = async (uhid: string, fallbackPatient?: any, forceNotification = false) => {
    if (!uhid || !uhid.trim()) {
      if (forceNotification) {
        setNotice({ type: "warning", message: "Please select a patient or enter a valid UHID first." });
      }
      return;
    }
    const cleanUhid = uhid.trim();
    setLoadingVitals(true);
    try {
      const res = await apiFetch<{ vitals?: any[] }>(`/api/patients/${encodeURIComponent(cleanUhid)}/vitals`);
      const vitalsList = res?.vitals && Array.isArray(res.vitals) ? res.vitals : [];

      if (vitalsList.length > 0) {
        // Sort newest first by recorded_at descending
        const sorted = [...vitalsList].sort((a, b) => {
          const tA = a.recorded_at ? new Date(a.recorded_at).getTime() : 0;
          const tB = b.recorded_at ? new Date(b.recorded_at).getTime() : 0;
          return (tB || b.id || 0) - (tA || a.id || 0);
        });
        const latest = sorted[0];
        setLatestVitalsRecord(latest);
        setVitalsSourceUhid(cleanUhid);

        if (latest.bp) {
          setVitalsBp(String(latest.bp).trim());
        }
        if (latest.pulse !== null && latest.pulse !== undefined && String(latest.pulse).trim() !== "") {
          const pStr = String(latest.pulse).trim();
          setVitalsPulse(pStr.toLowerCase().includes("bpm") ? pStr : `${pStr} bpm`);
        }
        if (latest.temperature !== null && latest.temperature !== undefined && String(latest.temperature).trim() !== "") {
          const tStr = String(latest.temperature).trim();
          setVitalsTemp(tStr.includes("°") ? tStr : `${tStr} °F`);
        }
        if (latest.weight !== null && latest.weight !== undefined && String(latest.weight).trim() !== "") {
          const wStr = String(latest.weight).trim();
          setVitalsWeight(wStr.toLowerCase().includes("kg") ? wStr : `${wStr} kg`);
        } else if (fallbackPatient?.weight) {
          const wStr = String(fallbackPatient.weight).trim();
          setVitalsWeight(wStr.toLowerCase().includes("kg") ? wStr : `${wStr} kg`);
        }
        if (latest.spo2 !== null && latest.spo2 !== undefined && String(latest.spo2).trim() !== "") {
          const sStr = String(latest.spo2).trim();
          setVitalsSpo2(sStr.includes("%") ? sStr : `${sStr}%`);
        }

        if (forceNotification) {
          setNotice({
            type: "success",
            message: `Latest vitals auto-filled for ${cleanUhid}: BP: ${latest.bp || "-"}, Pulse: ${latest.pulse || "-"}, Temp: ${latest.temperature || "-"}, Wt: ${latest.weight || "-"}, SpO2: ${latest.spo2 || "-"}.`,
          });
        }
      } else {
        // No vitals record in patient_vitals. Try master record weight
        if (fallbackPatient?.weight) {
          const wStr = String(fallbackPatient.weight).trim();
          setVitalsWeight(wStr.toLowerCase().includes("kg") ? wStr : `${wStr} kg`);
        }
        setLatestVitalsRecord(null);
        setVitalsSourceUhid(cleanUhid);
        if (forceNotification) {
          setNotice({
            type: "info",
            message: `No clinical vitals recorded yet for patient ${cleanUhid}. You can enter them manually.`,
          });
        }
      }
    } catch (err) {
      console.warn("Could not load vitals:", err);
      if (forceNotification) {
        setNotice({
          type: "warning",
          message: `Unable to fetch vitals for ${cleanUhid}. Please check connection or enter manually.`,
        });
      }
    } finally {
      setLoadingVitals(false);
    }
  };

  // Auto-fetch latest vitals whenever patientUhid changes
  useEffect(() => {
    const uhid = patientUhid.trim();
    if (!uhid) {
      setLatestVitalsRecord(null);
      setVitalsSourceUhid("");
      setPreviousPrescriptions([]);
      return;
    }
    if (uhid === vitalsSourceUhid) return;

    // Fetch vitals & saved prescriptions if exact registered patient match, starts with PAT-, or has length >= 4
    const isExact = registeredPatients.some((p) => (p.patient_id || "").toLowerCase() === uhid.toLowerCase());
    if (isExact || uhid.toUpperCase().startsWith("PAT-") || uhid.length >= 4) {
      const timer = setTimeout(() => {
        const matched = registeredPatients.find((p) => (p.patient_id || "").toLowerCase() === uhid.toLowerCase());
        void loadPatientLatestVitals(uhid, matched);
        void fetchPatientPreviousPrescriptions(uhid);
      }, 250);
      return () => clearTimeout(timer);
    }
  }, [patientUhid, vitalsSourceUhid, registeredPatients]);

  // Visit type must follow the patient's real admission status, not just their latest appointment row:
  // an admitted patient shows "IP Admission (ward / bed)"; a discharged / never-admitted patient whose
  // latest appointment was registered as IP falls back to OP Consultation.
  useEffect(() => {
    const uhid = patientUhid.trim();
    if (!uhid) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const adm = await apiFetch<{ is_inpatient?: boolean; ward?: string; room_no?: string; bed_no?: string }>(
          `/api/patients/${encodeURIComponent(uhid)}/active-admission`
        );
        if (cancelled) return;
        if (adm?.is_inpatient) {
          const loc = [adm.ward, adm.bed_no && adm.bed_no !== "Pending Allotment" ? `Bed ${adm.bed_no}` : ""].filter(Boolean).join(", ");
          setVisitType(`IP Admission${loc ? ` (${loc})` : ""}`);
        } else {
          setVisitType((vt) => (/^\s*(ip|inpatient)\b/i.test(vt) ? "OP Consultation" : vt));
        }
      } catch {
        // Unknown patient / no access: keep whatever the queue or search provided.
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [patientUhid, activeQueueItem?.appointmentId]);

  // Fetch saved & older prescriptions for patient (displayed in bottom section instead of autofilling the active form)
  const fetchPatientPreviousPrescriptions = async (uhid: string) => {
    if (!uhid || !uhid.trim()) {
      setPreviousPrescriptions([]);
      return [];
    }
    setLoadingPreviousPrescriptions(true);
    try {
      const res = await apiFetch<{ prescriptions?: any[] }>(`/api/prescriptions?patient_id=${encodeURIComponent(uhid.trim())}`);
      const prescList = res?.prescriptions && Array.isArray(res.prescriptions) ? res.prescriptions : [];
      setPreviousPrescriptions(prescList);
      return prescList;
    } catch {
      setPreviousPrescriptions([]);
      return [];
    } finally {
      setLoadingPreviousPrescriptions(false);
    }
  };

  // Print a specific older prescription in the exact HospAI A4 format without touching the active form
  const handlePrintOlderRx = (rx: any) => {
    setPrintingOlderRx(rx);
    const cleanup = () => {
      window.removeEventListener("afterprint", cleanup);
      setPrintingOlderRx(null);
    };
    window.addEventListener("afterprint", cleanup);
    setTimeout(() => window.print(), 250);
  };

  // Select patient from queue
  const handleSelectPatient = async (patient: QueueItem) => {
    // Enforce single active consultation limit per doctor
    if (patient.status === "Waiting") {
      const targetDoctor = (patient.doctor && patient.doctor !== "-") ? patient.doctor : doctorName;
      if (targetDoctor) {
        const alreadyInConsultation = queue.find(
          (item) =>
            item.status === "In Consultation" &&
            item.appointmentId !== patient.appointmentId &&
            item.doctor &&
            item.doctor.trim().toLowerCase() === targetDoctor.trim().toLowerCase()
        );
        if (alreadyInConsultation) {
          setNotice({
            type: "error",
            message: "Already a patient is present in consultation.",
          });
          return;
        }
      }
    }

    setActiveQueueItem(patient);
    setPatientLocked(true);
    setAppointmentId(patient.appointmentId || null);
    setAppointmentToken(patient.token);
    setPatientUhid(patient.uhid);
    setPatientName(patient.name);
    setPatientPhone(patient.phone || "");
    setPatientPhoneCode(cleanCountryCode((patient as { phone_country_code?: string | null }).phone_country_code));
    setVisitType(patient.visitType || "OP Consultation");

    if (patient.doctor && patient.doctor !== "-") {
      setDoctorName(patient.doctor);
    }
    if (patient.department && patient.department !== "-") {
      setDepartment(patient.department);
    }

    // Parse age and gender if available
    if (patient.ageGender) {
      const parts = patient.ageGender.split("/").map((p) => p.trim());
      if (parts[0]) setPatientAge(parts[0]);
      if (parts[1]) setPatientGender(parts[1]);
    }

    // Symptoms
    if (patient.symptoms) {
      setSymptoms(patient.symptoms);
    }

    // If patient is in 'Waiting' status, mark them as 'In Consultation' in queue & backend
    if (patient.status === "Waiting" && patient.appointmentId) {
      try {
        await apiFetch(`/api/appointments/${patient.appointmentId}`, {
          method: "PUT",
          body: JSON.stringify({ status: "in_consultation" }),
        });
        // Update local queue status
        setQueue((prev) =>
          prev.map((item) =>
            item.appointmentId === patient.appointmentId ? { ...item, status: "In Consultation" } : item
          )
        );
        setActiveQueueItem((prev) => (prev ? { ...prev, status: "In Consultation" } : prev));
      } catch (err: any) {
        setNotice({
          type: "error",
          message: err?.message || "Already a patient is present in consultation.",
        });
        return;
      }
    }

    // Fetch saved prescriptions for this patient (displayed in the bottom section, without autofilling the form)
    if (patient.uhid) {
      void fetchPatientPreviousPrescriptions(patient.uhid);
      setNotice({
        type: "info",
        message: `Selected Token #${patient.token}: ${patient.name} (${patient.uhid || "UHID Pending"}). Ready for consultation.`,
      });
      void loadPatientLatestVitals(patient.uhid, patient);
    } else {
      setPreviousPrescriptions([]);
      setNotice({
        type: "info",
        message: `Selected Token #${patient.token}: ${patient.name} (${patient.uhid || "UHID Pending"}). Ready for consultation.`,
      });
    }
  };

  // Select next waiting patient in queue
  const handleNextPatient = () => {
    const nextWaiting = queue.find((i) => i.status === "Waiting");
    if (nextWaiting) {
      void handleSelectPatient(nextWaiting);
    } else {
      const nextInConsultation = queue.find((i) => i.status === "In Consultation" && i.id !== activeQueueItem?.id);
      if (nextInConsultation) {
        void handleSelectPatient(nextInConsultation);
      } else {
        setNotice({ type: "info", message: "No more waiting patients in today's OPD queue." });
      }
    }
  };

  // Auto-open patient when navigated from OP Queue Management's 'i' -> Prescription action
  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem("hospai_open_rx_patient");
    } catch {
      return;
    }
    if (!raw) return;
    let payload: { uhid?: string; name?: string; appointmentId?: number; token?: string; doctor?: string; department?: string } | null = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      sessionStorage.removeItem("hospai_open_rx_patient");
      return;
    }
    if (!payload?.uhid && !payload?.appointmentId) {
      sessionStorage.removeItem("hospai_open_rx_patient");
      return;
    }
    const match = queue.find(
      (q) =>
        (payload!.appointmentId && q.appointmentId === payload!.appointmentId) ||
        (payload!.uhid && q.uhid && q.uhid.toLowerCase() === payload!.uhid.toLowerCase())
    );
    if (match) {
      sessionStorage.removeItem("hospai_open_rx_patient");
      void handleSelectPatient(match);
    } else if (queue.length > 0 && payload.uhid) {
      sessionStorage.removeItem("hospai_open_rx_patient");
      setPatientUhid(payload.uhid);
      if (payload.name) setPatientName(payload.name);
      if (payload.doctor && payload.doctor !== "-") setDoctorName(payload.doctor);
      if (payload.department && payload.department !== "-") setDepartment(payload.department);
      if (payload.appointmentId) setAppointmentId(payload.appointmentId);
      if (payload.token) setAppointmentToken(payload.token);
      void loadPatientLatestVitals(payload.uhid);
      void fetchPatientPreviousPrescriptions(payload.uhid);
    }
  }, [queue]);

  // Medicine management
  const handleAddMedicine = () => {
    const newMed: MedicineItem = {
      id: `med-${Date.now()}`,
      medicine_name: "",
      dosage: "",
      frequency: "",
      duration: "",
      instructions: "",
    };
    setMedicines([...medicines, newMed]);
  };

  const handleRemoveMedicine = (id: string) => {
    setMedicines(medicines.filter((m) => m.id !== id));
  };

  const handleUpdateMedicine = (id: string, field: keyof MedicineItem, val: string) => {
    setMedicines(medicines.map((m) => (m.id === id ? { ...m, [field]: val } : m)));
  };

  // Quick follow-up days
  const handleSetFollowUpDays = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    setFollowUpDate(d.toLocaleDateString("en-CA"));
  };

  // Reset / Clear prescription form for the next patient
  const clearPrescriptionForm = () => {
    setActiveQueueItem(null);
    setPatientLocked(false);
    setPatientUhid("");
    setPatientName("");
    setPatientAge("");
    setPatientGender("Male");
    setPatientPhone("");
    setPatientPhoneCode("+91");
    setAppointmentId(null);
    setAppointmentToken("");
    setVisitType("OP Consultation");
    setSymptoms("");
    setDiagnosis("");
    setVitalsBp("");
    setVitalsPulse("");
    setVitalsTemp("");
    setVitalsWeight("");
    setVitalsSpo2("");
    setLoadingVitals(false);
    setLatestVitalsRecord(null);
    setVitalsSourceUhid("");
    setLabFbs("");
    setLabPpbs("");
    setLabHba1c("");
    setLabTchol("");
    setLabLdl("");
    setLabTgl("");
    setLabVitd("");
    setMedicines([
      {
        id: "med-1",
        medicine_name: "",
        dosage: "",
        frequency: "",
        duration: "",
        instructions: "",
      },
    ]);
    setLabTests("");
    setAdvice("");
    const d = new Date();
    d.setDate(d.getDate() + 5);
    setFollowUpDate(d.toLocaleDateString("en-CA"));
    setSendToPharmacy(true);
    setPatientSearchTerm("");
    setSearchResults([]);
    setOcrFileName("");
    if (ocrPreviewUrl) {
      URL.revokeObjectURL(ocrPreviewUrl);
      setOcrPreviewUrl("");
    }
  };

  // Complete Consultation handler
  const handleCompleteConsultation = async (andPrint: boolean = false) => {
    if (!patientUhid.trim() && !patientName.trim()) {
      setNotice({ type: "warning", message: "Please select a patient from the Queue or enter patient details." });
      return;
    }

    if (!doctorName.trim()) {
      setNotice({ type: "warning", message: "Select the consulting doctor (from Doctor Scheduling) before completing the consultation." });
      return;
    }

    if (!patientUhid.trim()) {
      setNotice({ type: "warning", message: "A valid Patient UHID is required to file this clinical prescription." });
      return;
    }

    setSubmitting(true);

    try {
      // A patient chosen by UHID (not from the queue) still has a queue entry: complete that one too.
      let effectiveAppointmentId = appointmentId;
      if (!effectiveAppointmentId) {
        const open = await findOpenAppointment(patientUhid.trim());
        if (open) effectiveAppointmentId = open.id;
      }

      // 1. Save prescription via POST /api/prescriptions
      const prescPayload = {
        patient_id: patientUhid.trim(),
        appointment_id: effectiveAppointmentId,
        doctor_name: doctorName.trim(),
        department: department.trim(),
        diagnosis: diagnosis.trim(),
        lab_tests: labTests.trim(),
        advice: advice.trim(),
        follow_up_date: followUpDate || null,
        lab_fbs: labFbs || null,
        lab_ppbs: labPpbs || null,
        lab_hba1c: labHba1c || null,
        lab_tchol: labTchol || null,
        lab_ldl: labLdl || null,
        lab_tgl: labTgl || null,
        lab_vitd: labVitd || null,
        medicines: medicines.filter((m) => m.medicine_name.trim()),
        send_to_pharmacy: sendToPharmacy,
        complete_consultation: true,
        // Saved server-side to the patient's vitals history (Patients + Patient Journey).
        vitals: {
          bp: vitalsBp.trim() || undefined,
          pulse: vitalsPulse ? parseInt(vitalsPulse.replace(/[^0-9]/g, ""), 10) || undefined : undefined,
          temperature: vitalsTemp ? parseFloat(vitalsTemp.replace(/[^0-9.]/g, "")) || undefined : undefined,
          weight: vitalsWeight ? parseFloat(vitalsWeight.replace(/[^0-9.]/g, "")) || undefined : undefined,
          spo2: vitalsSpo2 ? parseFloat(vitalsSpo2.replace(/[^0-9.]/g, "")) || undefined : undefined,
        },
      };

      const saved = await apiFetch<{ ip_order?: { indent_no: string; items: number } | null }>("/api/prescriptions", {
        method: "POST",
        body: JSON.stringify(prescPayload),
      });
      if (patientUhid.trim()) {
        void fetchPatientPreviousPrescriptions(patientUhid.trim());
      }

      // 2. Explicitly update appointment status to 'completed' in appointments table
      if (effectiveAppointmentId) {
        try {
          await apiFetch(`/api/appointments/${effectiveAppointmentId}`, {
            method: "PUT",
            body: JSON.stringify({ status: "completed" }),
          });
        } catch {
          // non-fatal if clinical.py already updated status
        }
      }

      // 3. Update local Queue state to reflect Completed immediately
      const completedToken = appointmentToken || (activeQueueItem ? activeQueueItem.token : "");
      const completedName = patientName;

      setQueue((prevQueue) => {
        const updated = prevQueue.map((item) => {
          if (
            (effectiveAppointmentId && item.appointmentId === effectiveAppointmentId) ||
            (item.uhid && item.uhid === patientUhid)
          ) {
            return { ...item, status: "Completed" as const };
          }
          return item;
        });

        // Also update local storage for queue sync with Queue Management page
        try {
          localStorage.setItem("hospai_op_queue_v2", JSON.stringify(updated));
        } catch {
          // silent
        }
        return updated;
      });

      // Dispatch event and update timestamp to notify OpQueuePage in other tabs / current window
      window.dispatchEvent(new Event("hospai_queue_sync"));
      try {
        localStorage.setItem("hospai_queue_updated_at", String(Date.now()));
      } catch {
        // silent
      }

      if (activeQueueItem) {
        setActiveQueueItem({ ...activeQueueItem, status: "Completed" });
      }

      // 4. Success Toast Notification
      setNotice({
        type: "success",
        message: saved?.ip_order
          ? `Prescription saved for admitted patient ${completedName}. ${saved.ip_order.items} medicine(s) sent to Pharmacy > IP Dispense as medication order ${saved.ip_order.indent_no}.`
          : `Consultation completed for Token #${completedToken || "1"} (${completedName})! Prescription generated and status successfully reflected under Queue Management.`,
      });

      // 5. If print was requested, open print dialog and clear form after print; otherwise clear immediately
      if (andPrint) {
        // The consultation is already saved and completed above. Print first, and clear the form only once the
        // print dialog has closed (printed or cancelled): clearing straight after window.print() could blank the sheet.
        const finish = () => {
          window.removeEventListener("afterprint", finish);
          clearPrescriptionForm();
        };
        window.addEventListener("afterprint", finish);
        setTimeout(() => window.print(), 400);
      } else {
        clearPrescriptionForm();
      }
    } catch (error) {
      reportError(setNotice, error as { message?: string; status?: number }, "Failed to complete consultation.");
    } finally {
      setSubmitting(false);
    }
  };

  // Save Draft (without completing consultation)
  const handleSaveDraft = async () => {
    if (!patientUhid.trim()) {
      setNotice({ type: "warning", message: "Patient UHID is required to save prescription." });
      return;
    }

    setSubmitting(true);
    try {
      const prescPayload = {
        patient_id: patientUhid.trim(),
        appointment_id: appointmentId,
        doctor_name: doctorName.trim(),
        department: department.trim(),
        diagnosis: diagnosis.trim(),
        lab_tests: labTests.trim(),
        advice: advice.trim(),
        follow_up_date: followUpDate || null,
        lab_fbs: labFbs || null,
        lab_ppbs: labPpbs || null,
        lab_hba1c: labHba1c || null,
        lab_tchol: labTchol || null,
        lab_ldl: labLdl || null,
        lab_tgl: labTgl || null,
        lab_vitd: labVitd || null,
        medicines: medicines.filter((m) => m.medicine_name.trim()),
        send_to_pharmacy: sendToPharmacy,
        complete_consultation: false,
        vitals: {
          bp: vitalsBp.trim() || undefined,
          pulse: vitalsPulse ? parseInt(vitalsPulse.replace(/[^0-9]/g, ""), 10) || undefined : undefined,
          temperature: vitalsTemp ? parseFloat(vitalsTemp.replace(/[^0-9.]/g, "")) || undefined : undefined,
          weight: vitalsWeight ? parseFloat(vitalsWeight.replace(/[^0-9.]/g, "")) || undefined : undefined,
          spo2: vitalsSpo2 ? parseFloat(vitalsSpo2.replace(/[^0-9.]/g, "")) || undefined : undefined,
        },
      };

      await apiFetch("/api/prescriptions", {
        method: "POST",
        body: JSON.stringify(prescPayload),
      });
      if (patientUhid.trim()) {
        void fetchPatientPreviousPrescriptions(patientUhid.trim());
      }

      setNotice({
        type: "success",
        message: `Prescription draft saved successfully for ${patientName}.`,
      });
    } catch (error) {
      reportError(setNotice, error as { message?: string; status?: number }, "Failed to save prescription draft.");
    } finally {
      setSubmitting(false);
    }
  };

  // Share digital prescription via WhatsApp
  const handleShareWhatsAppPrescription = () => {
    if (!patientName.trim()) {
      setNotice({ type: "warning", message: "Please select a patient first to share the prescription." });
      return;
    }
    const medsList = medicines
      .filter((m) => m.medicine_name.trim())
      .map((m, idx) => `${idx + 1}. *${m.medicine_name}* (${m.dosage || "-"}) — ${m.frequency || "-"} for ${m.duration || "-"} (${m.instructions || "-"})`)
      .join("\n");

    const text = [
      `🏥 *HospAI Hospital — Digital Prescription*`,
      `----------------------------------------`,
      `👤 *Patient:* ${patientName} (${patientUhid || "OPD"})`,
      patientAge || patientGender ? `ℹ️ *Age/Gender:* ${patientAge ? `${patientAge}y` : ""} ${patientGender || ""}` : "",
      `👨‍⚕️ *Consultant:* ${doctorName} (${department})`,
      `📅 *Date:* ${new Date().toLocaleDateString("en-IN")}`,
      diagnosis ? `🩺 *Diagnosis:* ${diagnosis}` : "",
      symptoms ? `🤒 *Symptoms:* ${symptoms}` : "",
      (vitalsBp || vitalsPulse || vitalsTemp || vitalsWeight || vitalsSpo2)
        ? `📊 *Vitals:* ${[
            vitalsBp ? `BP ${vitalsBp}` : "",
            vitalsPulse ? `Pulse ${vitalsPulse}` : "",
            vitalsTemp ? `Temp ${vitalsTemp}` : "",
            vitalsWeight ? `Wt ${vitalsWeight}` : "",
            vitalsSpo2 ? `SpO2 ${vitalsSpo2}` : "",
          ].filter(Boolean).join(", ")}`
        : "",
      (labFbs || labPpbs || labHba1c || labTchol || labLdl || labTgl || labVitd)
        ? `🔬 *Recent Labs:* ${[
            labFbs ? `FBS ${labFbs} mg/dL` : "",
            labPpbs ? `PPBS ${labPpbs} mg/dL` : "",
            labHba1c ? `HbA1c ${labHba1c}%` : "",
            labTchol ? `T.Chol ${labTchol} mg/dL` : "",
            labLdl ? `LDL ${labLdl} mg/dL` : "",
            labTgl ? `TGL ${labTgl} mg/dL` : "",
            labVitd ? `Vit-D ${labVitd} ng/mL` : "",
          ].filter(Boolean).join(", ")}`
        : "",
      medsList ? `\n💊 *Prescribed Medicines:*\n${medsList}` : "",
      labTests ? `\n🔬 *Advised Lab Tests:* ${labTests}` : "",
      advice ? `\n💡 *Doctor's Advice:* ${advice}` : "",
      followUpDate ? `\n🗓️ *Follow-up Date:* ${followUpDate}` : "",
      `----------------------------------------`,
      `Wishing you good health & a speedy recovery! Valid electronic prescription.`,
    ].filter(Boolean).join("\n");

    const stored = splitStoredPhone(patientPhone, patientPhoneCode);
    const countryCoded = toWhatsAppNumber(stored.countryCode, stored.value);
    const url = countryCoded
      ? `https://wa.me/${countryCoded}?text=${encodeURIComponent(text)}`
      : `https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`;
    window.open(url, "_blank");
    setNotice({
      type: "success",
      message: `WhatsApp launched with digital prescription for ${patientName}!`,
    });
  };

  // Live search registered patients as user types
  const handleLiveSearchRegistered = (term: string) => {
    setPatientSearchTerm(term);
    const q = term.trim().toLowerCase();
    if (!q) {
      setSearchResults([]);
      return;
    }
    // Instant client-side match from registeredPatients cache
    const localMatches = registeredPatients.filter((p) => {
      const uhid = (p.patient_id || p.id || "").toLowerCase();
      const name = getPatientFullName(p).toLowerCase();
      const phone = (p.phone || "").toLowerCase();
      return uhid.includes(q) || name.includes(q) || phone.includes(q);
    });
    setSearchResults(localMatches);

    // Also debounced server query if local cache is empty or incomplete
    if (localMatches.length === 0) {
      void apiFetch<{ patients?: any[] }>(`/api/patients?q=${encodeURIComponent(q)}`)
        .then((res) => {
          if (res?.patients && Array.isArray(res.patients)) {
            setSearchResults(res.patients);
          }
        })
        .catch(() => {});
    }
  };

  // Search registered patients for walk-ins
  const handleSearchRegisteredPatients = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!patientSearchTerm.trim()) {
      setSearchResults([]);
      return;
    }

    setSearchingPatient(true);
    try {
      const res = await apiFetch<{ patients?: any[] }>(`/api/patients?q=${encodeURIComponent(patientSearchTerm.trim())}`);
      const patients = res?.patients || [];
      setSearchResults(patients);
      if (patients.length === 0) {
        setNotice({ type: "info", message: `No registered patients found matching "${patientSearchTerm}".` });
      }
    } catch {
      const q = patientSearchTerm.trim().toLowerCase();
      const localMatches = registeredPatients.filter((p) => {
        const uhid = (p.patient_id || p.id || "").toLowerCase();
        const name = getPatientFullName(p).toLowerCase();
        const phone = (p.phone || "").toLowerCase();
        return uhid.includes(q) || name.includes(q) || phone.includes(q);
      });
      setSearchResults(localMatches);
    } finally {
      setSearchingPatient(false);
    }
  };

  const OPEN_APPOINTMENT_STATUSES = ["scheduled", "checked_in", "waiting", "pending", "in_consultation", "in consultation", "consulting"];

  /** The patient's current queue entry (not yet completed), so a patient picked by UHID is still linked to it. */
  const findOpenAppointment = async (uhid: string): Promise<any | null> => {
    try {
      const data = await apiFetch<{ appointments?: any[] }>(`/api/appointments?patient_id=${encodeURIComponent(uhid)}`);
      const today = new Date().toLocaleDateString("en-CA");
      const open = (data?.appointments || []).filter((a) => OPEN_APPOINTMENT_STATUSES.includes(String(a.status || "").trim().toLowerCase()));
      return open
        .sort((x, y) => (String(y.appointment_date || "").slice(0, 10) === today ? 1 : 0) - (String(x.appointment_date || "").slice(0, 10) === today ? 1 : 0)
          || String(y.appointment_date || "").localeCompare(String(x.appointment_date || "")))[0] || null;
    } catch {
      return null;
    }
  };

  const handlePickSearchedPatient = async (p: any) => {
    const uhid = p.patient_id || p.id || "";
    const fullName = getPatientFullName(p);
    setPatientLocked(true);
    setPatientUhid(uhid);
    setPatientName(fullName);
    setPatientAge(p.age ? String(p.age) : "");
    setPatientGender(p.gender || "Male");
    setPatientPhone(p.phone || "");
    setPatientPhoneCode(cleanCountryCode(p.phone_country_code));
    setVisitType(p.latest_visit_type || "OP Consultation");
    setAppointmentId(null);
    setAppointmentToken("Walk-in / Registered");
    setActiveQueueItem(null);
    setSearchResults([]);
    setPatientSearchTerm("");
    setPatientDirectoryModalOpen(false);
    setUhidDropdownOpen(false);

    // The patient's assigned doctor and department: from the list row when it carries them (the full
    // list does, search results do not), otherwise from their latest appointment. Both stay changeable.
    let assignedDoctor = p.latest_doctor_name && p.latest_doctor_name !== "-" ? String(p.latest_doctor_name) : "";
    let assignedDepartment = p.latest_department && p.latest_department !== "-" ? String(p.latest_department) : "";
    // Link the pick to the patient's open queue entry so completing the consultation also completes it in Queue Management.
    const openAppointment = uhid ? await findOpenAppointment(uhid) : null;
    if (openAppointment) {
      setAppointmentId(openAppointment.id);
      setAppointmentToken(String(openAppointment.token_no || openAppointment.id));
      assignedDoctor = assignedDoctor || String(openAppointment.doctor_name || "");
      assignedDepartment = assignedDepartment || String(openAppointment.department || "");
    }
    if ((!assignedDoctor || !assignedDepartment) && uhid) {
      try {
        const data = await apiFetch<{ appointments?: any[] }>(`/api/appointments?patient_id=${encodeURIComponent(uhid)}`);
        const latest = [...(data?.appointments || [])]
          .filter((a) => a.doctor_name)
          .sort((x, y) => String(y.appointment_date || "").localeCompare(String(x.appointment_date || "")))[0];
        if (latest) {
          assignedDoctor = assignedDoctor || String(latest.doctor_name);
          assignedDepartment = assignedDepartment || String(latest.department || "");
        }
      } catch {
        // No appointment to read: the doctor/department stay selectable from Doctor Scheduling.
      }
    }
    if (assignedDoctor) setDoctorName(assignedDoctor);
    if (assignedDepartment) setDepartment(assignedDepartment);
    else if (assignedDoctor && scheduleDepartments.get(assignedDoctor)) setDepartment(scheduleDepartments.get(assignedDoctor)!);

    // Fetch saved prescriptions for this patient (displayed in the bottom section, without autofilling the form)
    if (uhid) {
      void fetchPatientPreviousPrescriptions(uhid);
      setNotice({
        type: "success",
        message: `Loaded registered patient: ${fullName} (${uhid}). Ready for consultation.`,
      });
      void loadPatientLatestVitals(uhid, p);
    } else {
      setPreviousPrescriptions([]);
      setNotice({
        type: "success",
        message: `Loaded registered patient: ${fullName}. Ready for consultation.`,
      });
    }
  };

  const renderPrescriptionSheet = (opts: {
    patientName: string;
    dateTimeText: string;
    patientUhid: string;
    tokenText: string;
    ageGenderText: string;
    doctorName: string;
    department: string;
    diagnosis: string;
    vitals?: { bp?: string; pulse?: string; temp?: string; weight?: string; spo2?: string };
    labs?: { fbs?: string; ppbs?: string; hba1c?: string; tchol?: string; ldl?: string; tgl?: string; vitd?: string };
    medicines: Array<{ id?: string; medicine_name: string; dosage?: string; frequency?: string; duration?: string; instructions?: string }>;
    labTests?: string;
    advice?: string;
    followUpDate?: string;
    extraClass?: string;
    sheetRef?: React.RefObject<HTMLDivElement | null>;
  }) => {
    const validMeds = (opts.medicines || []).filter((m) => (m.medicine_name || "").trim());
    const v = opts.vitals || {};
    const l = opts.labs || {};
    return (
      <div className={`doctor-rx-sheet ${opts.extraClass || ""}`} ref={opts.sheetRef}>
        {/* Sheet Header */}
        <div className="rx-sheet-header">
          {(() => {
            const titleText = (docBrand?.hospital_title || "").trim();
            const tLen = titleText.length;
            const rxFontSize = tLen > 45 ? "15px" : tLen > 32 ? "18px" : tLen > 22 ? "21px" : "24px";
            const hasLogo = !!docBrand?.logo?.data_uri;
            const align = docBrand?.logo_alignment || "left";
            const titleAlign = docBrand?.title_alignment || "center";
            const titleAlignItems = titleAlign === "left" ? "flex-start" : titleAlign === "right" ? "flex-end" : "center";
            const titleCol = (
              <div
                className="rx-sheet-title-col"
                style={{
                  flex: 1,
                  width: "100%",
                  minWidth: 0,
                  textAlign: titleText ? titleAlign : (hasLogo ? "left" : "center"),
                  alignItems: titleText ? titleAlignItems : "center",
                }}
              >
                <div className="rx-sheet-brand-name" style={{ fontSize: rxFontSize, wordBreak: "break-word", whiteSpace: "pre-line" }}>
                  {titleText ? titleText : <>Hosp<span className="brand-red">AI</span></>}
                </div>
                {!titleText && <div className="rx-sheet-brand-sub">MULTISPECIALITY HOSPITAL & RESEARCH CENTRE</div>}
              </div>
            );
            if (!hasLogo) {
              if (titleText) return <div className="rx-sheet-logo-group" style={{ width: "100%", justifyContent: "center" }}>{titleCol}</div>;
              return (
                <div className="rx-sheet-logo-group">
                  <BrandLogo className="brand-logo-img" />
                  {titleCol}
                </div>
              );
            }
            const [lw, lh] = fitMm(docBrand!.logo!.width_px, docBrand!.logo!.height_px, docBrand!.logo_box_mm[0], docBrand!.logo_box_mm[1], docBrand!.auto_fit_scaling);
            const safeOffsetY = Math.max(docBrand!.logo_offset_y_mm ?? 0, -2.5);
            const logoImg = (
              <img
                src={docBrand!.logo!.data_uri}
                alt={docBrand!.hospital_title || "Hospital logo"}
                style={{ display: "block", width: `${lw}mm`, height: `${lh}mm`, maxWidth: "100%", objectFit: "contain", position: "relative", left: `${docBrand!.logo_offset_x_mm ?? 0}mm`, top: `${safeOffsetY}mm` }}
              />
            );
            const slot = (justify: string, visible: boolean) => (
              <div style={{ flexShrink: 0, width: `${lw}mm`, display: "flex", alignItems: "center", justifyContent: justify, overflow: "visible", visibility: visible ? "visible" : "hidden" }}>
                {visible ? logoImg : null}
              </div>
            );
            const wrap: React.CSSProperties = { width: "100%", display: "flex", alignItems: "center", gap: "3mm", padding: "2.5mm 0", overflow: "visible" };
            if (!titleText) {
              const j = align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start";
              return <div style={{ ...wrap, justifyContent: j }}>{logoImg}</div>;
            }
            if (align === "center") {
              return <div style={{ ...wrap, flexDirection: "column", justifyContent: "center" }}>{logoImg}{titleCol}</div>;
            }
            if (align === "right") {
              return <div style={{ ...wrap, justifyContent: "space-between" }}>{titleAlign === "center" ? slot("flex-start", false) : null}{titleCol}{slot("flex-end", true)}</div>;
            }
            return <div style={{ ...wrap, justifyContent: "space-between" }}>{slot("flex-start", true)}{titleCol}{titleAlign === "center" ? slot("flex-end", false) : null}</div>;
          })()}
        </div>

        <div className="rx-sheet-divider"></div>

        {/* Patient & Doctor Meta Grid */}
        <div className="rx-sheet-meta-grid">
          <div className="meta-item">
            <span className="meta-lbl">Patient Name</span>
            <span className="meta-sep">:</span>
            <span className="meta-val" style={{ fontWeight: 800, color: "#102a43" }}>
              {opts.patientName || "—"}
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Date & Time</span>
            <span className="meta-sep">:</span>
            <span className="meta-val">{opts.dateTimeText}</span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">UHID</span>
            <span className="meta-sep">:</span>
            <span className="meta-val" style={{ fontWeight: 700 }}>
              {opts.patientUhid || "—"}
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Token / Queue</span>
            <span className="meta-sep">:</span>
            <span className="meta-val">{opts.tokenText}</span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Age / Gender</span>
            <span className="meta-sep">:</span>
            <span className="meta-val">{opts.ageGenderText}</span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Doctor</span>
            <span className="meta-sep">:</span>
            <span className="meta-val" style={{ fontWeight: 700, color: "#0369a1" }}>
              {opts.doctorName || "—"}
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Department</span>
            <span className="meta-sep">:</span>
            <span className="meta-val">{opts.department || "—"}</span>
          </div>
          <div className="meta-item">
            <span className="meta-lbl">Diagnosis</span>
            <span className="meta-sep">:</span>
            <span className="meta-val" style={{ fontWeight: 700 }}>
              {opts.diagnosis || "Under Evaluation"}
            </span>
          </div>
        </div>

        <div style={{ height: "1px", background: "#e2e8f0", margin: "6px 0 10px" }}></div>

        {/* Vitals summary if recorded */}
        {(v.bp || v.pulse || v.temp || v.weight || v.spo2) ? (
          <div
            style={{
              fontSize: "11px",
              color: "#475569",
              background: "#f8fafc",
              padding: "4px 8px",
              borderRadius: "4px",
              display: "flex",
              gap: "16px",
              marginBottom: "8px",
            }}
          >
            {v.bp && <span><strong>BP:</strong> {v.bp}</span>}
            {v.pulse && <span><strong>Pulse:</strong> {v.pulse}</span>}
            {v.temp && <span><strong>Temp:</strong> {v.temp}</span>}
            {v.weight && <span><strong>Wt:</strong> {v.weight}</span>}
            {v.spo2 && <span><strong>SpO2:</strong> {v.spo2}</span>}
          </div>
        ) : null}

        {/* Recent Lab Parameters if recorded */}
        {(l.fbs || l.ppbs || l.hba1c || l.tchol || l.ldl || l.tgl || l.vitd) ? (
          <div
            className="rx-sheet-labs-box"
            style={{
              fontSize: "11px",
              color: "#0f172a",
              background: "#f8fafc",
              border: "1px solid #cbd5e1",
              padding: "5px 10px",
              borderRadius: "4px",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "12px",
              marginBottom: "8px",
            }}
          >
            <span style={{ fontWeight: 700, color: "#0369a1", display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span>🔬</span> Recent Lab Parameters:
            </span>
            {l.fbs && <span><strong>FBS:</strong> {l.fbs} <span style={{ fontSize: "10px", color: "#64748b" }}>mg/dL</span></span>}
            {l.ppbs && <span><strong>PPBS:</strong> {l.ppbs} <span style={{ fontSize: "10px", color: "#64748b" }}>mg/dL</span></span>}
            {l.hba1c && <span><strong>HbA1c:</strong> {l.hba1c}<span style={{ fontSize: "10px", color: "#64748b" }}>%</span></span>}
            {l.tchol && <span><strong>T. Chol:</strong> {l.tchol} <span style={{ fontSize: "10px", color: "#64748b" }}>mg/dL</span></span>}
            {l.ldl && <span><strong>LDL:</strong> {l.ldl} <span style={{ fontSize: "10px", color: "#64748b" }}>mg/dL</span></span>}
            {l.tgl && <span><strong>TGL:</strong> {l.tgl} <span style={{ fontSize: "10px", color: "#64748b" }}>mg/dL</span></span>}
            {l.vitd && <span><strong>Vit-D:</strong> {l.vitd} <span style={{ fontSize: "10px", color: "#64748b" }}>ng/mL</span></span>}
          </div>
        ) : null}

        {/* Rx Symbol */}
        <div className="rx-sheet-symbol">℞</div>

        {/* Medicines Box */}
        <div className="rx-sheet-meds-box">
          <table className="rx-sheet-table">
            <thead>
              <tr>
                <th style={{ width: "30px", textAlign: "center" }}>#</th>
                <th style={{ textAlign: "left" }}>Medicine / Formulation</th>
                <th style={{ width: "85px" }}>Dosage</th>
                <th style={{ width: "110px" }}>Frequency</th>
                <th style={{ width: "80px" }}>Duration</th>
                <th style={{ textAlign: "left" }}>Instructions</th>
              </tr>
            </thead>
            <tbody>
              {validMeds.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: "center", padding: "16px", color: "#94a3b8" }}>
                    No medicines added yet.
                  </td>
                </tr>
              ) : (
                validMeds.map((med, idx) => (
                  <tr key={med.id || `med-row-${idx}`}>
                    <td style={{ textAlign: "center", fontWeight: 700 }}>{idx + 1}</td>
                    <td style={{ fontWeight: 700 }}>{med.medicine_name}</td>
                    <td>{med.dosage || ""}</td>
                    <td>{med.frequency || ""}</td>
                    <td>{med.duration || ""}</td>
                    <td style={{ fontStyle: "italic", color: "#475569" }}>{med.instructions || ""}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Lab Investigations */}
        {opts.labTests && (
          <div style={{ margin: "8px 0", fontSize: "11.5px" }}>
            <strong style={{ color: "#102a43" }}>Investigations Advised:</strong>{" "}
            <span style={{ color: "#334e68" }}>{opts.labTests}</span>
          </div>
        )}

        {/* Clinical Advice */}
        {opts.advice && opts.advice.trim() ? (
          <div className="rx-sheet-advice">
            <div className="advice-title">Doctor's Advice & Guidelines:</div>
            <ul className="advice-list">
              {opts.advice.split("\n").filter(Boolean).map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {/* Follow-up date */}
        {opts.followUpDate && (
          <div style={{ marginTop: "10px", fontSize: "11.5px", fontWeight: 700, color: "#0369a1" }}>
            Review / Follow-up Visit on: {opts.followUpDate} (or earlier SOS)
          </div>
        )}

        {/* Doctor Details Block */}
        <div className="rx-sheet-signature-block">
          <div className="sig-name">{opts.doctorName}</div>
          <div className="sig-dept">{opts.department}</div>
          <div className="sig-reg">{docBrand?.hospital_title || "HospAI"} HMS</div>
        </div>

        {/* Footer */}
        <div className="rx-sheet-footer">
          This is a computer generated electronic prescription. Valid across {docBrand?.hospital_title || "HospAI"} Pharmacy and Diagnostic Labs.
        </div>
      </div>
    );
  };

  return (
    <div className="doctor-rx-page-root">
      {/* Print Styles for clean A4 paper output */}
      <style>{`
        .doctor-rx-older-print-host {
          display: none;
        }
        @media print {
          body * {
            visibility: hidden;
          }
          .doctor-rx-older-print-host {
            display: block !important;
            position: static !important;
            width: 100% !important;
            visibility: visible !important;
          }
          .doctor-rx-sheet:not(.doctor-rx-sheet--print-hidden),
          .doctor-rx-sheet:not(.doctor-rx-sheet--print-hidden) * {
            visibility: visible;
          }
          .doctor-rx-sheet--print-hidden {
            display: none !important;
          }
          .doctor-rx-sheet {
            position: absolute;
            left: 0;
            top: 0;
            width: 100% !important;
            max-width: 100% !important;
            min-height: calc(100vh - 2px) !important;
            box-sizing: border-box !important;
            margin: 0 !important;
            padding: 16px 24px 6px !important;
            box-shadow: none !important;
            border: none !important;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .doctor-rx-top-header,
          .doctor-rx-queue-section,
          .doctor-rx-queue-card,
          .doctor-rx-older-section,
          .doctor-rx-layout-split > :first-child,
          .doctor-rx-actions-row,
          .doctor-rx-actions-card,
          .doctor-rx-preview-header,
          .doctor-rx-sub-header {
            display: none !important;
          }
          ${buildHospaiPrintFooterCss()}
        }
      `}</style>

      {/* Top Header */}
      <div className="doctor-rx-top-header">
        <div>
          <div className="doctor-rx-breadcrumbs" style={{ marginBottom: "4px" }}>
            <span>OP Management</span> &rsaquo; <span>OPD Queue</span> &rsaquo;{" "}
            <span>Doctor Prescription {appointmentToken ? `(#Token ${appointmentToken})` : ""}</span>
          </div>
          <h1 className="doctor-rx-main-title">Doctor Prescription & Consultation</h1>
          <p className="doctor-rx-subtitle">
            OPD Live Consultation Workbench — Issue branded prescriptions and complete queued visits
          </p>
        </div>

        <div className="doctor-rx-doctor-pill-group">
          {onNavigate && (
            <button
              type="button"
              className="rx-outline-btn"
              onClick={() => onNavigate("op-queue-management")}
              title="Navigate to Queue Management module"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
              <span>Open Queue Management</span>
            </button>
          )}

          <div className="doctor-rx-profile-pill" title="Active Consulting Doctor">
            <div className="doctor-rx-profile-avatar">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1B3B5A" strokeWidth="2">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                <circle cx="12" cy="7" r="4" />
              </svg>
            </div>
            <div>
              <div className="doctor-rx-profile-name">{doctorName}</div>
              <div className="doctor-rx-profile-dept">{department}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Compact Workflow Stepper */}
      <div className="doctor-rx-sub-header">
        <div className="doctor-rx-stepper">
          <div className={`doctor-rx-step ${activeQueueItem ? "completed" : "active"}`}>
            <span className="doctor-rx-step-num">1</span>
            <span>Select Queued Patient</span>
          </div>
          <span className="doctor-rx-step-sep" aria-hidden="true">&rsaquo;</span>
          <div className={`doctor-rx-step ${activeQueueItem && diagnosis ? "completed" : activeQueueItem ? "active" : ""}`}>
            <span className="doctor-rx-step-num">2</span>
            <span>Clinical Diagnosis & Rx</span>
          </div>
          <span className="doctor-rx-step-sep" aria-hidden="true">&rsaquo;</span>
          <div className={`doctor-rx-step ${activeQueueItem?.status === "Completed" ? "completed" : ""}`}>
            <span className="doctor-rx-step-num">3</span>
            <span>Complete Consultation</span>
          </div>
        </div>
      </div>

      {/* =========================================================================
          PATIENT QUEUE WORKLIST SECTION (PROMINENT OPD QUEUE DISPLAY)
          ========================================================================= */}
      <section aria-label="OPD patient queue" className="doctor-rx-queue-card">
        <div className="doctor-rx-queue-head">
          <div className="doctor-rx-queue-title-group">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1B3B5A" strokeWidth="2" aria-hidden="true">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
            <h2 className="doctor-rx-queue-title">
              {topViewMode === "queue" ? "OPD Patient Queue" : "All Registered Patients Directory"}
            </h2>
            <button
              type="button"
              onClick={() => {
                setTopViewMode("queue");
                setQueueStatusFilter("ALL");
              }}
              className={`doctor-rx-queue-pill doctor-rx-queue-pill--primary ${topViewMode === "queue" && queueStatusFilter === "ALL" ? "is-active" : ""}`}
            >
              Today · {queueCounts.all} Active
            </button>
            <button
              type="button"
              onClick={() => {
                setTopViewMode("queue");
                setQueueStatusFilter("In Consultation");
              }}
              className={`doctor-rx-queue-pill doctor-rx-queue-pill--neutral ${topViewMode === "queue" && queueStatusFilter === "In Consultation" ? "is-active" : ""}`}
            >
              In Consultation: {queueCounts.inConsultation}
            </button>
            <button
              type="button"
              onClick={() => {
                setTopViewMode("queue");
                setQueueStatusFilter("Waiting");
              }}
              className={`doctor-rx-queue-pill doctor-rx-queue-pill--warning ${topViewMode === "queue" && queueStatusFilter === "Waiting" ? "is-active" : ""}`}
            >
              Waiting: {queueCounts.waiting}
            </button>
          </div>

          <div className="doctor-rx-queue-actions">
            <button
              type="button"
              onClick={() => {
                setTopViewMode("queue");
                setQueueStatusFilter(queueStatusFilter === "Waiting" ? "ALL" : "Waiting");
              }}
              className={`doctor-rx-queue-btn ${topViewMode === "queue" && queueStatusFilter === "Waiting" ? "is-active" : ""}`}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#1B3B5A" strokeWidth="2" aria-hidden="true">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              <span>
                {queueStatusFilter === "Waiting" ? `Show All (${queueCounts.all})` : `View Waiting (${queueCounts.waiting})`}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setTopViewMode(topViewMode === "directory" ? "queue" : "directory")}
              className={`doctor-rx-queue-btn ${topViewMode === "directory" ? "is-active" : ""}`}
            >
              <span>
                {topViewMode === "directory"
                  ? `Back to Queue (${queue.length})`
                  : `Registered (${registeredPatients.length})`}
              </span>
            </button>

            <button
              type="button"
              onClick={handleNextPatient}
              className="doctor-rx-queue-btn doctor-rx-queue-btn--primary"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                <line x1="5" y1="12" x2="19" y2="12" />
                <polyline points="12 5 19 12 12 19" />
              </svg>
              <span>Call Next Patient</span>
            </button>

            <button
              type="button"
              onClick={fetchLiveQueue}
              disabled={loadingQueue}
              title="Refresh Queue"
              className="doctor-rx-queue-icon-btn"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                style={{ animation: loadingQueue ? "spin 1s linear infinite" : "none" }}
              >
                <path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            </button>

            <button
              type="button"
              onClick={() => setIsQueueCollapsed(!isQueueCollapsed)}
              title={isQueueCollapsed ? "Show Queue" : "Hide Queue"}
              className="doctor-rx-queue-icon-btn"
            >
              {isQueueCollapsed ? "▼" : "▲"}
            </button>
          </div>
        </div>

        {/* Queue filter controls & cards */}
        {!isQueueCollapsed && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div className="doctor-rx-queue-filters">
              <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#5F6D7E"
                  strokeWidth="2"
                  style={{ position: "absolute", left: "10px", pointerEvents: "none" }}
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="text"
                  aria-label="Search queue"
                  placeholder={topViewMode === "queue" ? "Search queue by token, UHID, name, or phone..." : "Search registered patients by UHID, name, or phone..."}
                  value={queueSearch}
                  onChange={(e) => setQueueSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (topViewMode === "queue" && filteredQueue.length > 0) {
                        void handleSelectPatient(filteredQueue[0]);
                      }
                    }
                  }}
                  className="doctor-rx-queue-filter-input"
                  style={{ paddingLeft: "32px", paddingRight: queueSearch ? "28px" : "10px" }}
                />
                {queueSearch && (
                  <button
                    type="button"
                    onClick={() => setQueueSearch("")}
                    title="Clear search"
                    style={{
                      position: "absolute",
                      right: "8px",
                      background: "none",
                      border: "none",
                      color: "#5F6D7E",
                      cursor: "pointer",
                      padding: "2px 5px",
                      fontSize: "12px",
                      fontWeight: 700,
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>

              <input
                type="date"
                aria-label="Queue date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="doctor-rx-queue-filter-input"
                style={{ fontVariantNumeric: "tabular-nums" }}
              />

              <select
                aria-label="Filter by department"
                value={selectedDepartment}
                onChange={(e) => setSelectedDepartment(e.target.value)}
                className="doctor-rx-queue-filter-select"
              >
                <option value="All Departments">All Departments</option>
                {departmentsList.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by doctor"
                value={selectedDoctor}
                onChange={(e) => setSelectedDoctor(e.target.value)}
                className="doctor-rx-queue-filter-select"
              >
                <option value="All Doctors">All Doctors</option>
                {doctorsList.map((doc) => (
                  <option key={doc} value={doc}>
                    {doc}
                  </option>
                ))}
              </select>
            </div>

            {/* Queue Cards or Registered Patients Directory */}
            {topViewMode === "directory" ? (
              loadingRegisteredPatients ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                  Loading registered patients directory...
                </div>
              ) : displayedRegistered.length === 0 ? (
                <div
                  style={{
                    padding: "24px",
                    textAlign: "center",
                    background: "#f8fafc",
                    borderRadius: "8px",
                    border: "1px dashed #cbd5e1",
                    color: "#64748b",
                    fontSize: "13px",
                  }}
                >
                  No registered patients found matching "{queueSearch}".
                </div>
              ) : (
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                    <span style={{ fontSize: "12px", color: "#64748b", fontWeight: 600 }}>
                      Showing {displayedRegistered.length} registered patient{displayedRegistered.length === 1 ? "" : "s"} with UHID:
                    </span>
                    <button
                      type="button"
                      onClick={() => setPatientDirectoryModalOpen(true)}
                      style={{
                        background: "#0284c7",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "5px",
                        padding: "4px 10px",
                        fontSize: "11.5px",
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      Open Full Directory Table ↗
                    </button>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))",
                      gap: "12px",
                      maxHeight: "310px",
                      overflowY: "auto",
                      padding: "2px",
                    }}
                  >
                    {displayedRegistered.map((p) => {
                      const uhid = p.patient_id || p.id || "";
                      const fullName = getPatientFullName(p);
                      const isSelected = patientUhid === uhid;

                      return (
                        <div
                          key={uhid}
                          onClick={() => handlePickSearchedPatient(p)}
                          style={{
                            padding: "12px 14px",
                            borderRadius: "8px",
                            border: isSelected ? "2px solid #0284c7" : "1px solid #e2e8f0",
                            background: isSelected ? "#f0f9ff" : "#ffffff",
                            cursor: "pointer",
                            boxShadow: isSelected ? "0 2px 8px rgba(2, 132, 199, 0.15)" : "0 1px 3px rgba(0, 0, 0, 0.03)",
                            transition: "all 0.15s ease",
                            display: "flex",
                            flexDirection: "column",
                            gap: "6px",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <span
                              style={{
                                background: "#e0f2fe",
                                color: "#0369a1",
                                fontSize: "11px",
                                fontWeight: 800,
                                padding: "2px 7px",
                                borderRadius: "4px",
                                border: "1px solid #bae6fd",
                              }}
                            >
                              {uhid}
                            </span>
                            <span style={{ fontSize: "11px", color: "#64748b" }}>
                              {p.gender || "Patient"} {p.age ? `• ${p.age}y` : ""}
                            </span>
                          </div>

                          <div style={{ fontWeight: 800, fontSize: "14px", color: "#102a43" }}>
                            {fullName}
                          </div>

                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11.5px", color: "#627d98" }}>
                            <span>Ph: {p.phone || "—"}</span>
                            <span style={{ color: "#0284c7", fontWeight: 700 }}>Prescribe →</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )
            ) : loadingQueue ? (
              <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                Loading live appointments queue...
              </div>
            ) : filteredQueue.length === 0 ? (
              <div>
                {queueSearch.trim() ? (
                  <div
                    style={{
                      padding: "24px",
                      textAlign: "center",
                      background: "#f8fafc",
                      borderRadius: "8px",
                      border: "1px dashed #cbd5e1",
                      color: "#64748b",
                      fontSize: "13px",
                    }}
                  >
                    No patients in today's queue match "{queueSearch}".
                  </div>
                ) : queueStatusFilter === "In Consultation" && queueCounts.waiting > 0 ? (
                  <div
                    style={{
                      padding: "24px",
                      textAlign: "center",
                      background: "#f8fafc",
                      borderRadius: "8px",
                      border: "1px dashed #cbd5e1",
                      color: "#64748b",
                      fontSize: "13px",
                    }}
                  >
                    No patients currently under consultation. You have <strong>{queueCounts.waiting}</strong> patient(s) waiting in queue.
                    <div style={{ marginTop: "10px", display: "flex", justifyContent: "center", gap: "8px" }}>
                      <button
                        type="button"
                        onClick={() => setQueueStatusFilter("Waiting")}
                        style={{
                          background: "#0284c7",
                          color: "#ffffff",
                          border: "none",
                          borderRadius: "6px",
                          padding: "6px 14px",
                          fontSize: "12px",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                      >
                        View Waiting Patients ({queueCounts.waiting}) →
                      </button>
                      <button
                        type="button"
                        onClick={handleNextPatient}
                        style={{
                          background: "#f0fdf4",
                          color: "#166534",
                          border: "1px solid #86efac",
                          borderRadius: "6px",
                          padding: "6px 14px",
                          fontSize: "12px",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                      >
                        Call Next Waiting Patient 🔔
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      padding: "24px",
                      textAlign: "center",
                      background: "#f8fafc",
                      borderRadius: "8px",
                      border: "1px dashed #cbd5e1",
                      color: "#64748b",
                      fontSize: "13px",
                    }}
                  >
                    No patients found in queue for this selection. New appointments registered via Patient Registration will appear here automatically.
                    <div style={{ marginTop: "10px" }}>
                      <button
                        type="button"
                        onClick={() => setTopViewMode("directory")}
                        style={{
                          background: "#e0f2fe",
                          color: "#0369a1",
                          border: "1px solid #bae6fd",
                          borderRadius: "6px",
                          padding: "6px 14px",
                          fontSize: "12px",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                      >
                        👥 Choose from All Registered Patients (UHID) ({registeredPatients.length})
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))",
                  gap: "12px",
                  maxHeight: "310px",
                  overflowY: "auto",
                  padding: "2px",
                }}
              >
                {filteredQueue.map((item) => {
                  const isSelected = activeQueueItem?.id === item.id || (appointmentId && item.appointmentId === appointmentId);
                  const isWaiting = item.status === "Waiting";
                  const isInConsultation = item.status === "In Consultation";
                  const isCompleted = item.status === "Completed";

                  return (
                    <div
                      key={item.id}
                      onClick={() => handleSelectPatient(item)}
                      style={{
                        padding: "12px 14px",
                        borderRadius: "8px",
                        border: isSelected ? "2px solid #0284c7" : "1px solid #e2e8f0",
                        background: isSelected ? "#f0f9ff" : isCompleted ? "#fbfdfc" : "#ffffff",
                        cursor: "pointer",
                        boxShadow: isSelected ? "0 2px 8px rgba(2, 132, 199, 0.15)" : "0 1px 3px rgba(0, 0, 0, 0.03)",
                        transition: "all 0.15s ease",
                        display: "flex",
                        flexDirection: "column",
                        gap: "6px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <span
                            style={{
                              background: "#0f172a",
                              color: "#ffffff",
                              fontSize: "11px",
                              fontWeight: 800,
                              padding: "2px 7px",
                              borderRadius: "4px",
                              letterSpacing: "0.02em",
                            }}
                          >
                            Token #{item.token}
                          </span>
                          <span style={{ fontSize: "11.5px", color: "#64748b", fontWeight: 600 }}>
                            {item.appointmentTime}
                          </span>
                        </div>

                        {/* Status badge */}
                        <span
                          style={{
                            fontSize: "11px",
                            fontWeight: 700,
                            padding: "2px 8px",
                            borderRadius: "12px",
                            background: isCompleted ? "#dcfce7" : isInConsultation ? "#e0f2fe" : "#fef3c7",
                            color: isCompleted ? "#15803d" : isInConsultation ? "#0369a1" : "#b45309",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          {isCompleted && "✓ "}
                          {isInConsultation && "● "}
                          {item.status}
                        </span>
                      </div>

                      <div style={{ fontWeight: 800, fontSize: "14px", color: "#102a43", lineHeight: 1.2 }}>
                        {item.name}
                      </div>

                      <div style={{ fontSize: "11.5px", color: "#64748b", display: "flex", gap: "8px" }}>
                        <span>UHID: <strong>{item.uhid || "Pending"}</strong></span>
                        {item.ageGender && <span>• {item.ageGender}</span>}
                      </div>

                      <div style={{ fontSize: "11px", color: "#475569" }}>
                        <span>{item.department}</span> {item.doctor && item.doctor !== "-" ? `• ${item.doctor}` : ""}
                      </div>

                      {item.symptoms && (
                        <div
                          style={{
                            fontSize: "11px",
                            color: "#b45309",
                            background: "#fffbeb",
                            padding: "3px 6px",
                            borderRadius: "4px",
                            border: "1px dashed #fde68a",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={item.symptoms}
                        >
                          Chief Complaint: {item.symptoms}
                        </div>
                      )}

                      <div style={{ marginTop: "4px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: "10.5px", color: "#94a3b8" }}>{item.visitType}</span>
                        <span
                          style={{
                            fontSize: "11.5px",
                            fontWeight: 700,
                            color: isSelected ? "#0284c7" : isCompleted ? "#059669" : "#0369a1",
                          }}
                        >
                          {isSelected ? "Currently Selected ✓" : isCompleted ? "View Old Prescription 📋" : "Select & Prescribe →"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {/* =========================================================================
          MAIN 2-COLUMN SPLIT SCREEN: LEFT = PRESCRIPTION FORM, RIGHT = LIVE A4 PREVIEW
          ========================================================================= */}
      <div className="doctor-rx-layout-split">
        {/* LEFT COLUMN: Clinical Inputs & Prescription Form */}
        <div>
          <VoiceConsultationBar
            patientId={patientUhid || activeQueueItem?.uhid || activeQueueItem?.id || ""}
            appointmentId={activeQueueItem?.id || ""}
            setNotice={setNotice}
            canUndo={Boolean(voiceSnapshot)}
            onUndoAutofill={() => {
              if (!voiceSnapshot) return;
              setSymptoms(voiceSnapshot.symptoms);
              setDiagnosis(voiceSnapshot.diagnosis);
              setVitalsBp(voiceSnapshot.vitalsBp);
              setVitalsPulse(voiceSnapshot.vitalsPulse);
              setVitalsTemp(voiceSnapshot.vitalsTemp);
              setVitalsWeight(voiceSnapshot.vitalsWeight);
              setVitalsSpo2(voiceSnapshot.vitalsSpo2);
              setLabFbs(voiceSnapshot.labFbs);
              setLabPpbs(voiceSnapshot.labPpbs);
              setLabHba1c(voiceSnapshot.labHba1c);
              setLabTchol(voiceSnapshot.labTchol);
              setLabLdl(voiceSnapshot.labLdl);
              setLabTgl(voiceSnapshot.labTgl);
              setLabVitd(voiceSnapshot.labVitd);
              setMedicines(voiceSnapshot.medicines);
              setLabTests(voiceSnapshot.labTests);
              setAdvice(voiceSnapshot.advice);
              setFollowUpDate(voiceSnapshot.followUpDate);
              setVoiceSnapshot(null);
              setNotice({ type: "info", message: "Reverted voice-populated fields." });
            }}
            onApplyExtracted={(data: VoiceExtractedData, _transcript: string, overwrite: boolean) => {
              setVoiceSnapshot({
                symptoms,
                diagnosis,
                vitalsBp,
                vitalsPulse,
                vitalsTemp,
                vitalsWeight,
                vitalsSpo2,
                labFbs,
                labPpbs,
                labHba1c,
                labTchol,
                labLdl,
                labTgl,
                labVitd,
                medicines,
                labTests,
                advice,
                followUpDate,
              });
              const pick = (cur: string, next: string) => (next && (overwrite || !cur.trim()) ? next : cur);
              setSymptoms((c) => pick(c, data.symptoms));
              setDiagnosis((c) => pick(c, data.diagnosis));
              setVitalsBp((c) => pick(c, data.vitals?.bp || ""));
              setVitalsPulse((c) => pick(c, data.vitals?.pulse || ""));
              setVitalsTemp((c) => pick(c, data.vitals?.temp || ""));
              setVitalsWeight((c) => pick(c, data.vitals?.weight || ""));
              setVitalsSpo2((c) => pick(c, data.vitals?.spo2 || ""));
              setLabFbs((c) => pick(c, data.labs?.fbs || ""));
              setLabPpbs((c) => pick(c, data.labs?.ppbs || ""));
              setLabHba1c((c) => pick(c, data.labs?.hba1c || ""));
              setLabTchol((c) => pick(c, data.labs?.tchol || ""));
              setLabLdl((c) => pick(c, data.labs?.ldl || ""));
              setLabTgl((c) => pick(c, data.labs?.tgl || ""));
              setLabVitd((c) => pick(c, data.labs?.vitd || ""));
              setAdvice((c) => pick(c, data.advice || ""));
              if (data.follow_up_date && (overwrite || !followUpDate)) setFollowUpDate(data.follow_up_date);
              if (data.lab_tests?.length) {
                const joined = data.lab_tests.join(", ");
                setLabTests((c) => (overwrite || !c.trim() ? joined : `${c}, ${joined}`));
              }
              if (data.medicines?.length) {
                const mapped: MedicineItem[] = data.medicines.map((m, idx) => {
                  const freq = (m.frequency || "").trim();
                  const parts = freq.match(/^(\d+)-(\d+)-(\d+)$/);
                  return {
                    id: `voice-${Date.now()}-${idx}`,
                    medicine_name: m.medicine_name,
                    dosage: m.dosage || "",
                    frequency: freq,
                    freq_m: parts ? parts[1] : "",
                    freq_a: parts ? parts[2] : "",
                    freq_n: parts ? parts[3] : "",
                    duration: m.duration || "",
                    instructions: m.instructions || "",
                  };
                });
                setMedicines((prev) => {
                  const nonEmpty = prev.filter((p) => p.medicine_name.trim());
                  return overwrite || nonEmpty.length === 0 ? mapped : [...nonEmpty, ...mapped];
                });
              }
            }}
          />
          {/* Card 1: Patient Identification & Visit Details */}
          <section className="doctor-rx-card" style={{ marginBottom: "16px" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                paddingBottom: "10px",
                marginBottom: "14px",
                borderBottom: "1px solid #D5DEE7",
                flexWrap: "wrap",
                gap: "8px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1B3B5A" strokeWidth="2" aria-hidden="true">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
                <h2 className="doctor-rx-card-title" style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#181C1C" }}>
                  Patient &amp; Visit Details
                </h2>
                {appointmentToken && (
                  <span
                    style={{
                      background: "#D4E4F5",
                      color: "#1B3B5A",
                      fontWeight: 700,
                      fontSize: "11.5px",
                      padding: "2px 8px",
                      borderRadius: "999px",
                    }}
                  >
                    Token #{appointmentToken}
                  </span>
                )}
                {activeQueueItem && (
                  <span
                    style={{
                      fontSize: "11.5px",
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: "999px",
                      background:
                        activeQueueItem.status === "Completed"
                          ? "#DCFCE7"
                          : activeQueueItem.status === "In Consultation"
                          ? "#D4E4F5"
                          : "#FEF3C7",
                      color:
                        activeQueueItem.status === "Completed"
                          ? "#15803D"
                          : activeQueueItem.status === "In Consultation"
                          ? "#1B3B5A"
                          : "#78350F",
                    }}
                  >
                    {activeQueueItem.status}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => setPatientDirectoryModalOpen(true)}
                  className="doctor-rx-queue-btn"
                  style={{ padding: "5px 10px", fontSize: "12px" }}
                >
                  <span>Registered Patients ({registeredPatients.length})</span>
                </button>
              </div>
            </div>

            {/* Quick Lookup Bar */}
            <form onSubmit={handleSearchRegisteredPatients} style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "14px" }}>
              <input
                type="text"
                aria-label="Lookup registered patient"
                placeholder="Type registered UHID (e.g. 0001, PAT-2026...), Name, or Phone..."
                value={patientSearchTerm}
                onChange={(e) => handleLiveSearchRegistered(e.target.value)}
                className="doctor-rx-input"
                style={{ flex: 1, minWidth: 0, padding: "7px 10px", fontSize: "12.5px" }}
              />
              <button
                type="submit"
                disabled={searchingPatient}
                className="doctor-rx-queue-btn doctor-rx-queue-btn--primary"
                style={{ padding: "7px 14px", fontSize: "12.5px", flexShrink: 0 }}
              >
                {searchingPatient ? "Searching..." : "Search"}
              </button>
            </form>

            {searchResults.length > 0 && (
              <div
                style={{
                  background: "#f8fafc",
                  border: "1.5px solid #0284c7",
                  borderRadius: "8px",
                  padding: "8px",
                  marginBottom: "14px",
                  maxHeight: "180px",
                  overflowY: "auto",
                  boxShadow: "0 4px 12px rgba(2, 132, 199, 0.08)",
                }}
              >
                <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#0369a1", marginBottom: "6px", display: "flex", justifyContent: "space-between" }}>
                  <span>Matching Registered Patients:</span>
                  <span style={{ fontSize: "10.5px", color: "#64748b" }}>Click to load into prescription</span>
                </div>
                {searchResults.map((p) => {
                  const uhid = p.patient_id || p.id || "";
                  const fullName = getPatientFullName(p);
                  return (
                    <div
                      key={uhid}
                      onClick={() => handlePickSearchedPatient(p)}
                      style={{
                        padding: "7px 10px",
                        borderRadius: "5px",
                        cursor: "pointer",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "12px",
                        borderBottom: "1px solid #e2e8f0",
                        background: "#ffffff",
                        marginBottom: "4px",
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.background = "#e0f2fe")}
                      onMouseLeave={(e) => (e.currentTarget.style.background = "#ffffff")}
                    >
                      <div>
                        <span style={{ background: "#e0f2fe", color: "#0369a1", fontWeight: 800, fontSize: "11px", padding: "1px 6px", borderRadius: "3px", marginRight: "6px" }}>
                          {uhid}
                        </span>
                        <strong>{fullName}</strong>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                        <span style={{ color: "#64748b", fontSize: "11px" }}>
                          {p.age ? `${p.age}y` : ""} {p.gender || ""} • Ph: {p.phone || "—"}
                        </span>
                        <span style={{ background: "#16a34a", color: "#ffffff", padding: "2px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: 700 }}>
                          Select →
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Patient Meta Fields */}
            <div className="doctor-rx-grid-3">
              <div className="doctor-rx-field" style={{ position: "relative" }}>
                <label>
                  Patient UHID <span className="req">*</span>
                </label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  value={patientUhid}
                  onFocus={() => setUhidDropdownOpen(true)}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (patientLocked) {
                      // A different UHID means a different patient: drop the previous patient's details.
                      setPatientLocked(false);
                      setPatientName("");
                      setPatientAge("");
                      setPatientGender("Male");
                      setPatientPhone("");
                      setActiveQueueItem(null);
                      setAppointmentId(null);
                      setAppointmentToken("");
                    }
                    setPatientUhid(val);
                    setUhidDropdownOpen(true);
                    const exact = registeredPatients.find((p) => (p.patient_id || "").toLowerCase() === val.trim().toLowerCase());
                    if (exact) {
                      void handlePickSearchedPatient(exact);
                    }
                  }}
                  placeholder="e.g. 0001 or PAT-2026..."
                  autoComplete="off"
                />
                {/* Autocomplete dropdown for UHID */}
                {uhidDropdownOpen && patientUhid.trim().length > 0 && matchingUhidPatients.length > 0 && (
                  <div
                    style={{
                      position: "absolute",
                      top: "100%",
                      left: 0,
                      right: 0,
                      zIndex: 50,
                      background: "#ffffff",
                      border: "1.5px solid #0284c7",
                      borderRadius: "6px",
                      boxShadow: "0 6px 16px rgba(0,0,0,0.12)",
                      maxHeight: "180px",
                      overflowY: "auto",
                      marginTop: "2px",
                    }}
                  >
                    {matchingUhidPatients.map((p) => {
                      const uhid = p.patient_id || p.id || "";
                      const fullName = getPatientFullName(p);
                      return (
                        <div
                          key={uhid}
                          onClick={() => {
                            void handlePickSearchedPatient(p);
                          }}
                          style={{
                            padding: "8px 10px",
                            cursor: "pointer",
                            borderBottom: "1px solid #f1f5f9",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            fontSize: "12px",
                          }}
                          onMouseEnter={(e) => (e.currentTarget.style.background = "#e0f2fe")}
                          onMouseLeave={(e) => (e.currentTarget.style.background = "#ffffff")}
                        >
                          <div>
                            <strong style={{ color: "#0284c7" }}>{uhid}</strong> — {fullName}
                          </div>
                          <div style={{ color: "#64748b", fontSize: "11px" }}>
                            {p.age ? `${p.age}y` : ""} {p.gender || ""} • {p.phone || ""}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="doctor-rx-field">
                <label>
                  Patient Name <span className="req">*</span>
                </label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  value={patientName}
                  onChange={(e) => setPatientName(e.target.value)}
                  readOnly={patientLocked}
                  title={patientLocked ? "Filled from the patient's record" : undefined}
                  placeholder="Patient Full Name"
                />
              </div>

              <div className="doctor-rx-field">
                <label>Age & Gender</label>
                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    type="text"
                    className="doctor-rx-input"
                    style={{ width: "60px" }}
                    value={patientAge}
                    onChange={(e) => setPatientAge(e.target.value)}
                    readOnly={patientLocked}
                    placeholder="Age"
                  />
                  <select
                    className="doctor-rx-select"
                    style={{ flex: 1 }}
                    value={patientGender}
                    onChange={(e) => setPatientGender(e.target.value)}
                    disabled={patientLocked}
                  >
                    <option value="Male">Male</option>
                    <option value="Female">Female</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
              </div>

              <div className="doctor-rx-field">
                <label>Consulting Doctor</label>
                <select
                  className="doctor-rx-select"
                  value={doctorName}
                  onChange={(e) => chooseDoctor(e.target.value)}
                  disabled={!!scopedDoctor}
                >
                  <option value="">Select doctor (from Doctor Scheduling)</option>
                  {doctorOptions.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>

              <div className="doctor-rx-field">
                <label>Department / Specialty</label>
                <select
                  className="doctor-rx-select"
                  value={department}
                  onChange={(e) => {
                    setDepartment(e.target.value);
                    // Keep the doctor only if scheduled in the chosen department.
                    if (!scopedDoctor && doctorName && scheduleDepartments.get(doctorName) !== e.target.value) setDoctorNameState("");
                  }}
                  disabled={!!scopedDoctor}
                >
                  <option value="">Select department</option>
                  {departmentOptions.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>

              <div className="doctor-rx-field">
                <label>Visit Type / Fee</label>
                <input
                  type="text"
                  className="doctor-rx-input readonly-input"
                  readOnly
                  value={`${visitType} ${activeQueueItem?.consultationFee ? `(₹${activeQueueItem.consultationFee})` : ""}`}
                />
              </div>
            </div>
          </section>

          {/* OCR Upload Card removed: Scan Prescription action is now in Patient & Visit Details header */}

          {/* Clinical Assessment & Diagnosis Card */}
          <div className="doctor-rx-card" style={{ marginBottom: "16px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", flexWrap: "wrap", gap: "8px" }}>
              <h3 className="doctor-rx-card-title" style={{ margin: 0 }}>Clinical Assessment & Vitals</h3>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                {loadingVitals ? (
                  <span style={{ fontSize: "11px", color: "#0284c7", fontWeight: 600 }}>
                    ⚡ Fetching latest vitals...
                  </span>
                ) : latestVitalsRecord ? (
                  <span
                    style={{
                      fontSize: "11px",
                      color: "#166534",
                      background: "#dcfce7",
                      border: "1px solid #bbf7d0",
                      padding: "2px 8px",
                      borderRadius: "12px",
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                    title={latestVitalsRecord.recorded_at ? `Recorded on ${new Date(latestVitalsRecord.recorded_at).toLocaleString()}` : "Latest recorded vitals"}
                  >
                    <span style={{ color: "#16a34a" }}>●</span> Auto-Filled with Latest Records {latestVitalsRecord.recorded_at ? `(${new Date(latestVitalsRecord.recorded_at).toLocaleDateString()})` : ""}
                  </span>
                ) : null}

                <button
                  type="button"
                  onClick={() => void loadPatientLatestVitals(patientUhid, null, true)}
                  disabled={!patientUhid.trim() || loadingVitals}
                  style={{
                    background: "#f0fdf4",
                    color: "#166534",
                    border: "1px solid #86efac",
                    borderRadius: "6px",
                    padding: "3px 10px",
                    fontSize: "11px",
                    fontWeight: 700,
                    cursor: !patientUhid.trim() || loadingVitals ? "not-allowed" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "4px",
                    transition: "all 0.15s ease",
                  }}
                  title="Fetch and auto-fill latest vitals taken for this patient"
                >
                  <span>↻</span> Auto-Fill Latest Vitals
                </button>
              </div>
            </div>

            <div className="resp-grid-2" style={{ gap: "14px", marginBottom: "14px" }}>
              <div className="doctor-rx-field">
                <label>Chief Complaints / Symptoms</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  value={symptoms}
                  onChange={(e) => setSymptoms(e.target.value)}
                  placeholder="e.g. High fever for 3 days, bodyache, persistent dry cough..."
                />
              </div>

              <div className="doctor-rx-field">
                <label>
                  Provisional / Final Diagnosis <span className="req">*</span>
                </label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  value={diagnosis}
                  onChange={(e) => setDiagnosis(e.target.value)}
                  placeholder="e.g. Viral Fever / Acute Bronchitis"
                />
              </div>
            </div>

            {/* Vitals Card (separate block) */}
          </div>
          <div className="doctor-rx-card" style={{ marginBottom: "16px" }}>
            <div className="resp-grid-5">
              <div className="doctor-rx-field">
                <label style={{ fontSize: "11px" }}>Blood Pressure</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  style={{ fontSize: "12px", padding: "6px 8px" }}
                  value={vitalsBp}
                  onChange={(e) => setVitalsBp(e.target.value)}
                  placeholder="e.g. 120/80"
                />
              </div>
              <div className="doctor-rx-field">
                <label style={{ fontSize: "11px" }}>Pulse Rate</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  style={{ fontSize: "12px", padding: "6px 8px" }}
                  value={vitalsPulse}
                  onChange={(e) => setVitalsPulse(e.target.value)}
                  placeholder="e.g. 72 bpm"
                />
              </div>
              <div className="doctor-rx-field">
                <label style={{ fontSize: "11px" }}>Temperature</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  style={{ fontSize: "12px", padding: "6px 8px" }}
                  value={vitalsTemp}
                  onChange={(e) => setVitalsTemp(e.target.value)}
                  placeholder="e.g. 98.6 °F"
                />
              </div>
              <div className="doctor-rx-field">
                <label style={{ fontSize: "11px" }}>Body Weight</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  style={{ fontSize: "12px", padding: "6px 8px" }}
                  value={vitalsWeight}
                  onChange={(e) => setVitalsWeight(e.target.value)}
                  placeholder="e.g. 68 kg"
                />
              </div>
              <div className="doctor-rx-field">
                <label style={{ fontSize: "11px" }}>SpO2 (%)</label>
                <input
                  type="text"
                  className="doctor-rx-input"
                  style={{ fontSize: "12px", padding: "6px 8px" }}
                  value={vitalsSpo2}
                  onChange={(e) => setVitalsSpo2(e.target.value)}
                  placeholder="e.g. 99%"
                />
              </div>
            </div>
          </div>

          {/* Prescription Medicines (Rx) Card */}
          <div className="doctor-rx-card" style={{ marginBottom: "16px" }}>
            <div className="doctor-rx-meds-header">
              <div>
                <h3 className="meds-title" style={{ margin: 0 }}>
                  Prescribed Medicines (℞)
                </h3>
                <span style={{ fontSize: "12px", color: "#64748b" }}>
                  Add medicine names, dosage, frequency, duration and timing instructions.
                </span>
              </div>

              <div className="meds-controls">
                <button type="button" className="add-med-btn" onClick={handleAddMedicine}>
                  + Add Medicine
                </button>
              </div>
            </div>

            {suggestedMedicines.length > 0 && rxSuggestions && (
              <div style={{ marginBottom: "12px", background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: "8px", padding: "8px 10px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                  <span style={{ fontSize: "11px", fontWeight: 700, color: "#5b21b6" }}>
                    ✨ Usually prescribed for "{diagnosis.trim()}" (from {rxSuggestions.source === "doctor" ? "your" : "all doctors'"} last{" "}
                    {rxSuggestions.prescription_count} prescription{rxSuggestions.prescription_count === 1 ? "" : "s"}):
                  </span>
                  {suggestedMedicines.length > 1 && (
                    <button
                      type="button"
                      onClick={() => handleAddSuggestedMedicines(suggestedMedicines)}
                      style={{ background: "#7c3aed", color: "#fff", border: "none", borderRadius: "10px", padding: "2px 10px", fontSize: "11px", fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" }}
                    >
                      + Add all
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {suggestedMedicines.map((m) => (
                    <button
                      key={m.medicine_name}
                      type="button"
                      title={`Used in ${m.count} of ${rxSuggestions.prescription_count} prescriptions`}
                      onClick={() => handleAddSuggestedMedicines([m])}
                      style={{ background: "#ffffff", color: "#5b21b6", border: "1px solid #c4b5fd", borderRadius: "12px", padding: "2px 8px", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}
                    >
                      + {m.medicine_name}
                      {(m.frequency || m.duration) && (
                        <span style={{ fontWeight: 400, color: "#6d28d9" }}> · {[m.frequency, m.duration].filter(Boolean).join(" · ")}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Medicines Table */}
            <div className="doctor-rx-table-wrap">
              <table className="doctor-rx-table">
                <thead>
                  <tr>
                    <th style={{ width: "35px" }}>#</th>
                    <th style={{ minWidth: "160px" }}>Medicine Name</th>
                    <th style={{ width: "95px" }}>Dosage</th>
                    <th style={{ width: "170px" }}>Frequency</th>
                    <th style={{ width: "100px" }}>Duration</th>
                    <th style={{ minWidth: "130px" }}>Instructions</th>
                    <th style={{ width: "40px", textAlign: "center" }}>Del</th>
                  </tr>
                </thead>
                <tbody>
                  {medicines.map((med, index) => (
                    <tr key={med.id}>
                      <td style={{ textAlign: "center", fontWeight: 700, color: "#64748b" }}>{index + 1}</td>
                      <td>
                        <input
                          type="text"
                          className="table-input"
                          placeholder="Medicine name..."
                          value={med.medicine_name}
                          onChange={(e) => handleUpdateMedicine(med.id, "medicine_name", e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          className="table-input"
                          placeholder="Dosage"
                          value={med.dosage}
                          onChange={(e) => handleUpdateMedicine(med.id, "dosage", e.target.value)}
                        />
                      </td>
                      <td style={{ position: "relative" }}>
                        <FrequencyCombobox
                          value={med.frequency}
                          onChange={(val) => handleUpdateMedicine(med.id, "frequency", val)}
                          options={frequencyOptions}
                          onAddOption={handleAddFrequencyOption}
                          onDeleteOption={handleDeleteFrequencyOption}
                          onResetDefaults={handleResetFrequencyOptions}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          className="table-input"
                          list="rx-duration-options"
                          placeholder="e.g. 3 Days"
                          value={med.duration}
                          onChange={(e) => handleUpdateMedicine(med.id, "duration", e.target.value)}
                        />
                        <datalist id="rx-duration-options">
                          <option value="3 Days" />
                          <option value="5 Days" />
                          <option value="7 Days" />
                          <option value="10 Days" />
                          <option value="14 Days" />
                          <option value="1 Month" />
                          <option value="Continuous" />
                        </datalist>
                      </td>
                      <td>
                        <input
                          type="text"
                          className="table-input"
                          placeholder="Instructions (e.g. After Food)"
                          value={med.instructions}
                          onChange={(e) => handleUpdateMedicine(med.id, "instructions", e.target.value)}
                        />
                      </td>
                      <td style={{ textAlign: "center" }}>
                        <button
                          type="button"
                          className="trash-btn"
                          onClick={() => handleRemoveMedicine(med.id)}
                          title="Remove Medicine"
                        >
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2">
                            <polyline points="3 6 5 6 21 6" />
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Lab Investigations & Advice Card */}
          <div className="doctor-rx-card" style={{ marginBottom: "16px" }}>
            <h3 className="doctor-rx-card-title">Lab Investigations & Clinical Advice</h3>

            <div className="doctor-rx-field" style={{ marginBottom: "12px" }}>
              <label>Recommended Lab & Diagnostic Tests</label>
              <input
                type="text"
                className="doctor-rx-input"
                placeholder="e.g. CBC, Lipid Profile, LFT, Urine R/M, Chest X-Ray..."
                value={labTests}
                onChange={(e) => setLabTests(e.target.value)}
              />
              {suggestedLabTests.length > 0 && (
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginTop: "6px" }}>
                  <span style={{ fontSize: "11px", fontWeight: 700, color: "#5b21b6" }}>✨ Usually advised for this diagnosis:</span>
                  {suggestedLabTests.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      title={`Advised in ${t.count} of ${rxSuggestions?.prescription_count ?? 0} prescriptions`}
                      onClick={() => setLabTests((cur) => (cur.trim() ? `${cur.trim().replace(/,\s*$/, "")}, ${t.name}` : t.name))}
                      style={{ background: "#f5f3ff", color: "#5b21b6", border: "1px solid #c4b5fd", borderRadius: "10px", padding: "2px 8px", fontSize: "11px", cursor: "pointer" }}
                    >
                      + {t.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="doctor-rx-field" style={{ marginBottom: "12px" }}>
              <label>Doctor Advice & Dietary Guidelines</label>
              <textarea
                className="doctor-rx-textarea"
                rows={3}
                value={advice}
                onChange={(e) => setAdvice(e.target.value)}
                placeholder="Dietary instructions, precautions, lifestyle advice..."
              />
            </div>

            <div className="resp-grid-2" style={{ gap: "12px", alignItems: "center" }}>
              <div className="doctor-rx-field">
                <label>Follow-up Date</label>
                <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                  <input
                    type="date"
                    className="doctor-rx-input"
                    value={followUpDate}
                    onChange={(e) => setFollowUpDate(e.target.value)}
                  />
                  <div style={{ display: "flex", gap: "4px" }}>
                    <button
                      type="button"
                      onClick={() => handleSetFollowUpDays(3)}
                      style={{
                        padding: "5px 8px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        background: "#f8fafc",
                        cursor: "pointer",
                      }}
                    >
                      +3d
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSetFollowUpDays(7)}
                      style={{
                        padding: "5px 8px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        background: "#f8fafc",
                        cursor: "pointer",
                      }}
                    >
                      +7d
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSetFollowUpDays(15)}
                      style={{
                        padding: "5px 8px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        background: "#f8fafc",
                        cursor: "pointer",
                      }}
                    >
                      +15d
                    </button>
                  </div>
                </div>
              </div>

              <div style={{ marginTop: "16px" }}>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    cursor: "pointer",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#0369a1",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={sendToPharmacy}
                    onChange={(e) => setSendToPharmacy(e.target.checked)}
                    style={{ width: "16px", height: "16px", cursor: "pointer" }}
                  />
                  <span>Send electronic Rx to Pharmacy OP Dispense</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Live Branded A4 Prescription Sheet + Anchored Consultation Actions */}
        <div className="doctor-rx-preview-column">
          <div className="doctor-rx-card" style={{ padding: "18px 20px" }}>
            <div className="doctor-rx-preview-header" style={{ flexWrap: "wrap", gap: "8px" }}>
              <div>
                <h2 className="preview-title">Live Rx Sheet</h2>
                <span style={{ fontSize: "11.5px", color: "#434C56" }}>
                  Branded A4 Prescription Preview
                </span>
              </div>
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="rx-outline-btn"
                  style={{ padding: "5px 10px", fontSize: "12px" }}
                  onClick={handleShareWhatsAppPrescription}
                  title="Send digital prescription summary to patient via WhatsApp"
                >
                  <WhatsAppIcon size={14} />
                  <span>WhatsApp</span>
                </button>
                <button
                  type="button"
                  className="rx-outline-btn"
                  style={{ padding: "5px 10px", fontSize: "12px" }}
                  onClick={() => window.print()}
                  title="Print official prescription document"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="6 9 6 2 18 2 18 9" />
                    <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                    <rect x="6" y="14" width="12" height="8" />
                  </svg>
                  <span>Print</span>
                </button>
              </div>
            </div>

          {/* The A4 Prescription Document */}
          {renderPrescriptionSheet({
            patientName,
            dateTimeText: `${selectedDate} • ${formatTimeIST(new Date().toISOString())}`,
            patientUhid,
            tokenText: appointmentToken ? `#Token ${appointmentToken}` : "OPD Walk-in",
            ageGenderText: `${patientAge ? `${patientAge} Years` : "—"} / ${patientGender}`,
            doctorName,
            department,
            diagnosis,
            vitals: { bp: vitalsBp, pulse: vitalsPulse, temp: vitalsTemp, weight: vitalsWeight, spo2: vitalsSpo2 },
            labs: { fbs: labFbs, ppbs: labPpbs, hba1c: labHba1c, tchol: labTchol, ldl: labLdl, tgl: labTgl, vitd: labVitd },
            medicines,
            labTests,
            advice,
            followUpDate,
            extraClass: printingOlderRx ? "doctor-rx-sheet--print-hidden" : "",
            sheetRef: printSheetRef,
          })}
          </div>

          {/* Anchored Consultation Actions Card */}
          <div className="doctor-rx-card doctor-rx-actions-card" style={{ marginTop: "16px", padding: "16px 20px", display: "flex", flexDirection: "column", gap: "10px" }}>
            <button
              type="button"
              className="rx-send-btn"
              disabled={submitting}
              onClick={() => handleCompleteConsultation(false)}
              style={{ width: "100%", justifyContent: "center", padding: "10px 16px" }}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                <polyline points="22 4 12 14.01 9 11.01" />
              </svg>
              <span>{submitting ? "Saving & Completing..." : "Complete Consultation"}</span>
            </button>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <button
                type="button"
                className="rx-outline-btn"
                style={{ justifyContent: "center", padding: "8px 10px", fontSize: "12.5px" }}
                disabled={submitting}
                onClick={() => handleCompleteConsultation(true)}
                title="Complete consultation and print prescription"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polyline points="6 9 6 2 18 2 18 9" />
                  <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <rect x="6" y="14" width="12" height="8" />
                </svg>
                <span>Complete & Print</span>
              </button>

              <button
                type="button"
                className="rx-outline-btn"
                style={{ justifyContent: "center", padding: "8px 10px", fontSize: "12.5px", background: "#25D366", borderColor: "#25D366", color: "#ffffff" }}
                onClick={handleShareWhatsAppPrescription}
                title="Share electronic prescription to patient via WhatsApp"
              >
                <WhatsAppIcon size={14} />
                <span>Share WhatsApp</span>
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <button
                type="button"
                className="rx-outline-btn"
                style={{ justifyContent: "center", padding: "8px 10px", fontSize: "12.5px", background: "#EFF3F7" }}
                disabled={submitting}
                onClick={handleSaveDraft}
                title="Save prescription draft without completing"
              >
                <span>Save Draft</span>
              </button>

              <button
                type="button"
                className="rx-outline-btn"
                style={{ justifyContent: "center", padding: "8px 10px", fontSize: "12.5px", color: "#434C56" }}
                onClick={clearPrescriptionForm}
              >
                <span>Clear Form</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Saved & Older Prescriptions Section (displayed at bottom instead of autofilling active consultation) */}
      <section className="doctor-rx-card doctor-rx-older-section" style={{ marginTop: "20px" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            paddingBottom: "10px",
            marginBottom: "14px",
            borderBottom: "1px solid #D5DEE7",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1B3B5A" strokeWidth="2" aria-hidden="true">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
            </svg>
            <h2 className="doctor-rx-card-title" style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#181C1C" }}>
              Saved &amp; Older Prescriptions
            </h2>
            <span className="doctor-rx-queue-pill doctor-rx-queue-pill--primary">
              {previousPrescriptions.length} Saved
            </span>
            {patientUhid.trim() && (
              <span className="doctor-rx-queue-pill doctor-rx-queue-pill--neutral">
                {patientName ? `${patientName} (${patientUhid})` : patientUhid}
              </span>
            )}
          </div>

          {patientUhid.trim() && (
            <button
              type="button"
              onClick={() => void fetchPatientPreviousPrescriptions(patientUhid)}
              disabled={loadingPreviousPrescriptions}
              className="doctor-rx-queue-btn"
              style={{ padding: "5px 12px", fontSize: "12px" }}
            >
              {loadingPreviousPrescriptions ? "Refreshing..." : "Refresh History"}
            </button>
          )}
        </div>

        {!patientUhid.trim() ? (
          <div style={{ padding: "20px", textAlign: "center", color: "#5F6D7E", fontSize: "13px", background: "#F4F7FA", borderRadius: "8px", border: "1px dashed #D5DEE7" }}>
            Select a patient from the queue or search by UHID above to view and print their saved prescriptions.
          </div>
        ) : loadingPreviousPrescriptions ? (
          <div style={{ padding: "20px", textAlign: "center", color: "#5F6D7E", fontSize: "13px" }}>
            Loading saved prescriptions for {patientName || patientUhid}...
          </div>
        ) : previousPrescriptions.length === 0 ? (
          <div style={{ padding: "20px", textAlign: "center", color: "#5F6D7E", fontSize: "13px", background: "#F4F7FA", borderRadius: "8px", border: "1px dashed #D5DEE7" }}>
            No older prescriptions found for {patientName || patientUhid}. Prescriptions saved in this consultation will appear here.
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 340px), 1fr))", gap: "12px" }}>
            {previousPrescriptions.map((rx, idx) => {
              const rxDate = rx.created_at ? new Date(rx.created_at).toLocaleDateString("en-IN") : "—";
              const rxTime = rx.created_at ? formatTimeIST(rx.created_at) : "";
              const meds = Array.isArray(rx.medicines) ? rx.medicines.filter((m: any) => (m.medicine_name || "").trim()) : [];
              return (
                <div
                  key={rx.id || `old-rx-${idx}`}
                  style={{
                    border: "1px solid #D5DEE7",
                    borderRadius: "10px",
                    padding: "14px",
                    background: "#FFFFFF",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                    justifyContent: "space-between",
                  }}
                >
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#1B3B5A", background: "#D4E4F5", padding: "2px 8px", borderRadius: "999px" }}>
                        {rxDate}{rxTime ? ` • ${rxTime}` : ""}
                      </span>
                      <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#434C56" }}>
                        {rx.doctor_name || doctorName || "Doctor"}{rx.department ? ` • ${rx.department}` : ""}
                      </span>
                    </div>

                    <div style={{ fontSize: "13px", fontWeight: 700, color: "#181C1C", marginBottom: "4px" }}>
                      {rx.diagnosis || "General Consultation"}
                    </div>

                    {meds.length > 0 && (
                      <div style={{ fontSize: "12px", color: "#434C56", background: "#F4F7FA", padding: "8px 10px", borderRadius: "6px", marginTop: "6px" }}>
                        <div style={{ fontWeight: 700, color: "#1B3B5A", marginBottom: "4px" }}>
                          Medicines ({meds.length}):
                        </div>
                        <ul style={{ margin: 0, paddingLeft: "16px", display: "flex", flexDirection: "column", gap: "2px" }}>
                          {meds.slice(0, 4).map((m: any, mIdx: number) => (
                            <li key={mIdx}>
                              <strong>{m.medicine_name}</strong>
                              {m.dosage ? ` · ${m.dosage}` : ""}
                              {m.frequency ? ` (${m.frequency})` : ""}
                              {m.duration ? ` — ${m.duration}` : ""}
                            </li>
                          ))}
                          {meds.length > 4 && (
                            <li style={{ color: "#5F6D7E", fontStyle: "italic" }}>+ {meds.length - 4} more medicine(s)</li>
                          )}
                        </ul>
                      </div>
                    )}

                    {(rx.lab_tests || rx.follow_up_date) && (
                      <div style={{ fontSize: "11.5px", color: "#5F6D7E", marginTop: "6px", display: "flex", flexDirection: "column", gap: "2px" }}>
                        {rx.lab_tests && <div><strong>Labs:</strong> {rx.lab_tests}</div>}
                        {rx.follow_up_date && <div><strong>Follow-up:</strong> {rx.follow_up_date}</div>}
                      </div>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: "8px", paddingTop: "8px", borderTop: "1px solid #EFF3F7", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={() => setPreviewOlderRx(rx)}
                      className="doctor-rx-queue-btn"
                      style={{ padding: "5px 12px", fontSize: "12px" }}
                    >
                      <span>View</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handlePrintOlderRx(rx)}
                      className="doctor-rx-queue-btn doctor-rx-queue-btn--primary"
                      style={{ padding: "5px 12px", fontSize: "12px" }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="6 9 6 2 18 2 18 9" />
                        <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                        <rect x="6" y="14" width="12" height="8" />
                      </svg>
                      <span>Print</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Hidden Print Target when printing an older prescription directly */}
      {printingOlderRx && (
        <div className="doctor-rx-older-print-host">
          {renderPrescriptionSheet({
            patientName: printingOlderRx.patient_name || patientName,
            dateTimeText: printingOlderRx.created_at
              ? `${new Date(printingOlderRx.created_at).toISOString().slice(0, 10)} • ${formatTimeIST(printingOlderRx.created_at)}`
              : `${selectedDate}`,
            patientUhid: printingOlderRx.patient_id || patientUhid,
            tokenText: printingOlderRx.token_no ? `#Token ${printingOlderRx.token_no}` : "OPD Visit",
            ageGenderText: `${patientAge ? `${patientAge} Years` : "—"} / ${patientGender}`,
            doctorName: printingOlderRx.doctor_name || doctorName,
            department: printingOlderRx.department || department,
            diagnosis: printingOlderRx.diagnosis || "Under Evaluation",
            labs: {
              fbs: printingOlderRx.lab_fbs,
              ppbs: printingOlderRx.lab_ppbs,
              hba1c: printingOlderRx.lab_hba1c,
              tchol: printingOlderRx.lab_tchol,
              ldl: printingOlderRx.lab_ldl,
              tgl: printingOlderRx.lab_tgl,
              vitd: printingOlderRx.lab_vitd,
            },
            medicines: Array.isArray(printingOlderRx.medicines) ? printingOlderRx.medicines : [],
            labTests: printingOlderRx.lab_tests,
            advice: printingOlderRx.advice,
            followUpDate: printingOlderRx.follow_up_date,
          })}
        </div>
      )}

      {/* Older Prescription Format Preview Modal */}
      {previewOlderRx && (
        <div
          className="doctor-rx-older-section"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 29, 46, 0.65)",
            backdropFilter: "blur(4px)",
            zIndex: 99998,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "20px",
          }}
          onClick={() => setPreviewOlderRx(null)}
        >
          <div
            style={{
              background: "#F4F7FA",
              borderRadius: "14px",
              width: "100%",
              maxWidth: "820px",
              maxHeight: "90vh",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              boxShadow: "0 20px 50px rgba(0, 0, 0, 0.3)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ padding: "12px 18px", background: "#FFFFFF", borderBottom: "1px solid #D5DEE7", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <div style={{ fontWeight: 700, fontSize: "14px", color: "#181C1C" }}>
                Prescription Format Preview — {previewOlderRx.created_at ? new Date(previewOlderRx.created_at).toLocaleDateString("en-IN") : ""}
              </div>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  onClick={() => handlePrintOlderRx(previewOlderRx)}
                  className="doctor-rx-queue-btn doctor-rx-queue-btn--primary"
                >
                  <span>Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewOlderRx(null)}
                  className="doctor-rx-queue-btn"
                >
                  <span>Close</span>
                </button>
              </div>
            </div>
            <div style={{ padding: "18px", overflowY: "auto" }}>
              {renderPrescriptionSheet({
                patientName: previewOlderRx.patient_name || patientName,
                dateTimeText: previewOlderRx.created_at
                  ? `${new Date(previewOlderRx.created_at).toISOString().slice(0, 10)} • ${formatTimeIST(previewOlderRx.created_at)}`
                  : `${selectedDate}`,
                patientUhid: previewOlderRx.patient_id || patientUhid,
                tokenText: previewOlderRx.token_no ? `#Token ${previewOlderRx.token_no}` : "OPD Visit",
                ageGenderText: `${patientAge ? `${patientAge} Years` : "—"} / ${patientGender}`,
                doctorName: previewOlderRx.doctor_name || doctorName,
                department: previewOlderRx.department || department,
                diagnosis: previewOlderRx.diagnosis || "Under Evaluation",
                labs: {
                  fbs: previewOlderRx.lab_fbs,
                  ppbs: previewOlderRx.lab_ppbs,
                  hba1c: previewOlderRx.lab_hba1c,
                  tchol: previewOlderRx.lab_tchol,
                  ldl: previewOlderRx.lab_ldl,
                  tgl: previewOlderRx.lab_tgl,
                  vitd: previewOlderRx.lab_vitd,
                },
                medicines: Array.isArray(previewOlderRx.medicines) ? previewOlderRx.medicines : [],
                labTests: previewOlderRx.lab_tests,
                advice: previewOlderRx.advice,
                followUpDate: previewOlderRx.follow_up_date,
                extraClass: "doctor-rx-sheet--print-hidden",
              })}
            </div>
          </div>
        </div>
      )}

      {/* Registered Patients Master Directory Modal */}
      {patientDirectoryModalOpen && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(15, 23, 42, 0.65)",
            backdropFilter: "blur(4px)",
            zIndex: 99999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "20px",
          }}
          onClick={() => setPatientDirectoryModalOpen(false)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
              width: "100%",
              maxWidth: "860px",
              maxHeight: "85vh",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div
              style={{
                padding: "16px 20px",
                borderBottom: "1.5px solid #e2e8f0",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                background: "#f8fafc",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <div
                  style={{
                    width: "34px",
                    height: "34px",
                    borderRadius: "8px",
                    background: "#e0f2fe",
                    color: "#0284c7",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 800,
                    fontSize: "16px",
                  }}
                >
                  👥
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 800, color: "#102a43" }}>
                    Choose Registered Patient (UHID Master Directory)
                  </h3>
                  <span style={{ fontSize: "12px", color: "#627d98" }}>
                    Click any patient to load their details into the prescription form.
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setPatientDirectoryModalOpen(false)}
                style={{
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  width: "32px",
                  height: "32px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  color: "#475569",
                  fontWeight: 800,
                  fontSize: "14px",
                }}
              >
                ✕
              </button>
            </div>

            {/* Modal Search & Filter */}
            <div style={{ padding: "14px 20px", borderBottom: "1px solid #f1f5f9", display: "flex", gap: "12px", alignItems: "center", background: "#ffffff" }}>
              <div style={{ position: "relative", flex: 1 }}>
                <input
                  type="text"
                  placeholder="Search by UHID (e.g. 0001, PAT-2026...), Patient Name, or Mobile Number..."
                  value={directorySearch}
                  onChange={(e) => setDirectorySearch(e.target.value)}
                  autoFocus
                  style={{
                    width: "100%",
                    padding: "9px 12px 9px 34px",
                    borderRadius: "6px",
                    border: "1.5px solid #0284c7",
                    fontSize: "13px",
                    outline: "none",
                    boxSizing: "border-box",
                  }}
                />
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#0284c7"
                  strokeWidth="2.2"
                  style={{ position: "absolute", left: "10px", top: "50%", transform: "translateY(-50%)" }}
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </div>

              <span style={{ fontSize: "12px", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                {modalFilteredPatients.length} of {registeredPatients.length} Patients
              </span>
            </div>

            {/* Modal Table Body */}
            <div style={{ flex: 1, overflowY: "auto", padding: "0 20px" }}>
              {modalFilteredPatients.length === 0 ? (
                <div style={{ padding: "40px", textAlign: "center", color: "#64748b" }}>
                  <div style={{ fontSize: "28px", marginBottom: "8px" }}>🔍</div>
                  <div style={{ fontWeight: 700, fontSize: "14px", color: "#334155" }}>
                    No registered patients found matching "{directorySearch}"
                  </div>
                  <div style={{ fontSize: "12px", marginTop: "4px" }}>
                    Try searching with another UHID number, full name, or phone.
                  </div>
                </div>
              ) : (
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px", marginTop: "8px" }}>
                  <thead>
                    <tr style={{ borderBottom: "2px solid #e2e8f0", color: "#475569", textAlign: "left" }}>
                      <th style={{ padding: "10px 8px", width: "160px" }}>Patient UHID</th>
                      <th style={{ padding: "10px 8px" }}>Full Name</th>
                      <th style={{ padding: "10px 8px", width: "110px" }}>Age / Gender</th>
                      <th style={{ padding: "10px 8px", width: "120px" }}>Mobile</th>
                      <th style={{ padding: "10px 8px", width: "120px" }}>Department</th>
                      <th style={{ padding: "10px 8px", textAlign: "right", width: "120px" }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modalFilteredPatients.map((p) => {
                      const uhid = p.patient_id || p.id || "";
                      const fullName = getPatientFullName(p);
                      const isCurrent = patientUhid === uhid;

                      return (
                        <tr
                          key={uhid}
                          style={{
                            borderBottom: "1px solid #f1f5f9",
                            background: isCurrent ? "#f0f9ff" : "transparent",
                            transition: "background 0.1s ease",
                          }}
                          onMouseEnter={(e) => {
                            if (!isCurrent) e.currentTarget.style.background = "#f8fafc";
                          }}
                          onMouseLeave={(e) => {
                            if (!isCurrent) e.currentTarget.style.background = "transparent";
                          }}
                        >
                          <td style={{ padding: "10px 8px" }}>
                            <span
                              style={{
                                background: "#e0f2fe",
                                color: "#0369a1",
                                fontWeight: 800,
                                fontSize: "11.5px",
                                padding: "2px 7px",
                                borderRadius: "4px",
                                border: "1px solid #bae6fd",
                              }}
                            >
                              {uhid}
                            </span>
                          </td>
                          <td style={{ padding: "10px 8px", fontWeight: 700, color: "#102a43" }}>
                            {fullName}
                          </td>
                          <td style={{ padding: "10px 8px", color: "#475569" }}>
                            {p.age ? `${p.age} y` : "—"} / {p.gender || "—"}
                          </td>
                          <td style={{ padding: "10px 8px", color: "#475569", fontWeight: 600 }}>
                            {p.phone || "—"}
                          </td>
                          <td style={{ padding: "10px 8px", color: "#64748b" }}>
                            {p.latest_department || "General"}
                          </td>
                          <td style={{ padding: "10px 8px", textAlign: "right" }}>
                            <button
                              type="button"
                              onClick={() => void handlePickSearchedPatient(p)}
                              style={{
                                background: isCurrent ? "#0284c7" : "#16a34a",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "5px",
                                padding: "6px 14px",
                                fontSize: "11.5px",
                                fontWeight: 700,
                                cursor: "pointer",
                              }}
                            >
                              {isCurrent ? "Selected ✓" : "Select Patient →"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {/* Modal Footer */}
            <div
              style={{
                padding: "12px 20px",
                borderTop: "1px solid #e2e8f0",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                background: "#f8fafc",
              }}
            >
              <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                Tip: You can also search by typing the last digits of UHID (e.g. <code>0001</code>) to find patients instantly.
              </span>
              <button
                type="button"
                onClick={() => setPatientDirectoryModalOpen(false)}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  padding: "6px 16px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                  color: "#334155",
                }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
