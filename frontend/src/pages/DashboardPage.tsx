import { useEffect, useMemo, useRef, useState } from "react";
import { brandTitle, escapeBrandText } from "../lib/branding";
import type { Dispatch, SetStateAction } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Modal } from "../components/ui";
import { API_BASE } from "../lib/constants";
import { downloadPDF, printPDF, exportPDF, generateClientPdf, generatePDFBlob } from "../lib/exportService";
import type { StandardPdfPayload } from "../lib/exportService";
import { filenameFromContentDisposition } from "../lib/exportShare";
import PdfExportDropdown from "../components/PdfExportDropdown";
import type { DashboardAnalytics, DistributionItem, HospitalSummary, Patient, Stats, User, Notice, VisitRecord } from "../types";
import { PRINT_BRAND_HEADER_DATA_URI } from "../lib/printBrand";
import { printViaIframe } from "../lib/printViaIframe";
import { apiFetch, reportError } from "../lib/api";
import { buildPrintDocumentHtml } from "../lib/printTemplates";
import DateCalendarPicker, { toIsoDate, parseIsoDate } from "../components/DateCalendarPicker";
import { KpiCard } from "../components/DashboardWidgets";
import RoleDashboard, { isExecutiveDashboardUser } from "./dashboard/RoleDashboard";

type RevenueBreakdown = {
  date: string; period: "today" | "month"; total: number; collected: number; outstanding: number;
  rows: { key: string; label: string; amount: number; count: number }[];
};
type RevenueDrill = {
  category: string; label: string; total: number;
  entries: { at: string | null; patient_id?: string | null; patient_name: string; reference?: string | null; amount: number; mode?: string | null; payer?: string | null }[];
};

type PaymentModeDrill = {
  date: string;
  period: string;
  mode: string;
  label: string;
  total: number;
  count: number;
  mode_counts: Record<string, number>;
  mode_totals: Record<string, number>;
  entries: {
    at: string | null;
    patient_id?: string | null;
    patient_name: string;
    reference?: string | null;
    amount: number;
    mode?: string | null;
    payer?: string | null;
    category?: string;
  }[];
};

type Props = {
  stats: Stats;
  recentPatients: Patient[];
  patients: Patient[];
  analytics: DashboardAnalytics | null;
  hospitalSummary: HospitalSummary | null;
  analyticsLoading: boolean;
  onNavigate: (page: string) => void;
  user: User | null;
  onLogout: () => void;
  onRefreshDashboard?: () => Promise<boolean>;
  setNotice?: Dispatch<SetStateAction<Notice | null>>;
  dashboardDate: string;
  setDashboardDate: (date: string) => void;
  /** Whether this login may open a page; used to show only reachable actions on role dashboards. */
  canOpenPage?: (page: string) => boolean;
};

/**
 * Admins and super admins keep the executive dashboard exactly as it was.
 * Every other employee gets the role-based dashboard (same layout, data scoped by the backend).
 */
export default function DashboardPage(props: Props) {
  if (isExecutiveDashboardUser(props.user)) {
    return <ExecutiveDashboard {...props} />;
  }
  return (
    <RoleDashboard
      user={props.user}
      onNavigate={props.onNavigate}
      onLogout={props.onLogout}
      setNotice={props.setNotice}
      dashboardDate={props.dashboardDate}
      setDashboardDate={props.setDashboardDate}
      canOpenPage={props.canOpenPage}
    />
  );
}


function formatCurrency(amount?: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(amount || 0);
}

function formatAmount(amount?: number) {
  const value = Math.round((amount || 0) * 100) / 100;
  const fraction = Number.isInteger(value) ? 0 : 2;
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(value);
}

function formatNumber(amount?: number) {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(amount || 0);
}



const safeDashboardPrintText = (value: unknown) => String(value ?? "-")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");


function patientCreatedIso(patient: Patient) {
  const uhidMatch = patient.patient_id?.match(/^PAT-(\d{4})(\d{2})(\d{2})/i);
  if (uhidMatch) {
    return `${uhidMatch[1]}-${uhidMatch[2]}-${uhidMatch[3]}`;
  }

  const raw = patient.created_at || "";
  if (!raw) return "";
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? "" : toIsoDate(parsed);
}

function patientDisplayName(patient: Patient) {
  return [patient.name, patient.middle_name, patient.last_name].filter(Boolean).join(" ") || patient.patient_id;
}

function patientAgeGender(patient: Patient) {
  const age = patient.age ? `${patient.age} yrs` : "Age not added";
  const gender = patient.gender || "Gender not added";
  return `${age} / ${gender}`;
}

function ExecutiveDashboard({
  stats,
  recentPatients,
  patients,
  analytics,
  hospitalSummary,
  analyticsLoading,
  onNavigate,
  user,
  onLogout,
  onRefreshDashboard,
  setNotice,
  dashboardDate,
  setDashboardDate,
}: Props) {
  const [exportStatus, setExportStatus] = useState<"" | "print" | "export">("");
  const [canShare, setCanShare] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState<Date>(() => new Date());

  useEffect(() => {
    const clockTimer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(clockTimer);
  }, []);

  useEffect(() => {
    const nav = navigator as any;
    if (nav.share && nav.canShare) {
      try {
        const testFile = new File([new Blob([])], "test.pdf", { type: "application/pdf" });
        const allowed = nav.canShare({ files: [testFile] });
        console.log(`[Dashboard PDF Export] canShare check on mount resolved to: ${allowed}`);
        setCanShare(allowed);
      } catch (err) {
        console.error(`[Dashboard PDF Export] canShare check failed on mount:`, err);
        setCanShare(false);
      }
    } else {
      if (import.meta.env.DEV) {
        console.log(`[Dashboard PDF Export] Navigator share or canShare API not available on this browser/environment.`);
      }
      setCanShare(false);
    }
  }, []);
  const todayIso = toIsoDate(new Date());
  const [profileOpen, setProfileOpen] = useState(false);
  const [todayPatientsOpen, setTodayPatientsOpen] = useState(false);
  const [visitModalTab, setVisitModalTab] = useState<"all" | "new" | "revisits" | "followups">("all");
  const [bedOccupancyModalOpen, setBedOccupancyModalOpen] = useState(false);
  const [revenuePopup, setRevenuePopup] = useState<"today" | "monthly" | "pharmacy" | "lab" | null>(null);
  // Today / Monthly modal rows come from /api/dashboard/revenue-breakdown (they add up to the total, IP included);
  // clicking a row loads the patients behind it.
  const [revenueBreakdownData, setRevenueBreakdownData] = useState<RevenueBreakdown | null>(null);
  const [revenueDrill, setRevenueDrill] = useState<RevenueDrill | null>(null);
  const [revenueDrillLoading, setRevenueDrillLoading] = useState(false);
  const [paymentModePopup, setPaymentModePopup] = useState<string | null>(null);
  const [paymentModeDrillLoading, setPaymentModeDrillLoading] = useState(false);
  const [paymentModeData, setPaymentModeData] = useState<PaymentModeDrill | null>(null);
  const [viewPatient, setViewPatient] = useState<Patient | null>(null);
  const dashboardProfileRef = useRef<HTMLDivElement | null>(null);
  const currentDateLabel = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" }).format(parseIsoDate(dashboardDate));

  // Pay Outstanding Dues State
  const [payDuesModalOpen, setPayDuesModalOpen] = useState(false);
  const [loadingPendingBills, setLoadingPendingBills] = useState(false);
  const [pendingBills, setPendingBills] = useState<any[]>([]);
  const [selectedBillIds, setSelectedBillIds] = useState<Record<number, boolean>>({});
  const [payAmount, setPayAmount] = useState<string>("");
  const [payMode, setPayMode] = useState<string>("UPI");
  const [transactionRef, setTransactionRef] = useState<string>("");
  const [payNotes, setPayNotes] = useState<string>("");
  const [processingPayment, setProcessingPayment] = useState(false);
  const [paymentSuccessReceipt, setPaymentSuccessReceipt] = useState<any>(null);

  const openPayDuesModal = async () => {
    setPayDuesModalOpen(true);
    setPaymentSuccessReceipt(null);
    setLoadingPendingBills(true);
    setTransactionRef("");
    setPayNotes("");
    try {
      const res = await apiFetch("/api/billing/worklist?tab=pending_payments");
      const list: any[] = res?.pending_payments || [];
      setPendingBills(list);

      // One payment settles one patient's (UHID's) invoices. Preselect only when every unpaid
      // invoice belongs to the same patient; otherwise the cashier picks a patient first.
      const initialMap: Record<number, boolean> = {};
      let total = 0;
      const onePatient = list.length > 0 && list.every((b) => uhidKey(b) === uhidKey(list[0]));
      if (onePatient) {
        list.forEach((b) => {
          initialMap[b.id] = true;
          total += Number(b.balance || 0);
        });
      }
      setSelectedBillIds(initialMap);
      setPayAmount(String(onePatient ? total : 0));
    } catch (err: any) {
      if (setNotice) {
        reportError(setNotice, err);
      }
    } finally {
      setLoadingPendingBills(false);
    }
  };

  // UHID of the current selection: only invoices of this patient can be added to it.
  // Walk-in invoices carry no UHID; they form their own group so they are never mixed with a patient's.
  const NO_UHID = "__no_uhid__";
  const uhidKey = (b: any) => String(b?.patient_id ?? "").trim() || NO_UHID;
  const uhidLabel = (b: any) => (uhidKey(b) === NO_UHID ? "No UHID (walk-in)" : uhidKey(b));
  const lockedBill = pendingBills.find((b) => selectedBillIds[b.id]);
  const lockedKey = lockedBill ? uhidKey(lockedBill) : null;
  const lockedPatientId = lockedBill ? uhidLabel(lockedBill) : null;
  const patientBills = lockedKey ? pendingBills.filter((b) => uhidKey(b) === lockedKey) : [];

  const toggleSelectBill = (id: number) => {
    const bill = pendingBills.find((b) => b.id === id);
    if (!bill) return;
    if (lockedKey && uhidKey(bill) !== lockedKey) {
      if (setNotice) setNotice({ type: "warning", message: `Invoices of different patients can't be paid together. Clear the selection for ${lockedPatientId} to pick another patient.` });
      return;
    }
    setSelectedBillIds((prev) => {
      const updated = { ...prev, [id]: !prev[id] };
      const nextTotal = pendingBills
        .filter((b) => updated[b.id])
        .reduce((sum, b) => sum + Number(b.balance || 0), 0);
      setPayAmount(String(nextTotal));
      return updated;
    });
  };

  // Select every unpaid invoice of the chosen patient, or clear the selection.
  const toggleSelectAll = () => {
    const allSelected = patientBills.length > 0 && patientBills.every((b) => selectedBillIds[b.id]);
    if (allSelected || patientBills.length === 0) {
      setSelectedBillIds({});
      setPayAmount("0");
    } else {
      const nextMap: Record<number, boolean> = {};
      let total = 0;
      patientBills.forEach((b) => {
        nextMap[b.id] = true;
        total += Number(b.balance || 0);
      });
      setSelectedBillIds(nextMap);
      setPayAmount(String(total));
    }
  };

  const handleExecutePayment = async () => {
    const amountToPay = parseFloat(payAmount);
    if (isNaN(amountToPay) || amountToPay <= 0) {
      if (setNotice) {
        setNotice({ type: "warning", message: "Please enter a valid payment amount greater than zero." });
      }
      return;
    }

    const selectedBillsList = pendingBills.filter((b) => selectedBillIds[b.id]);
    if (selectedBillsList.length === 0) {
      if (setNotice) {
        setNotice({ type: "warning", message: "Please select at least one bill to settle." });
      }
      return;
    }

    setProcessingPayment(true);
    try {
      let remaining = amountToPay;
      const billAllocations: Array<{ bill: any; amount: number }> = [];

      for (let i = 0; i < selectedBillsList.length; i++) {
        if (remaining <= 0) break;
        const b = selectedBillsList[i];
        const due = Number(b.balance || 0);
        const alloc = Math.min(due, remaining);
        if (alloc > 0) {
          billAllocations.push({ bill: b, amount: alloc });
          remaining -= alloc;
        }
      }

      if (billAllocations.length === 0) {
        if (setNotice) setNotice({ type: "warning", message: "Selected bills have no remaining balance." });
        return;
      }

      const byPatient: Record<string, typeof billAllocations> = {};
      for (const item of billAllocations) {
        const pid = item.bill.patient_id || "COUNTER";
        if (!byPatient[pid]) byPatient[pid] = [];
        byPatient[pid].push(item);
      }

      const receiptResults: any[] = [];
      const paymentModeKey = payMode.toLowerCase();
      const txRef = transactionRef.trim() || `${payMode}-COUNTER`;

      for (const [patientId, pItems] of Object.entries(byPatient)) {
        const patientAllocTotal = pItems.reduce((acc, curr) => acc + curr.amount, 0);

        try {
          const multiPayload = {
            patient_id: patientId,
            allocations: pItems.map((pi) => ({
              invoice_id: pi.bill.id,
              amount: pi.amount,
            })),
            payments: [
              {
                payment_mode: paymentModeKey,
                amount: patientAllocTotal,
                transaction_ref: txRef,
              },
            ],
            notes: payNotes || "Counter dues settlement from dashboard",
          };

          const receipt = await apiFetch("/api/billing/collect-multi", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(multiPayload),
          });
          receiptResults.push(receipt);
        } catch {
          for (const pi of pItems) {
            const singlePayment = await apiFetch(`/api/billing/invoices/${pi.bill.id}/payments`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                amount: pi.amount,
                payment_mode: paymentModeKey,
                gateway_ref: txRef,
              }),
            });
            receiptResults.push({
              receipt_no: `PAY-${pi.bill.invoice_no}`,
              total_amount: pi.amount,
              payment_id: singlePayment?.payment_id,
            });
          }
        }
      }

      const firstReceipt = receiptResults[0] || {};
      const totalRecorded = billAllocations.reduce((acc, curr) => acc + curr.amount, 0);
      setPaymentSuccessReceipt({
        receipt_no: firstReceipt.receipt_no || `RCP-${Date.now()}`,
        total_amount: totalRecorded,
        payment_mode: payMode,
        settled_bills: billAllocations.map((a) => ({
          invoice_no: a.bill.invoice_no,
          patient_name: a.bill.patient_name,
          module: a.bill.module,
          amount: a.amount,
        })),
        date: new Date().toLocaleString("en-IN"),
      });

      if (setNotice) {
        setNotice({
          type: "success",
          message: `Payment of ${formatAmount(totalRecorded)} received successfully! Dues settled.`,
        });
      }

      if (onRefreshDashboard) {
        await onRefreshDashboard();
      }
    } catch (err: any) {
      if (setNotice) {
        reportError(setNotice, err);
      }
    } finally {
      setProcessingPayment(false);
    }
  };

  const printDuesReceipt = (rcp: any) => {
    if (!rcp) return;
    const html = buildPrintDocumentHtml({
      title: `Official Payment Receipt ${rcp.receipt_no}`,
      subtitleLines: [
        `HospAI · Billing & Accounts Department`,
        `Payment Date: ${rcp.date || new Date().toLocaleString("en-IN")}`,
        `Payment Mode: ${rcp.payment_mode || "UPI"}`,
      ],
      meta: [
        { label: "Receipt No", value: rcp.receipt_no },
        { label: "Total Paid", value: formatAmount(rcp.total_amount) },
        { label: "Payment Mode", value: rcp.payment_mode },
        { label: "Settlement Status", value: "SETTLED / PAID" },
      ],
      columns: ["Invoice / Bill No.", "Department", "Patient", "Amount Paid (₹)"],
      rows: (rcp.settled_bills || []).map((b: any) => [
        b.invoice_no || "-",
        b.module || "Hospital",
        b.patient_name || "-",
        formatAmount(b.amount),
      ]),
      totals: [
        {
          label: "Total Amount Received",
          value: formatAmount(rcp.total_amount),
          grand: true,
        },
      ],
    });
    printViaIframe(html);
  };

  useEffect(() => {
    const closeOverlays = (event: MouseEvent) => {
      if (dashboardProfileRef.current && !dashboardProfileRef.current.contains(event.target as Node)) {
        setProfileOpen(false);
      }
    };
    document.addEventListener("mousedown", closeOverlays);
    return () => document.removeEventListener("mousedown", closeOverlays);
  }, []);

  // The initial load already happens where this page is mounted; record
  // that as the first "last refreshed" timestamp instead of silently
  // polling the backend in the background.
  useEffect(() => {
    setLastRefreshedAt(new Date());
  }, []);

  const handleManualRefresh = async () => {
    if (!onRefreshDashboard || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshDashboard();
      setLastRefreshedAt(new Date());
    } finally {
      setRefreshing(false);
    }
  };

  const go = (page: string) => onNavigate(page);


  // Removed old handleShareDashboardPdf and handleDownloadDashboardPdf in favor of PdfExportDropdown

  const patientsForDashboardDate = useMemo(
    () => patients.filter((patient) => patientCreatedIso(patient) === dashboardDate),
    [patients, dashboardDate]
  );
  const registrationSummary = hospitalSummary?.registration_summary;
  const revisitRecords: VisitRecord[] = useMemo(() => registrationSummary?.revisit_records || [], [registrationSummary]);
  const followUpRecords: VisitRecord[] = useMemo(() => registrationSummary?.follow_up_records || [], [registrationSummary]);
  const selectedDateRevisitCount = registrationSummary?.revisits ?? (dashboardDate === todayIso ? (stats.revisits ?? 0) : 0);
  const selectedDateFollowUpCount = registrationSummary?.follow_ups ?? (dashboardDate === todayIso ? (stats.follow_ups ?? 0) : 0);
  const selectedDateRegistrationCount = dashboardDate === todayIso ? (stats.today || patientsForDashboardDate.length) : (registrationSummary?.new_registrations ?? patientsForDashboardDate.length);
  const dashboardDateIsToday = dashboardDate === todayIso;
  const selectedDateRevenueLabel = dashboardDateIsToday ? "Today's Revenue" : "Revenue";
  // Derived values
  const dailyOp = hospitalSummary?.ip_op_counts?.daily_op || 0;
  const dailyIp = hospitalSummary?.ip_op_counts?.daily_ip || 0;
  const monthlyRevenue = hospitalSummary?.revenue?.monthly_total ?? hospitalSummary?.revenue?.total ?? 0;
  const todayRevenue = hospitalSummary?.revenue?.today_total ?? 0;
  const dueRevenue = hospitalSummary?.revenue?.due || 0;
  const diagIncome = hospitalSummary?.revenue?.module_breakdown?.today?.lab_diagnostics ?? 0;
  const pharmacyIncome = hospitalSummary?.revenue?.module_breakdown?.today?.pharmacy 
    ?? hospitalSummary?.pharmacy_summary?.today_sales 
    ?? 0;
  const monthlyPharmacyIncome = hospitalSummary?.revenue?.module_breakdown?.monthly?.pharmacy 
    ?? hospitalSummary?.pharmacy_summary?.monthly_sales 
    ?? 0;
  const bedCapacity = hospitalSummary?.bed_stats?.capacity ?? 50;
  const bedOccupied = hospitalSummary?.bed_stats?.occupied ?? dailyIp ?? 0;
  const bedAvailable = hospitalSummary?.bed_stats?.available ?? Math.max(bedCapacity - bedOccupied, 0);
  const bedOccupancyRate = hospitalSummary?.bed_stats?.occupancy_rate ?? (bedCapacity > 0 ? Math.round((bedOccupied / bedCapacity) * 100) : 0);
  const doctorPayoutReady = hospitalSummary?.revenue?.doctor_payout_ready || 0;
  const revenueBreakdown = hospitalSummary?.revenue?.module_breakdown || {};
  const todayRevenueBreakdown = revenueBreakdown.today || {};
  const monthlyRevenueBreakdown = revenueBreakdown.monthly || {};
  const paymentModes = (hospitalSummary?.revenue?.payment_mode_breakdown || []).filter(m => m.label !== "Bank Transfer" && m.label !== "Bank" && m.label !== "bank");

  const selectedDateRevenueValue = formatCurrency(todayRevenue);
  const selectedDateRevenueSub = dashboardDateIsToday ? "From today's invoices" : `Revenue for ${currentDateLabel}`;

  const opCompleted = Math.max(dailyOp, 0);
  const todayOps = hospitalSummary?.operations_today || {};
  const opStatus = (
    key: keyof NonNullable<HospitalSummary["operations_today"]>,
    fallback: { count: number; completed: number; pending: number }
  ) => {
    const source = todayOps[key];
    return {
      count: Number(source?.count ?? fallback.count ?? 0),
      completed: Number(source?.completed ?? fallback.completed ?? 0),
      pending: Number(source?.pending ?? fallback.pending ?? 0),
    };
  };

  const paymentSummaryRows = paymentModes.length
    ? paymentModes
    : [{ label: "No collections recorded", count: 0 }];
  const paymentSummaryTotal = paymentModes.reduce((total, row) => total + Number(row.count || 0), 0);

  // --- UNIFIED DATA SOURCE (Used by both UI and PDF export to guarantee consistency) ---
  const dashboardSummaryData = [
    { metric: dashboardDateIsToday ? "Today's Registrations" : "Registrations", value: selectedDateRegistrationCount, remarks: dashboardDateIsToday ? "New patient registrations today" : `New registrations for ${currentDateLabel}` },
    { metric: "Revisits", value: selectedDateRevisitCount, remarks: `Patient revisits for ${currentDateLabel}` },
    { metric: "Follow-up Visits", value: selectedDateFollowUpCount, remarks: `Follow-up consultations for ${currentDateLabel}` },
    { metric: dashboardDateIsToday ? "Today's Revenue" : "Revenue", value: todayRevenue, remarks: dashboardDateIsToday ? "Live invoice total for today" : `Live invoice total for ${currentDateLabel}` },
    { metric: "Monthly Revenue", value: monthlyRevenue, remarks: "Live invoice total for this month" },
    { metric: "Pharmacy Revenue", value: pharmacyIncome, remarks: dashboardDateIsToday ? "Today's pharmacy sales & indents" : `Pharmacy sales for ${currentDateLabel}` },
    { metric: "Lab Revenue", value: diagIncome, remarks: dashboardDateIsToday ? "Today's diagnostics" : `Diagnostics for ${currentDateLabel}` },
    { metric: "Bed Occupancy", value: `${bedOccupied} / ${bedCapacity} (${bedOccupancyRate}%)`, remarks: `${bedAvailable} beds available` },
  ];

  const registrationOps = { count: selectedDateRegistrationCount, completed: selectedDateRegistrationCount, pending: 0 };
  const queueOps = opStatus("queue_management", { count: dailyOp, completed: opCompleted, pending: 0 });
  const consultationOps = opStatus("doctor_consultation", { count: dailyOp, completed: opCompleted, pending: 0 });
  const bedOps = opStatus("bed_management", { count: bedCapacity, completed: bedOccupied, pending: bedAvailable });
  const pharmacyOps = opStatus("pharmacy", {
    count: hospitalSummary?.pharmacy_summary?.today_transactions ?? (pharmacyIncome > 0 ? 1 : 0),
    completed: hospitalSummary?.pharmacy_summary?.today_transactions ?? (pharmacyIncome > 0 ? 1 : 0),
    pending: 0,
  });

  const doctorPayoutOps = opStatus("doctor_payout", { count: doctorPayoutReady > 0 ? 1 : 0, completed: 0, pending: doctorPayoutReady > 0 ? 1 : 0 });

  const ops = [
    { module: "Patient Registration", icon: "👤", ...registrationOps },
    { module: "Queue Management", icon: "🏥", ...queueOps },
    { module: "Patient Journey", icon: "🗺️", count: stats.total || 0, completed: stats.total || 0, pending: 0 },
    { module: "Doctor Consultation", icon: "🩺", ...consultationOps },
    { module: "Bed Management", icon: "🛏️", ...bedOps },
    { module: "Pharmacy Dispensing", icon: "💊", ...pharmacyOps },
    { module: "Doctor Payout", icon: "👨‍⚕️", ...doctorPayoutOps },
  ];

  const revenueSnapshotData = [
    { label: dashboardDateIsToday ? "Today Revenue" : "Revenue", icon: "🏥", value: todayRevenue },
    { label: "Pharmacy Sales", icon: "💊", value: pharmacyIncome },
    { label: "Lab & Diagnostic Billing", icon: "🧪", value: diagIncome },
    { label: "Monthly Revenue", icon: "📅", value: monthlyRevenue },
    { label: "Pending Payments", icon: "⚠️", value: dueRevenue },
    { label: "Doctor Payout Ready", icon: "👨‍⚕️", value: doctorPayoutReady },
  ];

  const handleGeneratePdf = async () => {
    const payload: StandardPdfPayload = {
      title: "Executive Dashboard Report",
      subtitle: `Hospital Performance & Revenue Summary for ${currentDateLabel}`,
      filename: "Executive_Dashboard",
      operator_name: user?.full_name || "HospAI",
      sections: [
        {
          title: "Dashboard Summary",
          headers: ["Metric", "Value", "Remarks"],
          rows: dashboardSummaryData.map(r => [r.metric, typeof r.value === "number" ? formatNumber(r.value) : r.value, r.remarks]),
        },
        {
          title: dashboardDateIsToday ? "Today's Operations" : `Operations for ${currentDateLabel}`,
          headers: ["Module", "Count", "Completed", "Pending"],
          rows: ops.map(op => [op.module, op.count, op.completed, op.pending]),
        },
        {
          title: "Revenue Snapshot",
          headers: ["Revenue Head", "Amount"],
          rows: [
            ...revenueSnapshotData.map(r => [r.label, formatCurrency(r.value)]),
            ["Total Revenue", formatCurrency(monthlyRevenue)],
            ["Outstanding Amount", formatCurrency(dueRevenue)],
          ],
        },
        {
          title: "Payment Summary",
          headers: ["Payment Mode", "Amount"],
          rows: paymentSummaryRows.length > 0 && paymentSummaryTotal > 0
            ? [...paymentSummaryRows.map((r) => [r.label || "Cash", formatCurrency(Number(r.count || 0))]), ["Total Collected", formatCurrency(paymentSummaryTotal)]]
            : [["No collections recorded today", formatCurrency(0)], ["Total Collected", formatCurrency(0)]],
        },
      ],
    };

    return await generatePDFBlob(payload);
  };

  const handlePrintDashboardPdf = async () => {
    if (exportStatus) return;
    setExportStatus("print");
    try {
      const { blob } = await handleGeneratePdf();
      printPDF(blob);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Unable to print the dashboard PDF.");
    } finally {
      setExportStatus("");
    }
  };

  useEffect(() => {
    setRevenueDrill(null);
    if (revenuePopup !== "today" && revenuePopup !== "monthly") { setRevenueBreakdownData(null); return; }
    let stale = false;
    const period = revenuePopup === "today" ? "today" : "month";
    apiFetch<RevenueBreakdown>(`/api/dashboard/revenue-breakdown?date=${encodeURIComponent(dashboardDate)}&period=${period}`)
      .then((data) => { if (!stale) setRevenueBreakdownData(data); })
      .catch((error) => reportError(setNotice, error as { message?: string; status?: number }, "Unable to load the revenue breakdown."));
    return () => { stale = true; };
  }, [revenuePopup, dashboardDate]);

  const openRevenueDrill = async (category: string, label: string) => {
    const period = revenuePopup === "monthly" ? "month" : "today";
    setRevenueDrillLoading(true);
    try {
      const data = await apiFetch<RevenueDrill>(
        `/api/dashboard/revenue-details?category=${encodeURIComponent(category)}&date=${encodeURIComponent(dashboardDate)}&period=${period}`);
      setRevenueDrill({ ...data, label: data.label || label });
    } catch (error) {
      reportError(setNotice, error as { message?: string; status?: number }, "Unable to load the patients for this revenue line.");
    } finally {
      setRevenueDrillLoading(false);
    }
  };

  const openPaymentModeModal = async (mode: string) => {
    setPaymentModePopup(mode);
    setPaymentModeDrillLoading(true);
    try {
      const data = await apiFetch<PaymentModeDrill>(
        `/api/dashboard/payment-mode-details?mode=${encodeURIComponent(mode)}&date=${encodeURIComponent(dashboardDate)}&period=today`
      );
      setPaymentModeData(data);
    } catch (error) {
      reportError(setNotice, error as { message?: string; status?: number }, "Unable to load collection details for this payment method.");
    } finally {
      setPaymentModeDrillLoading(false);
    }
  };

  const switchPaymentModeTab = async (mode: string) => {
    setPaymentModePopup(mode);
    setPaymentModeDrillLoading(true);
    try {
      const data = await apiFetch<PaymentModeDrill>(
        `/api/dashboard/payment-mode-details?mode=${encodeURIComponent(mode)}&date=${encodeURIComponent(dashboardDate)}&period=today`
      );
      setPaymentModeData(data);
    } catch (error) {
      reportError(setNotice, error as { message?: string; status?: number }, "Unable to load collection details.");
    } finally {
      setPaymentModeDrillLoading(false);
    }
  };

  const revenuePopupRows = useMemo((): { module: string; amount: number; key?: string }[] => {
    if (revenuePopup === "lab") {
      const breakdownToday = hospitalSummary?.revenue?.module_breakdown?.today as Record<string, number> | undefined;
      const earned = breakdownToday?.lab_earned ?? diagIncome;
      const collected = breakdownToday?.lab_collected ?? 0;
      const due = breakdownToday?.lab_due ?? 0;
      return [
        { module: "Lab & Diagnostics (Total Billed)", amount: earned, key: "lab" },
        { module: "Collected / Received", amount: collected, key: "lab" },
        { module: "Outstanding Due", amount: due, key: "due" },
      ];
    }
    if (revenuePopup === "pharmacy") {
      return [
        { module: "Pharmacy Sales (Counter & Inpatient)", amount: pharmacyIncome, key: "pharmacy" },
        { module: "Pharmacy Monthly Sales", amount: monthlyPharmacyIncome },
        { module: "Dispensed Indents Today", amount: hospitalSummary?.pharmacy_summary?.today_indents_dispensed ?? 0 },
      ];
    }
    if (revenueBreakdownData) {
      return revenueBreakdownData.rows.map((r) => ({ module: r.label, amount: r.amount, key: r.key }));
    }
    const activeBreakdown = revenuePopup === "today" ? todayRevenueBreakdown : monthlyRevenueBreakdown;
    const activeTotal = revenuePopup === "today" ? todayRevenue : monthlyRevenue;
    const labAmount = Number(activeBreakdown.lab_diagnostics ?? (revenuePopup === "today" ? 0 : diagIncome));
    const pharmacyAmount = Number(activeBreakdown.pharmacy ?? (revenuePopup === "today" ? pharmacyIncome : monthlyPharmacyIncome));
    const ipAmount = Number((activeBreakdown as Record<string, number>).ip_billing ?? 0);
    const opAmount = Math.max(activeTotal - ipAmount - labAmount - pharmacyAmount, 0);
    return [
      { module: "OP / General Billing", amount: opAmount, key: "op" },
      { module: "IP (Inpatient) Billing", amount: ipAmount, key: "ip" },
      { module: "Pharmacy Sales", amount: pharmacyAmount, key: "pharmacy" },
      { module: "Lab & Diagnostics", amount: labAmount, key: "lab" },
      { module: "Pending / Due", amount: dueRevenue, key: "due" },
    ];
  }, [revenuePopup, revenueBreakdownData, todayRevenue, monthlyRevenue, diagIncome, pharmacyIncome, monthlyPharmacyIncome, dueRevenue, todayRevenueBreakdown, monthlyRevenueBreakdown, hospitalSummary]);

  const breakdownTodayForTotal = hospitalSummary?.revenue?.module_breakdown?.today as Record<string, number> | undefined;
  const revenuePopupTotal =
    revenueBreakdownData && (revenuePopup === "today" || revenuePopup === "monthly")
      ? revenueBreakdownData.total
      : revenuePopup === "today"
      ? todayRevenue
      : revenuePopup === "lab"
        ? (breakdownTodayForTotal?.lab_earned ?? diagIncome)
        : revenuePopup === "pharmacy"
          ? pharmacyIncome
          : monthlyRevenue;
  const revenuePopupCollected =
    revenueBreakdownData && (revenuePopup === "today" || revenuePopup === "monthly")
      ? revenueBreakdownData.collected
      : revenuePopup === "today"
      ? todayRevenue
      : revenuePopup === "lab"
        ? (breakdownTodayForTotal?.lab_collected ?? diagIncome)
        : revenuePopup === "pharmacy"
          ? pharmacyIncome
          : monthlyRevenue;
  const revenuePopupOutstanding =
    revenuePopup === "lab"
      ? (breakdownTodayForTotal?.lab_due ?? 0)
      : revenuePopup === "pharmacy"
        ? 0
        : dueRevenue;
  const revenuePopupTitle =
    revenuePopup === "today"
      ? "Today's Revenue Details"
      : revenuePopup === "lab"
        ? "Lab Revenue Details"
        : revenuePopup === "pharmacy"
          ? "Pharmacy Revenue Details"
          : "Monthly Revenue Details";

  const downloadRevenuePopupPdf = () => {
    if (!revenuePopup) return;
    const printedAt = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>${safeDashboardPrintText(revenuePopupTitle)}</title>
          <style>
            @page { size: A4 portrait; margin: 14mm; }
            * { box-sizing: border-box; }
            body { margin: 0; color: #12344c; font-family: Arial, Helvetica, sans-serif; background: #fff; }
            .pdf { border: 1px solid #dbeafe; border-radius: 12px; overflow: hidden; }
            /* 3-column branding header */
            .print-header {
              display: grid;
              grid-template-columns: 140px 1fr 220px;
              align-items: start;
              gap: 14px;
              padding: 18px 22px 14px;
              background: #eef7ff;
              border-bottom: 2px solid #111827;
            }
            .print-logo { width: 130px; height: auto; max-height: 56px; object-fit: contain; display: block; }
            .print-brand-title { margin: 0 0 3px; font-size: 24px; font-weight: 800; color: #062f56; line-height: 1.1; }
            .print-brand-line { margin: 1px 0; font-size: 12px; font-weight: 700; color: #062f56; line-height: 1.25; }
            .print-brand-unit { margin: 2px 0 0; font-size: 10px; color: #475569; line-height: 1.3; }
            .print-title-block { text-align: right; }
            .print-title-block h1 { margin: 0 0 6px; color: #1d4ed8; font-size: 20px; line-height: 1.2; }
            .print-title-block p { margin: 2px 0; color: #60758a; font-size: 12px; }
            /* Content */
            .content { padding: 22px; }
            .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 18px; }
            .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; }
            .card span, th { color: #64748b; font-size: 11px; font-weight: 800; text-transform: uppercase; }
            .card strong { display: block; margin-top: 8px; color: #0f172a; font-size: 20px; }
            table { width: 100%; border-collapse: collapse; }
            th, td { border: 1px solid #e2e8f0; padding: 11px; text-align: left; font-size: 13px; }
            th { background: #eff6ff; color: #1d4ed8; }
            .total { display: flex; justify-content: space-between; margin-top: 16px; padding: 14px; color: #1d4ed8; background: #eff6ff; border-radius: 8px; font-weight: 900; }
          </style>
        </head>
        <body>
          <main class="pdf">
            <header class="print-header">
              <img class="print-logo" src="${PRINT_BRAND_HEADER_DATA_URI}" alt="HospAI" />
              <div>
                <p class="print-brand-title">${escapeBrandText(brandTitle())}</p>
                <p class="print-brand-line">POLYCLINIC &amp;</p>
                <p class="print-brand-line">DIAGNOSTICS</p>
                
                
                
              </div>
              <div class="print-title-block">
                <h1>${safeDashboardPrintText(revenuePopupTitle)}</h1>
                <p>${safeDashboardPrintText(currentDateLabel)}</p>
                <p>Generated: ${safeDashboardPrintText(printedAt)}</p>
              </div>
            </header>
            <section class="content">
              <div class="cards">
                <div class="card"><span>TOTAL</span><strong>${safeDashboardPrintText(formatCurrency(revenuePopupTotal))}</strong></div>
                <div class="card"><span>Collected</span><strong>${safeDashboardPrintText(formatCurrency(revenuePopupCollected))}</strong></div>
                <div class="card"><span>Outstanding</span><strong>${safeDashboardPrintText(formatCurrency(revenuePopupOutstanding))}</strong></div>
              </div>
              <table>
                <thead><tr><th>Module</th><th>Amount</th></tr></thead>
                <tbody>${revenuePopupRows.map((row) => `<tr><td>${safeDashboardPrintText(row.module)}</td><td>${safeDashboardPrintText(formatCurrency(row.amount))}</td></tr>`).join("")}</tbody>
              </table>
              <div class="total"><span>${safeDashboardPrintText(revenuePopupTitle)}</span><span>${safeDashboardPrintText(formatCurrency(revenuePopupTotal))}</span></div>
            </section>
          </main>
        </body>
      </html>
    `;
    printViaIframe(html, "__hospai_dash_print_frame__");
  };



  const greetingHour = now.getHours();
  const timeOfDayGreeting = greetingHour < 12 ? "Good morning" : greetingHour < 17 ? "Good afternoon" : "Good evening";
  const firstName = (user?.full_name || user?.username || "").trim().split(/\s+/)[0];
  const dashboardHeadline = firstName ? `${timeOfDayGreeting}, ${firstName} 👋` : `${timeOfDayGreeting} 👋`;

  return (
    <section className="hosp-dashboard">
      <div className="hosp-dashboard-top">
        <div>
          <p className="hosp-dashboard-page-title">{dashboardHeadline}</p>
          <p className="hosp-dashboard-page-subtitle">Here's how HospAI is doing on {currentDateLabel}.</p>
          {onRefreshDashboard && (
            <button
              type="button"
              className="hosp-live-telemetry-pill"
              onClick={() => void handleManualRefresh()}
              disabled={refreshing}
              title={lastRefreshedAt ? `Last data refresh: ${lastRefreshedAt.toLocaleTimeString("en-IN")}` : "Live clock"}
            >
              <span className={`hosp-live-dot ${refreshing ? "is-refreshing" : ""}`} aria-hidden="true" />
              <span className="hosp-live-telemetry-text">
                {now.toLocaleString("en-IN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
            </button>
          )}
        </div>
        <div className="hosp-dashboard-top-actions">
          <DateCalendarPicker value={dashboardDate} onChange={setDashboardDate} />
          <button type="button" className="hosp-dashboard-icon-btn" onClick={() => void handlePrintDashboardPdf()} disabled={exportStatus !== ""}>
            <span className="hosp-dashboard-action-icon">🖨️</span>
            <span>{exportStatus === "print" ? "Preparing..." : "Print"}</span>
          </button>
          <PdfExportDropdown
            setNotice={setNotice}
            onGenerate={async () => {
              const { blob, filename } = await handleGeneratePdf();
              return { blob, filename, title: "HospAI Executive Dashboard", text: "HospAI executive dashboard export" };
            }}
            renderTrigger={(onClick, loading) => (
              <button type="button" className="hosp-dashboard-icon-btn hosp-download-pdf-btn" onClick={onClick} disabled={loading || exportStatus !== ""}>
                <span className="hosp-dashboard-action-icon">📥</span>
                <span>{loading ? "Preparing..." : "Download PDF ▼"}</span>
              </button>
            )}
          />
          <div className="hosp-dashboard-profile-wrap" ref={dashboardProfileRef}>
            <button type="button" className="hosp-dashboard-user" onClick={() => setProfileOpen((open) => !open)} aria-expanded={profileOpen} aria-haspopup="menu">
              <span className="hosp-dashboard-avatar">{(user?.full_name || user?.username || "U").slice(0, 2).toUpperCase()}</span>
              <div>
                <p className="hosp-dashboard-user-name">{user?.full_name || user?.username || "User"}</p>
                <p className="hosp-dashboard-user-role">{user?.user_type === "super_admin" ? "Super Administrator" : (user?.user_type === "admin" || user?.role === "admin" ? "Administrator" : "Employee")}</p>
              </div>
              <span className="hosp-dashboard-user-caret">⌄</span>
            </button>
            {profileOpen && (
              <div className="hosp-dashboard-profile-menu" role="menu">
                <button type="button" disabled>
                  {user?.full_name || user?.username || "Signed in user"}
                </button>
                <button type="button" className="danger" onClick={onLogout}>
                  Logout
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      {/* KPI Row */}
      <div className="hosp-kpi-row">
        <KpiCard
          icon={<svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>}
          label={dashboardDate === todayIso ? "Today's Registrations" : "Registrations"}
          value={selectedDateRegistrationCount}
          sub={dashboardDate === todayIso ? "New patient registrations today" : `New registrations for ${currentDateLabel}`}
          iconBg="linear-gradient(135deg,#6366f1,#8b5cf6)"
          onClick={() => { setVisitModalTab("all"); setTodayPatientsOpen(true); }}
          extra={
            <div className="hosp-kpi-visit-breakdown">
              <div className="hosp-kpi-breakdown-row" title={`Revisits on ${currentDateLabel}`}>
                <span className="hosp-kpi-chip chip-revisit">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="hosp-chip-icon"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                  Revisits
                </span>
                <span className="hosp-kpi-chip-val">{selectedDateRevisitCount}</span>
              </div>
              <div className="hosp-kpi-breakdown-row" title={`Follow-up visits on ${currentDateLabel}`}>
                <span className="hosp-kpi-chip chip-followup">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="hosp-chip-icon"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
                  Follow-ups
                </span>
                <span className="hosp-kpi-chip-val">{selectedDateFollowUpCount}</span>
              </div>
            </div>
          }
        />
        <KpiCard
          icon={<svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg>}
          label={selectedDateRevenueLabel}
          value={selectedDateRevenueValue}
          sub={selectedDateRevenueSub}
          iconBg="linear-gradient(135deg,#f59e0b,#d97706)"
          onClick={() => setRevenuePopup("today")}
        />
        <KpiCard
          icon={<svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19V5" /><path d="M4 19h16" /><path d="M8 16v-5" /><path d="M12 16V8" /><path d="M16 16v-3" /></svg>}
          label="Monthly Revenue"
          value={formatCurrency(monthlyRevenue)}
          sub="Live monthly invoice total"
          iconBg="linear-gradient(135deg,#10b981,#059669)"
          onClick={() => setRevenuePopup("monthly")}
        />
        <KpiCard
          icon={<svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z" /><path d="m8.5 8.5 7 7" /></svg>}
          label="Pharmacy Revenue"
          value={formatCurrency(pharmacyIncome)}
          sub={dashboardDateIsToday ? "Today's dispensing" : `Pharmacy for ${currentDateLabel}`}
          iconBg="linear-gradient(135deg,#0d9488,#0f766e)"
          onClick={() => setRevenuePopup("pharmacy")}
        />
        <KpiCard
          icon={<svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v5l-5.5 9.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-3.5L14 8V3" /><path d="M8.5 13h7" /></svg>}
          label="Lab Revenue"
          value={formatCurrency(diagIncome)}
          sub={
            hospitalSummary?.revenue?.module_breakdown?.today?.lab_collected
              ? `Collected: ${formatCurrency(hospitalSummary.revenue.module_breakdown.today.lab_collected)}`
              : "Today's diagnostics"
          }
          iconBg="linear-gradient(135deg,#3b82f6,#2563eb)"
          onClick={() => setRevenuePopup("lab")}
        />
      </div>

      {/* Row 2: Quick Actions */}
      <Card className="panel hosp-section-card">
        <CardHeader style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
          <CardTitle>Quick Actions</CardTitle>
          <span className="hosp-quick-subtitle">Direct access to OP, pharmacy, and billing workflows</span>
        </CardHeader>
        <CardContent>
          <div className="hosp-quick-actions">
            {[
              { label: "Patient Registration", icon: "👤", page: "add" },
              { label: "Patients", icon: "🔍", page: "patients" },
              { label: "Queue Management", icon: "🏥", page: "op-queue-management" },
              { label: "Patient Journey", icon: "🗺️", page: "patient-journey" },
              { label: "Doctor Scheduling", icon: "🩺", page: "op-desk" },
              { label: "Re-visit", icon: "🔄", page: "readmit" },
              { label: "Pharmacy Operations", icon: "💊", page: "pharmacy-overview" },
              { label: "Lab & Diagnostic Billing", icon: "🧪", page: "diag-overview" },
              { label: "Revenue Reports", icon: "📊", page: "billing-module-collections" },
            ].map((action) => (
              <button
                key={action.label}
                className="hosp-quick-btn"
                onClick={() => go(action.page)}
              >
                <span className="hosp-quick-icon">{action.icon}</span>
                <span>{action.label}</span>
                <span className="hosp-quick-arrow">›</span>
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Row 3: Revenue Snapshot | Payment Summary */}
      <div className="hosp-row-4col">
        {/* Revenue Snapshot */}
        <Card className="panel hosp-section-card hosp-financial-card">
          <CardHeader className="hosp-financial-card-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <CardTitle>Revenue Snapshot (Today)</CardTitle>
            <button className="hosp-view-all" onClick={() => setRevenuePopup("today")}>View All</button>
          </CardHeader>
          <CardContent className="hosp-financial-card-content">
            <div className="hosp-rev-list">
              {revenueSnapshotData.map((row) => {
                const iconEl = row.label.includes("Pharmacy") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1B3B5A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z" /><path d="m8.5 8.5 7 7" /></svg>
                ) : row.label.includes("Lab") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1E4E79" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3v5l-5.5 9.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-3.5L14 8V3" /><path d="M8.5 13h7" /></svg>
                ) : row.label.includes("Monthly") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1E4E79" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4" /><path d="M8 2v4" /><path d="M3 10h18" /></svg>
                ) : row.label.includes("Pending") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#B45309" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></svg>
                ) : row.label.includes("Doctor") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1B3B5A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3" /><path d="M8 15v1a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6v-4" /><circle cx="20" cy="10" r="2" /></svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1B3B5A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z" /><path d="M8 7h8" /><path d="M8 11h8" /><path d="M8 15h5" /></svg>
                );
                return (
                  <button
                    key={row.label}
                    type="button"
                    className="hosp-rev-row hosp-table-click"
                    onClick={() => {
                      if (row.label.includes("Pending")) {
                        openPayDuesModal();
                      } else if (row.label.includes("Pharmacy")) {
                        setRevenuePopup("pharmacy");
                      } else if (row.label.includes("Lab")) {
                        setRevenuePopup("lab");
                      } else if (row.label.includes("Monthly")) {
                        setRevenuePopup("monthly");
                      } else if (row.label.includes("Doctor")) {
                        go("accounts-doctor-payouts");
                      } else {
                        setRevenuePopup("today");
                      }
                    }}
                    title={`Click to view ${row.label} details`}
                  >
                    <span className="hosp-rev-icon">{iconEl}</span>
                    <span className="hosp-rev-label">{row.label}</span>
                    <span className="hosp-rev-value">{formatCurrency(row.value)}</span>
                  </button>
                );
              })}
            </div>
            <div className="hosp-rev-footer">
              <button
                type="button"
                className="hosp-rev-total-row hosp-table-click"
                style={{ width: "100%", background: "none", border: "none", cursor: "pointer", textAlign: "left" }}
                onClick={() => setRevenuePopup("monthly")}
                title="Click to view monthly revenue details"
              >
                <span>Total Revenue</span>
                <span>{formatCurrency(monthlyRevenue)}</span>
              </button>
              <button
                type="button"
                className="hosp-rev-due-row hosp-table-click hosp-clickable-due-btn"
                onClick={openPayDuesModal}
                title="Click on outstanding amount to pay dues"
                aria-label="Pay outstanding amount"
              >
                <span className="hosp-rev-due-label-group">
                  <span>Outstanding Amount</span>
                  <span className="hosp-pay-pill">Pay Dues &rsaquo;</span>
                </span>
                <span className="hosp-rev-due-amount">{formatCurrency(dueRevenue)}</span>
              </button>
            </div>
          </CardContent>
        </Card>

        {/* Payment Summary */}
        <Card className="panel hosp-section-card hosp-financial-card">
          <CardHeader className="hosp-financial-card-header" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <CardTitle>Payment Summary (Today)</CardTitle>
            <button className="hosp-view-all" onClick={() => openPaymentModeModal("All")}>View Details</button>
          </CardHeader>
          <CardContent className="hosp-financial-card-content">
            <div className="hosp-pay-list">
              {paymentSummaryRows.map((row) => {
                const mode = (row.label || "").toLowerCase();
                const modeIcon = mode.includes("card") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1E4E79" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2" /><line x1="2" y1="10" x2="22" y2="10" /></svg>
                ) : mode.includes("upi") ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1B3B5A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /><path d="M14 14h3v3h-3z" /><path d="M17 17h4v4h-4z" /><path d="M14 21h3" /></svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#1B3B5A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2" /><circle cx="12" cy="12" r="2.5" /><path d="M6 12h.01" /><path d="M18 12h.01" /></svg>
                );
                return (
                  <button
                    key={row.label}
                    type="button"
                    className="hosp-pay-row hosp-table-click"
                    onClick={() => openPaymentModeModal(row.label)}
                    title={`Click to view ${row.label} collection details`}
                  >
                    <span className="hosp-pay-icon-box">{modeIcon}</span>
                    <span className="hosp-pay-label">{row.label}</span>
                    <span className="hosp-pay-value">{formatCurrency(row.count)}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="hosp-pay-total-row hosp-table-click"
              style={{ width: "100%", background: "none", border: "none", cursor: "pointer", textAlign: "left" }}
              onClick={() => openPaymentModeModal("All")}
              title="Click to view all collections details"
            >
              <span>Total Collected</span>
              <span className="hosp-pay-total-amount">{formatCurrency(paymentSummaryTotal)}</span>
            </button>
          </CardContent>
        </Card>
      </div>



      <Modal
        open={!!revenuePopup}
        onClose={() => setRevenuePopup(null)}
        title={revenuePopupTitle}
        description={`Dashboard revenue details for ${currentDateLabel}`}
        className="hosp-revenue-pop-modal"
      >
        <div className="hosp-revenue-pop-summary">
          <div>
            <span>TOTAL</span>
            <strong>{formatCurrency(revenuePopupTotal)}</strong>
          </div>
          <div>
            <span>Collected</span>
            <strong>{formatCurrency(revenuePopupCollected)}</strong>
          </div>
          <div
            style={{ cursor: "pointer" }}
            onClick={() => {
              setRevenuePopup(null);
              openPayDuesModal();
            }}
            title="Click to pay outstanding amount"
          >
            <span style={{ color: "#dc2626" }}>Outstanding (Click to Pay)</span>
            <strong style={{ color: "#dc2626" }}>{formatCurrency(revenuePopupOutstanding)}</strong>
          </div>
        </div>
        {revenueDrill ? (
          <div className="hosp-revenue-pop-table">
            <div className="hosp-revenue-pop-head" style={{ alignItems: "center" }}>
              <span>
                <button type="button" className="hosp-revenue-back" onClick={() => setRevenueDrill(null)}>&larr; Back</button>
                {" "}{revenueDrill.label} &middot; {revenueDrill.entries.length} record{revenueDrill.entries.length === 1 ? "" : "s"}
              </span>
              <span>{formatCurrency(revenueDrill.total)}</span>
            </div>
            <div style={{ maxHeight: 340, overflowY: "auto" }}>
              <table className="hosp-revenue-drill-table">
                <thead><tr><th>Date &amp; time</th><th>Patient</th><th>UHID</th><th>Bill / item</th><th>Mode</th><th>Payer</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
                <tbody>
                  {revenueDrill.entries.map((e, i) => (
                    <tr key={`${e.reference}-${i}`}>
                      <td>{e.at ? new Date(e.at.replace(" ", "T")).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "-"}</td>
                      <td>{e.patient_name}</td>
                      <td>{e.patient_id || "-"}</td>
                      <td>{e.reference || "-"}</td>
                      <td>{e.mode || "-"}</td>
                      <td>{e.payer || (String(e.mode || "").toLowerCase() === "insurance" ? "Insurance" : "Self")}</td>
                      <td style={{ textAlign: "right" }}>{formatCurrency(e.amount)}</td>
                    </tr>
                  ))}
                  {revenueDrill.entries.length === 0 && <tr><td colSpan={6} style={{ textAlign: "center", color: "#64748b" }}>No records for this line.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="hosp-revenue-pop-table">
            <div className="hosp-revenue-pop-head">
              <span>Module</span>
              <span>Amount</span>
            </div>
            {revenuePopupRows.map((row) => (
              <button
                type="button"
                key={row.module}
                className="hosp-revenue-pop-row hosp-revenue-pop-row-clickable"
                disabled={!row.key || revenueDrillLoading}
                title={row.key ? "Show the patients behind this amount" : undefined}
                onClick={() => row.key && void openRevenueDrill(row.key, row.module)}
              >
                <span>{row.module}{row.key && <span className="hosp-revenue-chevron" aria-hidden> &rsaquo;</span>}</span>
                <strong>{formatCurrency(row.amount)}</strong>
              </button>
            ))}
          </div>
        )}
        <div className="hosp-revenue-pop-actions">
          <Button variant="ghost" onClick={() => setRevenuePopup(null)}>Close</Button>
          {revenuePopup === "lab" && (
            <Button variant="secondary" onClick={() => { setRevenuePopup(null); go("diag-overview"); }}>
              Open Lab & Diagnostics Overview
            </Button>
          )}
          <Button variant="primary" onClick={downloadRevenuePopupPdf}>Download PDF</Button>
        </div>
      </Modal>

      {/* Payment Summary Mode Drilldown Modal */}
      <Modal
        open={!!paymentModePopup}
        onClose={() => { setPaymentModePopup(null); setPaymentModeData(null); }}
        title={`Payment Details — ${paymentModeData?.label || paymentModePopup || "Payment Summary"}`}
        description={`Collections recorded for ${currentDateLabel}`}
        className="hosp-revenue-pop-modal ui-modal-wide"
      >
        <div className="hosp-revenue-pop-summary" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: "12px" }}>
          <div>
            <span>TOTAL COLLECTED</span>
            <strong style={{ color: "#1B3B5A" }}>{formatCurrency(paymentModeData?.total || 0)}</strong>
          </div>
          <div>
            <span>RECORDS</span>
            <strong>{paymentModeData?.count || 0}</strong>
          </div>
          <div>
            <span>METHOD</span>
            <strong style={{ color: "#1B3B5A", textTransform: "uppercase" }}>{paymentModeData?.label || paymentModePopup || "ALL"}</strong>
          </div>
        </div>

        {/* Filter Tabs for quick switching between Cash, Card, UPI, All */}
        <div className="hosp-modal-tabs" style={{ marginTop: "14px", marginBottom: "14px" }}>
          <button
            type="button"
            className={`hosp-modal-tab ${(!paymentModePopup || paymentModePopup.toLowerCase() === "all") ? "active" : ""}`}
            onClick={() => void switchPaymentModeTab("All")}
          >
            All Modes ({paymentSummaryTotal > 0 ? formatCurrency(paymentSummaryTotal) : "₹0"})
          </button>
          {paymentModes.map((m) => (
            <button
              key={m.label}
              type="button"
              className={`hosp-modal-tab ${paymentModePopup?.toLowerCase() === m.label.toLowerCase() ? "active" : ""}`}
              onClick={() => void switchPaymentModeTab(m.label)}
            >
              {m.label} ({formatCurrency(m.count)})
            </button>
          ))}
        </div>

        {paymentModeDrillLoading ? (
          <div style={{ textAlign: "center", padding: "36px 0", color: "#64748b" }}>
            Loading collection records…
          </div>
        ) : (
          <div className="hosp-revenue-pop-table">
            <div className="hosp-revenue-pop-head" style={{ alignItems: "center" }}>
              <span>
                {paymentModeData?.label || paymentModePopup} &middot; {paymentModeData?.entries.length || 0} record{(paymentModeData?.entries.length === 1) ? "" : "s"}
              </span>
              <span style={{ fontWeight: 700, color: "#1B3B5A" }}>{formatCurrency(paymentModeData?.total || 0)}</span>
            </div>
            <div style={{ maxHeight: 360, overflowY: "auto" }}>
              <table className="hosp-revenue-drill-table">
                <thead>
                  <tr>
                    <th>Date &amp; Time</th>
                    <th>Patient Name</th>
                    <th>UHID</th>
                    <th>Bill / Reference</th>
                    <th>Module</th>
                    <th>Payment Method</th>
                    <th>Payer</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(paymentModeData?.entries || []).map((e, i) => (
                    <tr key={`${e.reference}-${i}`}>
                      <td>
                        {e.at ? new Date(e.at.replace(" ", "T")).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "-"}
                      </td>
                      <td style={{ fontWeight: 600 }}>{e.patient_name || "-"}</td>
                      <td style={{ fontFamily: "monospace", color: "#1B3B5A", fontWeight: 600 }}>{e.patient_id || "-"}</td>
                      <td>{e.reference || "-"}</td>
                      <td>
                        <span style={{
                          display: "inline-block",
                          padding: "2px 7px",
                          borderRadius: "4px",
                          fontSize: "11px",
                          fontWeight: 700,
                          background: "#f1f5f9",
                          color: "#475569",
                          textTransform: "uppercase"
                        }}>
                          {e.category || "OP"}
                        </span>
                      </td>
                      <td>
                        <span style={{
                          display: "inline-block",
                          padding: "2px 8px",
                          borderRadius: "12px",
                          fontSize: "11px",
                          fontWeight: 700,
                          background: (e.mode?.toLowerCase() === "cash" ? "#ecfdf5" : e.mode?.toLowerCase() === "upi" ? "#eff6ff" : "#fdf4ff"),
                          color: (e.mode?.toLowerCase() === "cash" ? "#047857" : e.mode?.toLowerCase() === "upi" ? "#1d4ed8" : "#7e22ce"),
                          textTransform: "uppercase"
                        }}>
                          {e.mode || "CASH"}
                        </span>
                      </td>
                      <td>{e.payer || (String(e.mode || "").toLowerCase() === "insurance" ? "Insurance" : "Self")}</td>
                      <td style={{ textAlign: "right", fontWeight: 700 }}>{formatCurrency(e.amount)}</td>
                    </tr>
                  ))}
                  {(!paymentModeData?.entries || paymentModeData.entries.length === 0) && (
                    <tr>
                      <td colSpan={8} style={{ textAlign: "center", color: "#64748b", padding: "24px" }}>
                        No collection records found for {paymentModeData?.label || paymentModePopup}.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="hosp-revenue-pop-actions">
          <Button variant="ghost" onClick={() => { setPaymentModePopup(null); setPaymentModeData(null); }}>Close</Button>
          <Button variant="primary" onClick={() => go("billing-module-collections")}>Open Billing Collections</Button>
        </div>
      </Modal>

      <Modal
        open={todayPatientsOpen}
        onClose={() => setTodayPatientsOpen(false)}
        title={`Patient Registrations & Visits - ${currentDateLabel}`}
        description="Daily overview of new patient registrations, re-visits, and follow-up consultations."
        className="hosp-patient-pop-modal"
      >
        <div className="hosp-modal-tabs">
          <button
            type="button"
            className={`hosp-modal-tab ${visitModalTab === "all" ? "active" : ""}`}
            onClick={() => setVisitModalTab("all")}
          >
            All ({patientsForDashboardDate.length + revisitRecords.length})
          </button>
          <button
            type="button"
            className={`hosp-modal-tab ${visitModalTab === "new" ? "active" : ""}`}
            onClick={() => setVisitModalTab("new")}
          >
            New Registrations ({patientsForDashboardDate.length})
          </button>
          <button
            type="button"
            className={`hosp-modal-tab ${visitModalTab === "revisits" ? "active" : ""}`}
            onClick={() => setVisitModalTab("revisits")}
          >
            Re-visits ({revisitRecords.length})
          </button>
          <button
            type="button"
            className={`hosp-modal-tab ${visitModalTab === "followups" ? "active" : ""}`}
            onClick={() => setVisitModalTab("followups")}
          >
            Follow-ups ({followUpRecords.length})
          </button>
        </div>

        {(() => {
          type DisplayItem = {
            key: string;
            name: string;
            patientId: string;
            badgeType: "new" | "revisit" | "followup";
            badgeLabel: string;
            sub: string;
            contact: string;
            patientObj: Patient;
          };

          const newItems: DisplayItem[] = patientsForDashboardDate.map((p) => ({
            key: `new-${p.patient_id}`,
            name: patientDisplayName(p),
            patientId: p.patient_id,
            badgeType: "new",
            badgeLabel: "New Registration",
            sub: `${p.patient_id} • ${patientAgeGender(p)}`,
            contact: p.phone || "Phone not added",
            patientObj: p,
          }));

          const revItems: DisplayItem[] = revisitRecords.map((r, idx) => {
            const existing = patients.find((p) => p.patient_id === r.patient_id);
            const patObj: Patient = existing || {
              patient_id: r.patient_id || `REV-${idx}`,
              name: r.patient_name || "Patient",
              age: r.age,
              gender: r.gender,
              phone: r.phone,
              notes: r.notes,
              created_at: r.visit_date,
            };
            const deptDoc = [r.department, r.doctor_name].filter(Boolean).join(" • ");
            return {
              key: `rev-${r.patient_id || idx}-${idx}`,
              name: r.patient_name || r.patient_id || "Patient",
              patientId: r.patient_id || "-",
              badgeType: "revisit",
              badgeLabel: "Re-visit",
              sub: `${r.patient_id || "-"} • ${r.age ? `${r.age} yrs` : "Age not added"} / ${r.gender || "-"} ${deptDoc ? `• ${deptDoc}` : ""}`,
              contact: r.phone || "Phone not added",
              patientObj: patObj,
            };
          });

          const fuItems: DisplayItem[] = followUpRecords.map((r, idx) => {
            const existing = patients.find((p) => p.patient_id === r.patient_id);
            const patObj: Patient = existing || {
              patient_id: r.patient_id || `FU-${idx}`,
              name: r.patient_name || "Patient",
              age: r.age,
              gender: r.gender,
              phone: r.phone,
              notes: r.notes,
              created_at: r.visit_date,
            };
            const deptDoc = [r.department, r.doctor_name].filter(Boolean).join(" • ");
            return {
              key: `fu-${r.patient_id || idx}-${idx}`,
              name: r.patient_name || r.patient_id || "Patient",
              patientId: r.patient_id || "-",
              badgeType: "followup",
              badgeLabel: "Follow-up",
              sub: `${r.patient_id || "-"} • ${r.age ? `${r.age} yrs` : "Age not added"} / ${r.gender || "-"} ${deptDoc ? `• ${deptDoc}` : ""}`,
              contact: r.phone || "Phone not added",
              patientObj: patObj,
            };
          });

          let items: DisplayItem[] = [];
          if (visitModalTab === "new") {
            items = newItems;
          } else if (visitModalTab === "revisits") {
            items = revItems;
          } else if (visitModalTab === "followups") {
            items = fuItems;
          } else {
            items = [...newItems, ...revItems];
            fuItems.forEach((fu) => {
              if (!items.some((it) => it.patientId === fu.patientId)) {
                items.push(fu);
              }
            });
          }

          if (items.length === 0) {
            return (
              <div className="hosp-empty-pop">
                <strong>No records found.</strong>
                <p>No {visitModalTab === "all" ? "registrations or visits" : visitModalTab === "new" ? "new patient registrations" : visitModalTab === "revisits" ? "re-visits" : "follow-up visits"} recorded for this selected date.</p>
                {visitModalTab === "new" && <Button onClick={() => go("add")}>Add Patient Registration</Button>}
                {visitModalTab === "revisits" && <Button onClick={() => go("readmit")}>Re-visit Patient</Button>}
              </div>
            );
          }

          return (
            <div className="hosp-patient-pop-list">
              {items.map((item) => (
                <div key={item.key} className="hosp-patient-pop-row">
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <strong>{item.name}</strong>
                      <span className={`hosp-visit-badge ${item.badgeType}`}>{item.badgeLabel}</span>
                    </div>
                    <p>{item.sub}</p>
                    <p>{item.contact}</p>
                  </div>
                  <Button variant="secondary" onClick={() => setViewPatient(item.patientObj)}>View</Button>
                </div>
              ))}
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={!!viewPatient}
        onClose={() => setViewPatient(null)}
        title={viewPatient ? patientDisplayName(viewPatient) : "Patient Details"}
        description={viewPatient?.patient_id}
        className="hosp-patient-detail-modal"
      >
        {viewPatient && (
          <div className="hosp-patient-detail-grid">
            {[
              ["UHID / Patient ID", viewPatient.patient_id],
              ["Age / Gender", patientAgeGender(viewPatient)],
              ["DOB", viewPatient.dob || "Not added"],
              ["Phone", viewPatient.phone || "Not added"],
              ["Address", viewPatient.address || "Not added"],
              ["Emergency Contact", viewPatient.emergency_contact || "Not added"],
              ["Registered At", viewPatient.created_at || "Not added"],
            ].map(([label, value]) => (
              <div key={label} className="hosp-patient-detail-item">
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
            <div className="hosp-patient-detail-actions">
              <Button variant="secondary" onClick={() => setViewPatient(null)}>Back</Button>
              <Button onClick={() => { setTodayPatientsOpen(false); setViewPatient(null); go("patients"); }}>Open Patient Module</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={bedOccupancyModalOpen}
        onClose={() => setBedOccupancyModalOpen(false)}
        title="Bed Occupancy & Ward Distribution"
        description={`Live hospital bed allocations • ${bedOccupied} of ${bedCapacity} beds occupied (${bedOccupancyRate}%)`}
        className="hosp-revenue-pop-modal"
      >
        <div className="hosp-revenue-pop-kpi">
          <div className="hosp-bed-kpi-box">
            <span>Total Capacity</span>
            <strong>{bedCapacity}</strong>
          </div>
          <div className="hosp-bed-kpi-box hosp-bed-kpi-navy">
            <span>Occupied Beds</span>
            <strong>{bedOccupied}</strong>
          </div>
          <div className="hosp-bed-kpi-box hosp-bed-kpi-ok">
            <span>Available / Free</span>
            <strong>{bedAvailable}</strong>
          </div>
          <div className="hosp-bed-kpi-box hosp-bed-kpi-warn">
            <span>Occupancy Rate</span>
            <strong>{bedOccupancyRate}%</strong>
          </div>
        </div>

        <div className="hosp-revenue-pop-table" style={{ maxHeight: "240px", overflowY: "auto" }}>
          <div className="hosp-revenue-pop-head" style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr" }}>
            <span>Ward / Unit</span>
            <span>Capacity</span>
            <span>Occupied</span>
            <span>Available</span>
          </div>
          {(hospitalSummary?.bed_ward_breakdown || []).map((row) => (
            <div key={row.ward} className="hosp-revenue-pop-row" style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr", padding: "8px 12px", borderBottom: "1px solid #f1f5f9" }}>
              <span style={{ fontWeight: 600, color: "#334155" }}>{row.ward}</span>
              <span>{row.capacity}</span>
              <span style={{ color: "#2563eb", fontWeight: 700 }}>{row.occupied}</span>
              <span style={{ color: "#16a34a", fontWeight: 700 }}>{row.available}</span>
            </div>
          ))}
          {(!hospitalSummary?.bed_ward_breakdown || hospitalSummary.bed_ward_breakdown.length === 0) && (
            <div style={{ padding: "16px 12px", textAlign: "center", color: "#94a3b8", fontSize: "12.5px" }}>
              No ward data configured yet.
            </div>
          )}
        </div>

        <div className="hosp-revenue-pop-actions" style={{ display: "flex", justifyContent: "space-between", marginTop: "14px" }}>
          <Button variant="ghost" onClick={() => setBedOccupancyModalOpen(false)}>Close</Button>
          <Button variant="primary" onClick={() => { setBedOccupancyModalOpen(false); go("bed-management"); }}>Open Bed Management</Button>
        </div>
      </Modal>

      {/* Pay Outstanding Dues Modal */}
      <Modal
        open={payDuesModalOpen}
        onClose={() => setPayDuesModalOpen(false)}
        title="💳 Pay Outstanding Amount"
        description={`Settle unpaid balances and clear hospital dues for ${currentDateLabel}`}
        className="ui-modal-wide hosp-dues-modal"
      >
        {paymentSuccessReceipt ? (
          <div>
            <div className="hosp-dues-receipt-card">
              <span style={{ fontSize: "2rem", display: "block", marginBottom: "6px" }}>✅</span>
              <h4>Payment Settled Successfully!</h4>
              <p style={{ margin: "4px 0", color: "#166534", fontSize: "0.9rem" }}>
                Receipt <strong>{paymentSuccessReceipt.receipt_no}</strong> for{" "}
                <strong>{formatAmount(paymentSuccessReceipt.total_amount)}</strong> has been recorded.
              </p>
              <p style={{ margin: "2px 0", color: "#475569", fontSize: "0.78rem" }}>
                Mode: <strong>{paymentSuccessReceipt.payment_mode}</strong> · Date: {paymentSuccessReceipt.date}
              </p>
            </div>

            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px", marginBottom: "14px" }}>
              <div style={{ fontSize: "0.8rem", fontWeight: 700, color: "#334155", marginBottom: "8px" }}>
                Settled Bills & Invoices:
              </div>
              <div style={{ display: "grid", gap: "6px" }}>
                {paymentSuccessReceipt.settled_bills?.map((sb: any, idx: number) => (
                  <div key={idx} style={{ display: "flex", justifyContent: "space-between", fontSize: "0.82rem", padding: "4px 0", borderBottom: "1px dashed #e2e8f0" }}>
                    <span>{sb.invoice_no} ({sb.module || "General"}) · {sb.patient_name || "Patient"}</span>
                    <strong style={{ color: "#16a34a" }}>{formatAmount(sb.amount)}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "16px" }}>
              <Button variant="secondary" onClick={() => printDuesReceipt(paymentSuccessReceipt)}>
                🖨️ Print Receipt
              </Button>
              <Button onClick={() => setPayDuesModalOpen(false)}>
                Done / Close
              </Button>
            </div>
          </div>
        ) : (
          <div>
            {/* KPI Summary Bar */}
            <div className="hosp-dues-summary-bar">
              <div className="hosp-dues-summary-item">
                <span className="hosp-dues-summary-label">Total Outstanding</span>
                <span className="hosp-dues-summary-value" style={{ color: "#dc2626" }}>
                  {formatAmount(dueRevenue)}
                </span>
              </div>
              <div className="hosp-dues-summary-item">
                <span className="hosp-dues-summary-label">Amount To Pay</span>
                <span className="hosp-dues-summary-value" style={{ color: "#0284c7" }}>
                  {formatAmount(parseFloat(payAmount) || 0)}
                </span>
              </div>
              <div className="hosp-dues-summary-item">
                <span className="hosp-dues-summary-label">Remaining Balance</span>
                <span className="hosp-dues-summary-value" style={{ color: "#16a34a" }}>
                  {formatAmount(Math.max(dueRevenue - (parseFloat(payAmount) || 0), 0))}
                </span>
              </div>
            </div>

            {/* Pending Invoices / Bills list */}
            <div style={{ marginBottom: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                <span style={{ fontWeight: 700, fontSize: "0.86rem", color: "#0f172a" }}>
                  Unpaid Bills / Pending Invoices ({pendingBills.length})
                  <span style={{ display: "block", fontWeight: 500, fontSize: "0.72rem", color: "#64748b" }}>
                    {lockedPatientId ? `Paying for ${lockedPatientId}. Invoices of other patients are disabled until you clear the selection.` : "Select invoices of one patient (same UHID) to pay together."}
                  </span>
                </span>
                {lockedPatientId && (
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    style={{ background: "none", border: "none", color: "#0284c7", fontSize: "0.78rem", fontWeight: 700, cursor: "pointer" }}
                  >
                    {patientBills.every((b) => selectedBillIds[b.id]) ? "Deselect All" : `Select all of ${lockedPatientId}`}
                  </button>
                )}
              </div>

              {loadingPendingBills ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "0.85rem" }}>
                  Loading pending invoices...
                </div>
              ) : pendingBills.length === 0 ? (
                <div style={{ padding: "18px", textAlign: "center", background: "#f8fafc", borderRadius: "8px", border: "1px dashed #cbd5e1" }}>
                  <p style={{ margin: "0 0 4px", fontWeight: 600, color: "#334155" }}>No individual invoices found</p>
                  <p style={{ margin: 0, fontSize: "0.78rem", color: "#64748b" }}>
                    You can record a direct settlement for the outstanding balance of {formatAmount(dueRevenue)}.
                  </p>
                </div>
              ) : (
                <div className="hosp-dues-bills-container">
                  {pendingBills.map((bill) => {
                    const isSelected = !!selectedBillIds[bill.id];
                    const otherPatient = !!lockedKey && uhidKey(bill) !== lockedKey;
                    return (
                      <div
                        key={bill.id}
                        className={`hosp-dues-bill-item ${isSelected ? "selected" : ""}`}
                        onClick={() => toggleSelectBill(bill.id)}
                        style={otherPatient ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                        title={otherPatient ? `Different patient (${uhidLabel(bill)}); clear the current selection to choose it` : undefined}
                      >
                        <div className="hosp-dues-bill-left">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={otherPatient}
                            onChange={() => {}}
                            style={{ cursor: otherPatient ? "not-allowed" : "pointer", width: "16px", height: "16px", accentColor: "#0284c7" }}
                          />
                          <div className="hosp-dues-bill-info">
                            <h4>
                              <span>{bill.invoice_no}</span>
                              <span style={{ fontSize: "0.7rem", padding: "1px 6px", borderRadius: "4px", background: "#e0f2fe", color: "#0369a1", fontWeight: 600 }}>
                                {bill.module}
                              </span>
                            </h4>
                            <p>
                              Patient: <strong>{bill.patient_name || "Walk-in"}</strong>
                              {" · "}UHID: <strong style={{ color: uhidKey(bill) === NO_UHID ? "#b45309" : "#0f172a" }}>{uhidLabel(bill)}</strong>
                              {bill.date ? ` · ${bill.date}` : ""}
                            </p>
                          </div>
                        </div>
                        <div className="hosp-dues-bill-amounts">
                          <div className="hosp-dues-bill-due">{formatAmount(bill.balance)}</div>
                          <div className="hosp-dues-bill-meta">
                            Billed: {formatAmount(bill.net_bill)} · Paid: {formatAmount(bill.applied)}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Payment Details Section */}
            <div className="hosp-dues-pay-section">
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "10px" }}>
                <div>
                  <label style={{ display: "block", fontSize: "0.78rem", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                    Amount To Pay (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "1rem",
                      fontWeight: 700,
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                    placeholder="Enter amount"
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "0.78rem", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                    Transaction Ref / Note
                  </label>
                  <input
                    type="text"
                    value={transactionRef}
                    onChange={(e) => setTransactionRef(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "0.85rem",
                      boxSizing: "border-box",
                    }}
                    placeholder={payMode === "Cash" ? "Cash drawer note (optional)" : "UPI UTR / Card Auth Code"}
                  />
                </div>
              </div>

              {/* Payment Mode Selector */}
              <div>
                <label style={{ display: "block", fontSize: "0.78rem", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                  Select Payment Tender / Mode
                </label>
                <div className="hosp-dues-mode-grid">
                  {[
                    { mode: "UPI", icon: "📱", label: "UPI / QR" },
                    { mode: "Cash", icon: "💵", label: "Cash Desk" },
                    { mode: "Card", icon: "💳", label: "Debit/Credit" },
                    { mode: "Bank Transfer", icon: "🏦", label: "Bank/NEFT" },
                  ].map((m) => (
                    <button
                      key={m.mode}
                      type="button"
                      className={`hosp-dues-mode-btn ${payMode === m.mode ? "active" : ""}`}
                      onClick={() => setPayMode(m.mode)}
                    >
                      <span style={{ fontSize: "1.1rem" }}>{m.icon}</span>
                      <span>{m.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Modal Actions */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "14px" }}>
              <Button
                variant="ghost"
                onClick={() => {
                  setPayDuesModalOpen(false);
                  const firstPid = String(pendingBills.find((b) => selectedBillIds[b.id])?.patient_id || "").trim();
                  if (firstPid) localStorage.setItem("selected_billing_patient", firstPid);
                  go("billing-patient-bills");
                }}
                title="Open in full cashier terminal"
              >
                Go to Patient Bills ›
              </Button>

              <div style={{ display: "flex", gap: "8px" }}>
                <Button variant="secondary" onClick={() => setPayDuesModalOpen(false)}>
                  Cancel
                </Button>
                <Button
                  onClick={handleExecutePayment}
                  disabled={processingPayment || parseFloat(payAmount) <= 0}
                  style={{ background: "#16a34a", color: "#ffffff", fontWeight: 700 }}
                >
                  {processingPayment
                    ? "Recording Payment..."
                    : `Pay ${formatAmount(parseFloat(payAmount) || 0)} Now`}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {analyticsLoading ? <p className="muted" style={{ marginTop: "0.5rem" }}>Refreshing analytics…</p> : null}
    </section>
  );
}
