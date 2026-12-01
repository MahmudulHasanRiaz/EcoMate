"use client";

import { useState, useEffect, useCallback } from "react";
import { EcoMateLoader } from '@/components/EcoMateLoader';
import {
  RefreshCcw,
  User,
  Wallet,
  Receipt,
  TrendingUp,
  ArrowDownCircle,
  CalendarOff,
  CalendarDays,
  CalendarCheck,
  ChevronDown,
  Send,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import {
  getHrProfile,
  getHrSalary,
  getHrPayslips,
  getHrPayslipPayments,
  getHrCommissions,
  getHrEarnings,
  getHrDeductions,
  getHrSchedule,
  getHrLeaveTypes,
  getHrLeaveRequests,
  getHrMyLeaveBalances,
  createHrLeaveRequest,
  cancelHrLeaveRequest,
  getHrMyAttendance,
  getHrMyAttendanceToday,
  hrMyCheckIn,
  hrMyBreakStart,
  hrMyBreakEnd,
  hrMyCheckOut,
  dhakaToday,
  type HrProfile,
  type SalaryStructure,
  type Payslip,
  type PayrollPayment,
  type CommissionEarning,
  type EmployeeEarning,
  type EmployeeDeduction,
  type LeaveType,
  type LeaveRequest,
  type LeaveBalance,
  type HrDayState,
  type HrAttendanceDay,
} from "@/lib/api/hr";

type TabKey =
  | "profile"
  | "salary"
  | "payslips"
  | "commission"
  | "earnings"
  | "deductions"
  | "leave"
  | "schedule"
  | "attendance";

const SESSION_EXPIRED_MESSAGE =
  "Your session has expired. Please sign in again.";

const isSessionExpiredErr = (err: unknown) =>
  (err as any)?.response?.status === 401;

/* G-21: any /hr/my call returning 401 (after the client's refresh attempt
   failed) is surfaced as ONE friendly inline message in the pill area. */
let sessionExpiredHandler: (() => void) | null = null;
export function subscribeHrSessionExpired(cb: (() => void) | null) {
  sessionExpiredHandler = cb;
}
function notifyHrSessionExpired() {
  sessionExpiredHandler?.();
}

const TABS: { key: TabKey; label: string; icon: React.ReactNode }[] = [
  { key: "profile", label: "Profile", icon: <User size={16} /> },
  { key: "salary", label: "Salary", icon: <Wallet size={16} /> },
  { key: "payslips", label: "Payslips", icon: <Receipt size={16} /> },
  { key: "commission", label: "Commission", icon: <TrendingUp size={16} /> },
  { key: "earnings", label: "Earnings", icon: <TrendingUp size={16} /> },
  { key: "deductions", label: "Deductions", icon: <ArrowDownCircle size={16} /> },
  { key: "leave", label: "Leave", icon: <CalendarOff size={16} /> },
  { key: "schedule", label: "Schedule", icon: <CalendarDays size={16} /> },
  { key: "attendance", label: "Attendance", icon: <CalendarCheck size={16} /> },
];

function statusTone(s?: string) {
  const v = (s || "").toLowerCase();
  if (["paid", "approved", "active", "completed", "confirmed"].includes(v))
    return "bg-green-100 text-green-700";
  if (
    ["rejected", "cancelled", "canceled", "unpaid", "failed", "inactive"].includes(
      v,
    )
  )
    return "bg-red-100 text-red-700";
  return "bg-amber-100 text-amber-700";
}

function StatusBadge({ value }: { value?: string }) {
  if (!value) return null;
  return (
    <span
      className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ${statusTone(
        value,
      )}`}
    >
      {value}
    </span>
  );
}

function Spinner() {
  return (
    <div className="flex justify-center py-12">
      <EcoMateLoader size="lg" />
    </div>
  );
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="text-center py-12 text-gray-400">
      <p>{message}</p>
    </div>
  );
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="text-center py-12">
      <p className="text-sm text-gray-500">{message}</p>
      <button
        onClick={onRetry}
        className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-brand-blue border border-brand-blue/30 rounded-lg px-4 py-2 hover:bg-brand-blue/5 transition-colors"
      >
        <RefreshCcw size={14} /> Retry
      </button>
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 md:p-8">
      {children}
    </div>
  );
}

function fmtDate(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/* Attendance day dates are stored as Dhaka-calendar UTC midnights — display them in the Dhaka timezone. */
function fmtDhakaDate(d?: string | null) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Dhaka",
  });
}

/* ---------------- Profile ---------------- */
function ProfileTab() {
  const { config } = useStorefrontConfig();
  const [data, setData] = useState<HrProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrProfile()
      .then(setData)
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setData(null);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">My Profile</h3>
        <ErrorState message="Could not load your profile." onRetry={load} />
      </Card>
    );
  if (!data) return <EmptyState message="Profile not available" />;

  const rows: { label: string; value: string }[] = [
    { label: "Name", value: data.betterAuthUser?.name || "—" },
    { label: "Employee ID", value: data.employeeId || "—" },
    { label: "Email", value: data.betterAuthUser?.email || "—" },
    { label: "Department", value: data.department?.name || "—" },
    { label: "Designation", value: data.designation?.name || "—" },
    {
      label: "Manager",
      value: data.reportingTo?.betterAuthUser?.name
        ? `${data.reportingTo.betterAuthUser.name} (${
            data.reportingTo.employeeId || "—"
          })`
        : "—",
    },
    {
      label: "Salary",
      value:
        typeof data.salary === "number"
          ? `${config.currency.symbol}${data.salary.toLocaleString()}`
          : "—",
    },
  ];

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Profile</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {rows.map((r) => (
          <div
            key={r.label}
            className="flex justify-between items-center p-4 rounded-xl bg-gray-50"
          >
            <span className="text-xs font-semibold text-gray-500">
              {r.label}
            </span>
            <span className="text-sm font-medium text-gray-800 text-right">
              {r.value}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ---------------- Salary ---------------- */
function SalaryTab() {
  const { config } = useStorefrontConfig();
  const [data, setData] = useState<SalaryStructure | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrSalary()
      .then(setData)
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        if (err?.response?.status === 404) setNotFound(true);
        else setError(true);
        setData(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">Salary</h3>
        <ErrorState message="Could not load your salary structure." onRetry={load} />
      </Card>
    );
  if (notFound || !data)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">Salary</h3>
        <EmptyState message="No active salary structure" />
      </Card>
    );

  const sym = config.currency.symbol;
  const earnings = [
    { label: "Basic Salary", value: data.basicSalary },
    { label: "House Allowance", value: data.houseAllowance },
    { label: "Medical Allowance", value: data.medicalAllowance },
    { label: "Transport Allowance", value: data.transportAllowance },
    { label: "Other Allowance", value: data.otherAllowance },
  ];
  const deductions = [
    { label: "Tax Deduction", value: data.taxDeduction },
    { label: "Insurance Deduction", value: data.insuranceDeduction },
    { label: "Other Deduction", value: data.otherDeduction },
  ];

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">Salary Structure</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div>
          <h4 className="text-sm font-bold text-gray-600 mb-3">Earnings</h4>
          <div className="space-y-2">
            {earnings.map((e) => (
              <div
                key={e.label}
                className="flex justify-between items-center p-3 rounded-xl bg-green-50"
              >
                <span className="text-sm text-gray-600">{e.label}</span>
                <span className="text-sm font-semibold text-gray-800 tabular-nums">
                  {sym}
                  {Number(e.value || 0).toLocaleString()}
                </span>
              </div>
            ))}
            <div className="flex justify-between items-center p-3 rounded-xl bg-green-100 font-bold">
              <span className="text-sm">Total Earnings</span>
              <span className="tabular-nums">
                {sym}
                {Number(data.totalEarnings || 0).toLocaleString()}
              </span>
            </div>
          </div>
        </div>
        <div>
          <h4 className="text-sm font-bold text-gray-600 mb-3">Deductions</h4>
          <div className="space-y-2">
            {deductions.map((d) => (
              <div
                key={d.label}
                className="flex justify-between items-center p-3 rounded-xl bg-red-50"
              >
                <span className="text-sm text-gray-600">{d.label}</span>
                <span className="text-sm font-semibold text-gray-800 tabular-nums">
                  {sym}
                  {Number(d.value || 0).toLocaleString()}
                </span>
              </div>
            ))}
            <div className="flex justify-between items-center p-3 rounded-xl bg-red-100 font-bold">
              <span className="text-sm">Total Deductions</span>
              <span className="tabular-nums">
                {sym}
                {Number(data.totalDeductions || 0).toLocaleString()}
              </span>
            </div>
          </div>
        </div>
      </div>
      <div className="mt-6 flex justify-between items-center p-4 rounded-xl bg-brand-blue/10 border border-brand-blue/20">
        <span className="text-sm font-bold text-gray-700">Net Salary</span>
        <span className="text-lg font-bold text-brand-blue tabular-nums">
          {sym}
          {Number(data.netSalary || 0).toLocaleString()}
        </span>
      </div>
    </Card>
  );
}

/* ---------------- Payslips ---------------- */
function PayslipsTab() {
  const { config } = useStorefrontConfig();
  const [items, setItems] = useState<Payslip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [payments, setPayments] = useState<Record<string, PayrollPayment[]>>({});
  const [paymentsFailed, setPaymentsFailed] = useState<Record<string, boolean>>({});
  const [loadingPayments, setLoadingPayments] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrPayslips(1, 50)
      .then((res) => setItems(res.data || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setItems([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const toggle = async (id: string) => {
    if (expanded === id) {
      setExpanded(null);
      return;
    }
    setExpanded(id);
    if (!payments[id]) {
      retryPayments(id);
    }
  };

  const retryPayments = async (id: string) => {
    setPaymentsFailed((f) => (f[id] ? { ...f, [id]: false } : f));
    setLoadingPayments(id);
    try {
      const res = await getHrPayslipPayments(id);
      setPayments((p) => ({ ...p, [id]: res || [] }));
    } catch (err: any) {
      if (isSessionExpiredErr(err)) notifyHrSessionExpired();
      setPayments((p) => ({ ...p, [id]: [] }));
      setPaymentsFailed((f) => ({ ...f, [id]: true }));
    } finally {
      setLoadingPayments(null);
    }
  };

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">Payslips</h3>
        <ErrorState message="Could not load your payslips." onRetry={load} />
      </Card>
    );
  if (items.length === 0)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">Payslips</h3>
        <EmptyState message="No payslips found" />
      </Card>
    );

  const sym = config.currency.symbol;

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">Payslips</h3>
      <div className="space-y-3">
        {items.map((p) => (
          <div key={p.id} className="rounded-xl border border-gray-100">
            <button
              onClick={() => toggle(p.id)}
              className="w-full flex items-center justify-between p-4 text-left"
            >
              <div>
                <p className="font-semibold text-gray-800 text-sm">
                  {p.periodKey}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  {fmtDate(p.periodStart)} – {fmtDate(p.periodEnd)}
                </p>
                <p className="text-xs text-gray-500 mt-1 tabular-nums">
                  Net: {sym}
                  {Number(p.netPay || 0).toLocaleString()}
                  {p.paidAt ? ` · Paid ${fmtDate(p.paidAt)}` : ""}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <StatusBadge value={p.status} />
                <ChevronDown
                  size={16}
                  className={`text-gray-400 transition-transform ${
                    expanded === p.id ? "rotate-180" : ""
                  }`}
                />
              </div>
            </button>
            {expanded === p.id && (
              <div className="px-4 pb-4">
                {loadingPayments === p.id ? (
                  <Spinner />
                ) : paymentsFailed[p.id] ? (
                  <div className="flex flex-col items-center gap-2 py-3">
                    <p className="text-xs text-gray-400">
                      Could not load payments.
                    </p>
                    <button
                      onClick={() => retryPayments(p.id)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-brand-blue"
                    >
                      <RefreshCcw size={13} /> Retry
                    </button>
                  </div>
                ) : (payments[p.id] || []).length === 0 ? (
                  <p className="text-xs text-gray-400 py-2">
                    No payments recorded
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-xs text-gray-500">
                          <th className="py-2 pr-4 font-semibold">Date</th>
                          <th className="py-2 pr-4 font-semibold">Method</th>
                          <th className="py-2 pr-4 font-semibold">Reference</th>
                          <th className="py-2 pr-4 font-semibold text-right">
                            Amount
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {(payments[p.id] || []).map((pay) => (
                          <tr key={pay.id} className="border-t border-gray-50">
                            <td className="py-2 pr-4 text-gray-600">
                              {fmtDate(pay.paidAt)}
                            </td>
                            <td className="py-2 pr-4 text-gray-600">
                              {pay.method || "—"}
                            </td>
                            <td className="py-2 pr-4 text-gray-600">
                              {pay.referenceNo || "—"}
                            </td>
                            <td className="py-2 pr-4 text-right font-semibold tabular-nums">
                              {sym}
                              {Number(pay.amount || 0).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ---------------- Commission ---------------- */
function CommissionTab() {
  const { config } = useStorefrontConfig();
  const [items, setItems] = useState<CommissionEarning[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrCommissions(1, 50)
      .then((res) => setItems(res.data || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setItems([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">My Commissions</h3>
        <ErrorState message="Could not load your commissions." onRetry={load} />
      </Card>
    );

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Commissions</h3>
      {items.length === 0 ? (
        <EmptyState message="No commission earnings found" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-2 pr-4 font-semibold">Order</th>
                <th className="py-2 pr-4 font-semibold">Date</th>
                <th className="py-2 pr-4 font-semibold text-right">Amount</th>
                <th className="py-2 pr-4 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id} className="border-t border-gray-50">
                  <td className="py-3 pr-4 text-gray-700">
                    {c.order?.displayId || c.orderId}
                  </td>
                  <td className="py-3 pr-4 text-gray-500">
                    {fmtDate(c.createdAt)}
                  </td>
                  <td className="py-3 pr-4 text-right font-semibold tabular-nums">
                    {config.currency.symbol}
                    {Number(c.amount || 0).toLocaleString()}
                  </td>
                  <td className="py-3 pr-4">
                    <StatusBadge value={c.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ---------------- Earnings ---------------- */
function EarningsTab() {
  const { config } = useStorefrontConfig();
  const [items, setItems] = useState<EmployeeEarning[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrEarnings(1, 50)
      .then((res) => setItems(res.data || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setItems([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">My Earnings</h3>
        <ErrorState message="Could not load your earnings." onRetry={load} />
      </Card>
    );

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Earnings</h3>
      {items.length === 0 ? (
        <EmptyState message="No earnings found" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-2 pr-4 font-semibold">Type</th>
                <th className="py-2 pr-4 font-semibold text-right">Amount</th>
                <th className="py-2 pr-4 font-semibold">Reason</th>
                <th className="py-2 pr-4 font-semibold">Period</th>
                <th className="py-2 pr-4 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id} className="border-t border-gray-50">
                  <td className="py-3 pr-4 text-gray-700">{e.type}</td>
                  <td className="py-3 pr-4 text-right font-semibold tabular-nums">
                    {config.currency.symbol}
                    {Number(e.amount || 0).toLocaleString()}
                  </td>
                  <td className="py-3 pr-4 text-gray-500">{e.reason || "—"}</td>
                  <td className="py-3 pr-4 text-gray-500">
                    {fmtDate(e.applicableFrom)} – {fmtDate(e.applicableTo)}
                  </td>
                  <td className="py-3 pr-4">
                    <StatusBadge value={e.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ---------------- Deductions ---------------- */
function DeductionsTab() {
  const { config } = useStorefrontConfig();
  const [items, setItems] = useState<EmployeeDeduction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrDeductions(1, 50)
      .then((res) => setItems(res.data || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setItems([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;
  if (error)
    return (
      <Card>
        <h3 className="text-xl font-bold text-gray-800 mb-6">My Deductions</h3>
        <ErrorState message="Could not load your deductions." onRetry={load} />
      </Card>
    );

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Deductions</h3>
      {items.length === 0 ? (
        <EmptyState message="No deductions found" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-2 pr-4 font-semibold">Type</th>
                <th className="py-2 pr-4 font-semibold text-right">Amount</th>
                <th className="py-2 pr-4 font-semibold">Reason</th>
                <th className="py-2 pr-4 font-semibold">Period</th>
                <th className="py-2 pr-4 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => (
                <tr key={d.id} className="border-t border-gray-50">
                  <td className="py-3 pr-4 text-gray-700">{d.type}</td>
                  <td className="py-3 pr-4 text-right font-semibold tabular-nums">
                    {config.currency.symbol}
                    {Number(d.amount || 0).toLocaleString()}
                  </td>
                  <td className="py-3 pr-4 text-gray-500">{d.reason || "—"}</td>
                  <td className="py-3 pr-4 text-gray-500">
                    {fmtDate(d.applicableFrom)} – {fmtDate(d.applicableTo)}
                  </td>
                  <td className="py-3 pr-4">
                    <StatusBadge value={d.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ---------------- Leave ---------------- */
function LeaveBalanceCard() {
  const [balances, setBalances] = useState<LeaveBalance[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrMyLeaveBalances()
      .then(setBalances)
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setBalances([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <Card>
      <h4 className="text-sm font-bold text-gray-700 mb-4">Leave Balance</h4>
      {loading ? (
        <Spinner />
      ) : error ? (
        <ErrorState message="Could not load your leave balances." onRetry={load} />
      ) : !balances || balances.length === 0 ? (
        <EmptyState message="No leave balances available" />
      ) : (
        <div className="space-y-2">
          {balances.map((b) => (
            <div
              key={b.typeId || b.typeName}
              className="flex items-center justify-between p-3 rounded-xl bg-gray-50"
            >
              <div>
                <p className="text-sm font-semibold text-gray-800">
                  {b.typeName}
                </p>
                <p className="text-xs text-gray-500">
                  Total <b className="text-gray-700">{b.entitlement}</b> · Used{" "}
                  <b className="text-gray-700">{b.used}</b>
                </p>
              </div>
              <span
                className={`text-lg font-bold tabular-nums ${
                  b.remaining > 0 ? "text-brand-blue" : "text-amber-500"
                }`}
              >
                {b.remaining}
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

const FALLBACK_LEAVE_TYPES: LeaveType[] = [
  { id: "", name: "Casual Leave", code: "casual", daysPerYear: 0, isPaid: true, isActive: true },
  { id: "", name: "Sick Leave", code: "sick", daysPerYear: 0, isPaid: true, isActive: true },
  { id: "", name: "Annual Leave", code: "annual", daysPerYear: 0, isPaid: true, isActive: true },
];

function LeaveTab() {
  const [requests, setRequests] = useState<LeaveRequest[]>([]);
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [loading, setLoading] = useState(true);
  const [requestsError, setRequestsError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [typeId, setTypeId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState("");

  const loadRequests = useCallback(() => {
    setLoading(true);
    setRequestsError(false);
    getHrLeaveRequests(1, 50)
      .then((res) => setRequests(res.data || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setRequests([]);
        setRequestsError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadRequests();
    getHrLeaveTypes()
      .then((t) => {
        if (t && t.length) {
          setTypes(t);
          setTypeId(t[0].id);
        } else {
          setTypes(FALLBACK_LEAVE_TYPES);
        }
      })
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setTypes(FALLBACK_LEAVE_TYPES);
      });
  }, [loadRequests]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    if (!typeId) return setFormError("Please select a leave type");
    if (!startDate || !endDate) return setFormError("Please select dates");
    if (new Date(endDate) < new Date(startDate))
      return setFormError("End date must be on or after start date");
    setSubmitting(true);
    try {
      await createHrLeaveRequest({ typeId, startDate, endDate, reason });
      toast.success("Leave request submitted");
      setReason("");
      setStartDate("");
      setEndDate("");
      if (types[0]?.id) setTypeId(types[0].id);
      loadRequests();
    } catch (err: any) {
      if (isSessionExpiredErr(err)) notifyHrSessionExpired();
      toast.error(err?.response?.data?.message || "Failed to submit request");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      await cancelHrLeaveRequest(id);
      toast.success("Leave request cancelled");
      loadRequests();
    } catch (err: any) {
      if (isSessionExpiredErr(err)) notifyHrSessionExpired();
      toast.error(err?.response?.data?.message || "Failed to cancel request");
    }
  };

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Leave Requests</h3>

      <div className="mb-8">
        <LeaveBalanceCard />
      </div>

      <form
        onSubmit={handleSubmit}
        className="mb-8 p-4 rounded-xl bg-gray-50 space-y-4"
      >
        <h4 className="text-sm font-bold text-gray-700">Apply for Leave</h4>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-gray-600 ml-1">
              Leave Type
            </label>
            <select
              value={typeId}
              aria-label="Leave Type"
              onChange={(e) => setTypeId(e.target.value)}
              className="w-full h-11 px-4 bg-white border border-gray-200 rounded-xl outline-none focus:border-brand-blue text-sm"
            >
              {types.map((t) => (
                <option key={t.id || t.code} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-gray-600 ml-1">
              Reason
            </label>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full h-11 px-4 bg-white border border-gray-200 rounded-xl outline-none focus:border-brand-blue text-sm"
              placeholder="Reason for leave"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-gray-600 ml-1">
              Start Date
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full h-11 px-4 bg-white border border-gray-200 rounded-xl outline-none focus:border-brand-blue text-sm"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-gray-600 ml-1">
              End Date
            </label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full h-11 px-4 bg-white border border-gray-200 rounded-xl outline-none focus:border-brand-blue text-sm"
            />
          </div>
        </div>
        {formError && (
          <div className="text-red-500 text-xs font-medium bg-red-50 p-3 rounded-xl">
            {formError}
          </div>
        )}
        <button
          type="submit"
          disabled={submitting}
          className="bg-brand-blue hover:bg-brand-blue/90 text-white px-6 h-10 rounded-xl text-sm font-bold transition-all shadow-sm active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed flex items-center gap-2"
        >
          {submitting ? (
            <EcoMateLoader size="sm" tone="current" />
          ) : (
            <Send size={16} />
          )}
          Submit Request
        </button>
      </form>

      {loading ? (
        <Spinner />
      ) : requestsError ? (
        <ErrorState message="Could not load your leave requests." onRetry={loadRequests} />
      ) : requests.length === 0 ? (
        <EmptyState message="No leave requests found" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500">
                <th className="py-2 pr-4 font-semibold">Type</th>
                <th className="py-2 pr-4 font-semibold">Range</th>
                <th className="py-2 pr-4 font-semibold">Days</th>
                <th className="py-2 pr-4 font-semibold">Status</th>
                <th className="py-2 pr-4 font-semibold"></th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id} className="border-t border-gray-50">
                  <td className="py-3 pr-4 text-gray-700">{r.type?.name}</td>
                  <td className="py-3 pr-4 text-gray-500">
                    {fmtDate(r.startDate)} – {fmtDate(r.endDate)}
                  </td>
                  <td className="py-3 pr-4 text-gray-500 tabular-nums">
                    {r.days}
                  </td>
                  <td className="py-3 pr-4">
                    <StatusBadge value={r.status} />
                  </td>
                  <td className="py-3 pr-4 text-right">
                    {(r.status === "pending" || r.status === "approved") && (
                      <button
                        onClick={() => handleCancel(r.id)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 hover:text-red-700"
                      >
                        <X size={14} /> Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ---------------- Schedule ---------------- */
function ScheduleTab() {
  const [days, setDays] = useState<number[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    getHrSchedule()
      .then((res) => setDays(res.days || []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setDays([]);
        setError(true);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <Spinner />;

  const NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Weekly Schedule</h3>
      {error ? (
        <ErrorState message="Could not load your weekly schedule." onRetry={load} />
      ) : !days || days.length === 0 ? (
        <EmptyState message="No weekly off days configured" />
      ) : (
        <div className="flex flex-wrap gap-2">
          {days.map((d) => (
            <span
              key={d}
              className="px-4 py-2 rounded-xl bg-brand-blue/10 text-brand-blue font-semibold text-sm"
            >
              {NAMES[d] ?? `Day ${d}`}
            </span>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ---------------- Attendance ---------------- */
const ATTENDANCE_LABELS: Record<string, string> = {
  PRESENT: "Present",
  ABSENT: "Absent",
  LATE: "Late",
  HALF_DAY: "Half Day",
  ON_LEAVE: "On Leave",
  WEEKLY_OFF: "Weekly Off",
};

const ATTENDANCE_TONE: Record<string, string> = {
  PRESENT: "bg-green-100 text-green-700",
  ABSENT: "bg-red-100 text-red-700",
  LATE: "bg-amber-100 text-amber-700",
  HALF_DAY: "bg-blue-100 text-blue-700",
  ON_LEAVE: "bg-violet-100 text-violet-700",
  WEEKLY_OFF: "bg-gray-100 text-gray-600",
};

function AttendanceStatusBadge({ value }: { value?: string }) {
  if (!value) return null;
  const key = value.toUpperCase();
  return (
    <span
      className={`inline-block text-[11px] font-semibold px-2.5 py-1 rounded-full ${
        ATTENDANCE_TONE[key] || statusTone(value)
      }`}
    >
      {ATTENDANCE_LABELS[key] || value}
    </span>
  );
}

function fmtTime(iso?: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function fmtDuration(minutes?: number | null) {
  if (minutes === null || minutes === undefined || Number.isNaN(Number(minutes)))
    return "—";
  const m = Math.max(0, Math.round(Number(minutes)));
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return h === 0 ? `${rest}m` : `${h}h ${rest}m`;
}

function serverError(err: any, fallback: string) {
  const m = err?.response?.data?.message;
  if (Array.isArray(m)) return m.join(", ");
  if (typeof m === "string" && m.trim()) return m;
  return fallback;
}

function methodLabel(m?: string | null) {
  if (m === "MACHINE") return "Machine";
  if (m === "NONE") return "Disabled";
  return "App";
}

function AttendanceTab() {
  const [dayState, setDayState] = useState<HrDayState | null>(null);
  const [todayLoading, setTodayLoading] = useState(true);
  const [todayError, setTodayError] = useState(false);
  const [items, setItems] = useState<HrAttendanceDay[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);

  const load = useCallback(() => {
    setTodayLoading(true);
    setTodayError(false);
    getHrMyAttendanceToday()
      .then(setDayState)
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setDayState(null);
        setTodayError(true);
      })
      .finally(() => setTodayLoading(false));

    setListLoading(true);
    setListError(false);
    getHrMyAttendance()
      .then((res) => setItems(Array.isArray(res) ? res : []))
      .catch((err) => {
        if (isSessionExpiredErr(err)) notifyHrSessionExpired();
        setItems([]);
        setListError(true);
      })
      .finally(() => setListLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (action: () => Promise<unknown>, successMsg: string) => {
    setActionLoading(true);
    try {
      await action();
      toast.success(successMsg);
      load();
    } catch (err: any) {
      if (isSessionExpiredErr(err)) notifyHrSessionExpired();
      toast.error(serverError(err, "Could not complete the action"));
    } finally {
      setActionLoading(false);
    }
  };

  if (todayLoading && !dayState) return <Spinner />;

  const state = dayState?.state ?? "none";
  const worked = dayState?.workedMinutes ?? 0;
  const broken = dayState?.breakMinutes ?? 0;

  return (
    <Card>
      <h3 className="text-xl font-bold text-gray-800 mb-6">My Attendance</h3>

      {todayError ? (
        <ErrorState message="Could not load your attendance." onRetry={load} />
      ) : (
        <>
          <div className="mb-6 rounded-2xl border border-brand-blue/20 bg-brand-blue/5 p-5">
            {state === "working" && (
              <>
                <p className="text-sm font-bold text-brand-blue">
                  Working since {fmtTime(dayState?.checkInAt)}
                </p>
                <p className="mt-1 text-xs text-gray-500">
                  Worked {fmtDuration(worked)} · Break {fmtDuration(broken)}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    onClick={() => run(hrMyBreakStart, "Break started")}
                    disabled={actionLoading}
                    className="inline-flex items-center gap-1.5 bg-brand-blue hover:bg-brand-blue/90 text-white px-5 h-10 rounded-xl text-sm font-bold transition-all shadow-sm active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {actionLoading && <EcoMateLoader size="sm" tone="current" />}
                    Start Break
                  </button>
                  <button
                    onClick={() => run(hrMyCheckOut, "Checked out")}
                    disabled={actionLoading}
                    className="inline-flex items-center gap-1.5 border border-brand-blue/40 text-brand-blue px-5 h-10 rounded-xl text-sm font-bold transition-all active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {actionLoading && <EcoMateLoader size="sm" tone="current" />}
                    Check Out
                  </button>
                </div>
              </>
            )}
            {state === "on_break" && (
              <>
                <p className="text-sm font-bold text-brand-blue">
                  On Break since {fmtTime(dayState?.checkInAt)}
                </p>
                <p className="mt-1 text-xs text-gray-500">
                  Worked {fmtDuration(worked)} · Break so far {fmtDuration(broken)}
                </p>
                <div className="mt-4">
                  <button
                    onClick={() => run(hrMyBreakEnd, "Break ended")}
                    disabled={actionLoading}
                    className="inline-flex items-center gap-1.5 bg-brand-blue hover:bg-brand-blue/90 text-white px-5 h-10 rounded-xl text-sm font-bold transition-all shadow-sm active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {actionLoading && <EcoMateLoader size="sm" tone="current" />}
                    End Break
                  </button>
                </div>
              </>
            )}
            {state === "checked_out" && (
              <>
                <p className="text-sm font-bold text-brand-blue">Checked Out</p>
                <p className="mt-1 text-xs text-gray-500">
                  In {fmtTime(dayState?.checkInAt)} · Out {fmtTime(dayState?.checkOutAt)} ·
                  Worked {fmtDuration(worked)} · Break {fmtDuration(broken)}
                </p>
                <div className="mt-3">
                  <AttendanceStatusBadge
                    value={items.find((d) => d.date?.slice?.(0, 10) === dhakaToday())?.status}
                  />
                </div>
              </>
            )}
            {(state === "none" || state === "before_work") && (
              <>
                <p className="text-sm font-bold text-brand-blue">Not Checked In Yet</p>
                <p className="mt-1 text-xs text-gray-500">
                  Your attendance day has not started. Check in when you arrive.
                </p>
                <div className="mt-4">
                  <button
                    onClick={() => run(hrMyCheckIn, "Checked in")}
                    disabled={actionLoading}
                    className="inline-flex items-center gap-1.5 bg-brand-blue hover:bg-brand-blue/90 text-white px-6 h-10 rounded-xl text-sm font-bold transition-all shadow-sm active:scale-95 disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {actionLoading && <EcoMateLoader size="sm" tone="current" />}
                    Check In
                  </button>
                </div>
              </>
            )}
          </div>

          {listLoading ? (
            <Spinner />
          ) : listError ? (
            <ErrorState message="Could not load your attendance history." onRetry={load} />
          ) : items.length === 0 ? (
            <EmptyState message="No attendance records found" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-gray-500">
                    <th className="py-2 pr-4 font-semibold">Date</th>
                    <th className="py-2 pr-4 font-semibold">Status</th>
                    <th className="py-2 pr-4 font-semibold text-right">Worked</th>
                    <th className="py-2 pr-4 font-semibold text-right">Shift</th>
                    <th className="py-2 pr-4 font-semibold text-right">OT</th>
                    <th className="py-2 pr-4 font-semibold text-right">Break</th>
                    <th className="py-2 pr-4 font-semibold">Method</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => (
                    <tr key={r.id} className="border-t border-gray-50">
                      <td className="py-3 pr-4 text-gray-700">{fmtDhakaDate(r.date)}</td>
                      <td className="py-3 pr-4">
                        <AttendanceStatusBadge value={r.status} />
                      </td>
                      <td className="py-3 pr-4 text-right text-gray-600 tabular-nums">
                        {fmtDuration(r.workedMinutes)}
                      </td>
                      <td className="py-3 pr-4 text-right text-gray-600 tabular-nums">
                        {fmtDuration(r.scheduledMinutes)}
                      </td>
                      {/* Overtime is the employee's own record — they should see
                          the same number the admin does. null (no shift assigned)
                          renders as "—" rather than a misleading 0m. */}
                      <td className="py-3 pr-4 text-right tabular-nums">
                        <span
                          className={
                            (r.overtimeMinutes ?? 0) > 0
                              ? "font-semibold text-amber-700"
                              : "text-gray-600"
                          }
                        >
                          {fmtDuration(r.overtimeMinutes)}
                        </span>
                        {r.outsideShift && (
                          <span className="ml-1.5 text-[10px] text-blue-600">
                            Outside
                          </span>
                        )}
                        {(r.lateMinutes ?? 0) > 0 && (
                          <div className="text-[10px] text-gray-500">
                            {fmtDuration(r.lateMinutes)} late
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4 text-right text-gray-600 tabular-nums">
                        {fmtDuration(r.breakMinutes)}
                      </td>
                      <td className="py-3 pr-4 text-gray-500">{methodLabel(r.attendanceMethod)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

export function HrSection() {
  const [active, setActive] = useState<TabKey>("profile");
  const [sessionExpired, setSessionExpired] = useState(false);

  useEffect(() => {
    subscribeHrSessionExpired(() => setSessionExpired(true));
    return () => subscribeHrSessionExpired(null);
  }, []);

  const render = () => {
    switch (active) {
      case "profile":
        return <ProfileTab />;
      case "salary":
        return <SalaryTab />;
      case "payslips":
        return <PayslipsTab />;
      case "commission":
        return <CommissionTab />;
      case "earnings":
        return <EarningsTab />;
      case "deductions":
        return <DeductionsTab />;
      case "leave":
        return <LeaveTab />;
      case "schedule":
        return <ScheduleTab />;
      case "attendance":
        return <AttendanceTab />;
      default:
        return <ProfileTab />;
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-800 mb-1">My HR</h2>
        <p className="text-sm text-gray-500">
          Your profile, compensation, and self-service requests
        </p>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1">
        {TABS.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActive(tab.key)}
            className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
              active === tab.key
                ? "bg-brand-blue text-white"
                : "bg-gray-100 text-gray-600 hover:bg-gray-200"
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {sessionExpired && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-medium text-amber-800"
        >
          {SESSION_EXPIRED_MESSAGE}
        </div>
      )}

      {render()}
    </div>
  );
}
