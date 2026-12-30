import { useEffect, useCallback, useState, useRef } from 'react'
import { QueryError } from '@/components/query-error'
import { useNavigate, useLocation } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { usePackingQueuePage, useOpenOrder, useOrderDetail, useMarkDone, useMarkHold, usePackingHistory, useReleaseLock, useCheckOrderStatus } from './hooks'
import { HoldModal } from './HoldModal'
import { Input } from '@/components/ui/input'
import { Html5Qrcode, type CameraDevice } from 'html5-qrcode'
import { pickDefaultCamera } from '@/features/camera/camera-controller'
import { useCameraSession } from '@/features/camera/use-camera-session'
import { packingCameraActive } from './packing-camera'
import { createMismatchToastGate, isOrderReference, routePackingScan } from './packing-scan'
import { SafeImage } from '@/components/safe-image'
import { mediaUrl } from '@/lib/utils'
import {
  resolveOrderItemImages,
  type ProductImageSource,
  type ProductVariantImageSource,
} from '@/lib/product-image'
import { toast } from 'sonner'
import { 
  Camera, 
  CheckCircle2, 
  AlertTriangle, 
  ChevronLeft, 
  Scan, 
  ChevronRight, 
  ChevronDown,
  Info, 
  Lock, 
  Printer, 
  Play, 
  Pause, 
  LogOut, 
  Package, 
  RefreshCw, 
  Clock, 
  Check, 
  ExternalLink,
  Search,
  Maximize2,
  X
} from 'lucide-react'
import type { QueueItem, HoldFormData, HistoryEntry, ProductPhotoCatalogEntry } from './types'
import { getCustomerDisplayName, getCustomerPhone } from '@/lib/order-display'
import { appHref } from '@/lib/app-href'

type TabType = 'scan' | 'packed' | 'held' | 'queue'

// Stable empty array so `queue` keeps a constant identity between polls.
const EMPTY_QUEUE: QueueItem[] = []

// The camera session stays OPEN for the whole scan tab — including while an
// order is open (see packing-camera.ts for the root cause).

export function PackingWorkspace() {
  const currentUser = useAuthStore((s) => s.auth.user)
  const currentPackerId = currentUser?.id ?? ''
  const currentPackerRole = currentUser?.role ?? 'packing_assistant'

  const navigate = useNavigate()
  const [activeTab, setActiveTab] = useState<TabType>('scan')
  // Sidebar Queue / Packing Hold / Packed are tab links into this page.
  const tabParam = useLocation({ select: (l) => new URLSearchParams(l.searchStr).get('tab') })
  useEffect(() => {
    if (tabParam === 'queue' || tabParam === 'held' || tabParam === 'packed') setActiveTab(tabParam)
  }, [tabParam])
  
  // Packing state
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)
  // An order opened by scanning/typing that falls beyond the capped queue page.
  // Kept separately so the packer can still pack it instead of being told it is
  // "not ready for packing".
  const [outOfPageOrder, setOutOfPageOrder] = useState<QueueItem | null>(null)
  // Photo catalog that came with the out-of-page order.
  const [outOfPageCatalog, setOutOfPageCatalog] = useState<
    Record<string, ProductPhotoCatalogEntry> | null
  >(null)
  const [holdOrderId, setHoldOrderId] = useState<string | null>(null)
  const [showCustomerDetails, setShowCustomerDetails] = useState(false)
  const [verifiedQuantities, setVerifiedQuantities] = useState<Record<string, number>>({})
  const [currentProductIdx, setCurrentProductIdx] = useState(0)
  const [zoomImage, setZoomImage] = useState<{ src: string; fallbackSrc?: string | null } | null>(null)
  const [manualSearch, setManualSearch] = useState('')
  const [showManualSearch, setShowManualSearch] = useState(false)

  const [verificationMode, setVerificationMode] = useState<'strict_scan' | 'manual_allowed'>('strict_scan')

  const handleSetVerificationMode = useCallback((mode: 'strict_scan' | 'manual_allowed') => {
    setVerificationMode(mode)
    toast.success(`Verification mode set to: ${mode === 'strict_scan' ? 'Strict Scan' : 'Manual'}`)
  }, [])

  // Modal logs viewer states (properly typed — HistoryEntry / QueueItem both
  // exist in ./types, these were `any`.)
  const [viewedPackedOrder, setViewedPackedOrder] = useState<HistoryEntry | null>(null)
  const [viewedHeldOrder, setViewedHeldOrder] = useState<QueueItem | null>(null)

  // Camera scanner states
  const [scannerActive, setScannerActive] = useState(true)
  const [cameras, setCameras] = useState<CameraDevice[]>([])
  const [selectedCameraId, setSelectedCameraId] = useState<string>('')

  // The queue is polled every 15s. Mirroring it into a ref keeps
  // `onScanSuccess` (and therefore the camera effect that depends on it) from
  // getting a new identity on every poll — which used to tear the scanner down
  // and restart the camera 4x per minute on the packing line.
  const queueRef = useRef<QueueItem[]>([])

  // Checklist persistence. `verifiedRef` is the source of truth for the current
  // order's per-item progress; `checklistOwnerRef` is the order that progress
  // belongs to. Load and save are deliberately NOT a pair of racing effects:
  // a single `commitChecklist` writes synchronously against the owning order,
  // so switching orders can never write the previous order's checklist under
  // the new order's key.
  const verifiedRef = useRef<Record<string, number>>({})
  const checklistOwnerRef = useRef<string | null>(null)
  const submittingRef = useRef(false)
  const lastScanRef = useRef<{ code: string; at: number } | null>(null)
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Host-scoped: same origin can serve a different tenant after an org
  // switch — a saved checklist must not carry across tenants.
  const checklistKey = useCallback(
    (orderId: string) =>
      `packing_checklist_v2_${typeof window !== 'undefined' ? window.location.hostname : 'unknown'}_${orderId}`,
    [],
  )

  const commitChecklist = useCallback(
    (next: Record<string, number>) => {
      verifiedRef.current = next
      setVerifiedQuantities(next)
      const owner = checklistOwnerRef.current
      if (!owner) return
      if (Object.keys(next).length === 0) {
        localStorage.removeItem(checklistKey(owner))
      } else {
        localStorage.setItem(checklistKey(owner), JSON.stringify(next))
      }
    },
    [checklistKey],
  )

  const clearChecklist = useCallback(
    (orderId: string) => {
      if (checklistOwnerRef.current === orderId) {
        verifiedRef.current = {}
        checklistOwnerRef.current = null
        setVerifiedQuantities({})
      }
      localStorage.removeItem(checklistKey(orderId))
    },
    [checklistKey],
  )

  // Load verifiedQuantities from localStorage when the selected order changes
  useEffect(() => {
    if (!selectedOrderId) {
      verifiedRef.current = {}
      checklistOwnerRef.current = null
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setVerifiedQuantities({})
      return
    }
    let loaded: Record<string, number> = {}
    const saved = localStorage.getItem(checklistKey(selectedOrderId)) ?? localStorage.getItem(`packing_checklist_v2_${selectedOrderId}`)
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (parsed && typeof parsed === 'object') loaded = parsed
      } catch (err) {
        if (import.meta.env.DEV) console.error('Failed to parse saved checklist items', err)
      }
    }
    // Claim ownership BEFORE committing so any later mutation persists against
    // the correct order.
    checklistOwnerRef.current = selectedOrderId
    verifiedRef.current = loaded
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setVerifiedQuantities(loaded)
  }, [selectedOrderId, checklistKey])

  // Queries & Mutations
  const {
    data: queuePage,
    isLoading: isQueueLoading,
    isSuccess: isQueueLoaded,
    isError: isQueueError,
    refetch: refetchQueue,
  } = usePackingQueuePage()
  const queue = queuePage?.orders ?? EMPTY_QUEUE
  // The catalog is shared across the queue page, but an order opened by
  // scanning/typing beyond that page carries its own catalog entries.
  const queuePhotoCatalog = queuePage?.photoCatalog
  const photoCatalog =
    queuePhotoCatalog && !outOfPageOrder
      ? queuePhotoCatalog
      : { ...(queuePhotoCatalog ?? {}), ...(outOfPageCatalog ?? {}) }
  const queueTotal = queuePage?.total ?? queue.length
  const isQueueTruncated = queueTotal > queue.length
  const { data: history = [], isLoading: isHistoryLoading } = usePackingHistory(currentPackerId)

  const openOrder = useOpenOrder()
  const orderDetail = useOrderDetail()
  const markDone = useMarkDone()
  const markHold = useMarkHold()
  const releaseLock = useReleaseLock()
  const checkStatus = useCheckOrderStatus()

  const activeOrder =
    queue.find((o) => o.id === selectedOrderId) ??
    (outOfPageOrder?.id === selectedOrderId ? outOfPageOrder : undefined)
  queueRef.current = queue

  // Mirrors for the camera decode handler: it must read the CURRENT order
  // and the CURRENT verification logic without re-creating the camera session
  // on every state change (a new handler identity used to restart the camera).
  const activeOrderRef = useRef(activeOrder)
  activeOrderRef.current = activeOrder
  const selectedOrderIdRef = useRef(selectedOrderId)
  selectedOrderIdRef.current = selectedOrderId
  const handleProductScanRef = useRef<(code: string) => void>(() => {})
  // The mismatch toast gate: the same wrong value may toast at most once per
  // arm cycle (a burst can never stack a Toaster backlog).
  const mismatchToastGateRef = useRef(createMismatchToastGate(4000))
  // The order value consumed by the ORDER step — it is never re-processed by
  // the item step (boundary hygiene).
  const consumedOrderScanRef = useRef<string>('')

  // Open and lock order
  const openAndSelect = useCallback(async (order: QueueItem) => {
    if (!order) return
    if (order.packingLock && order.packingLock.packerId !== currentPackerId) {
      toast.error(`This order is being packed by ${order.packingLock.packerName}`, { id: 'packing-order-error' })
      return
    }
    try {
      await openOrder.mutateAsync(order.id)
      setSelectedOrderId(order.id)
      setCurrentProductIdx(0)
      setShowCustomerDetails(false)
      toast.success(`Loaded Order ${order.displayId}`, { id: 'packing-order-loaded' })
    } catch (err: any) {
      const errMsg = err.response?.data?.message || "Failed to lock order. It may be locked by another user."
      toast.error(errMsg, { id: 'packing-order-error' })
    }
  }, [openOrder, currentPackerId])

  // Release lock on back
  const handleBackAndRelease = useCallback(async () => {
    const orderId = selectedOrderId
    if (orderId) {
      try {
        await releaseLock.mutateAsync(orderId)
      } catch (err) {
        if (import.meta.env.DEV) console.error("Failed to release lock on exit", err)
      }
      // Only drop the checklist once the lock release has actually settled —
      // otherwise a failed exit would silently destroy the packer's progress.
      clearChecklist(orderId)
      setSelectedOrderId(null)
      setOutOfPageOrder(null)
      setOutOfPageCatalog(null)
      setManualSearch('')
      // The item screen is disarmed: the consumed order value and the toast
      // gate are cleared, so the next order starts from a clean arm cycle.
      consumedOrderScanRef.current = ''
      mismatchToastGateRef.current.reset()
    }
  }, [selectedOrderId, releaseLock, clearChecklist])

  // P0-1 recovery: if the selected order is no longer in the (polled) queue it
  // was packed, held or un-confirmed by someone else. Without this the overlay,
  // the back button, the camera and every hotkey all unregister at once, so the
  // packer is left holding a 30-minute server-side lock with no way out.
  useEffect(() => {
    if (!selectedOrderId || activeOrder) return
    // Wait until the first successful load so an initial empty/error response
    // doesn't tear down a valid selection.
    if (!isQueueLoaded) return
    // The queue page is capped (see PACKING_QUEUE_PAGE_SIZE), so an order the
    // packer opened by scanning/typing can legitimately be absent from this
    // page even though it is still Confirmed. Releasing the lock and throwing
    // away the overlay in that case is wrong — it looks like the order vanished
    // mid-pack. Only treat it as "left the queue" once the backend says the
    // order no longer exists or is no longer packable.
    let cancelled = false
    checkStatus
      .mutateAsync(selectedOrderId)
      .then((res) => {
        if (cancelled) return
        if (res.exists) {
          const st = (res.status || '').toLowerCase()
          if (st === 'confirmed' || st === 'packing hold') {
            // Still packable and simply beyond the loaded page: keep it open.
            return
          }
        }
        toast.warning("This order left the packing queue. Lock released.", { id: 'packing-order-left-queue' })
        setSelectedOrderId(null)
        setOutOfPageOrder(null)
        setOutOfPageCatalog(null)
        setManualSearch('')
        releaseLock.mutateAsync(selectedOrderId).catch((err) => {
          if (import.meta.env.DEV) console.error("Failed to release lock for dropped order", err)
        })
      })
      .catch((err) => {
        if (import.meta.env.DEV) console.error("Failed to verify dropped order", err)
      })
    return () => {
      cancelled = true
    }
  }, [selectedOrderId, activeOrder, isQueueLoaded, releaseLock, checkStatus])

  // Scan success trigger. Reads the queue from a ref (not from state) so its
  // identity stays stable across the 15s poll and the camera never restarts.
  const onScanSuccess = useCallback(async (decodedText: string) => {
    // P2-5: html5-qrcode fires continuously while a code is in frame. Collapse
    // repeats of the same code within a short window so one scan = one request.
    const raw = decodedText.trim()
    // If the QR encodes a full storefront tracking URL (e.g. https://…/orders/ORD-260930-0001 or ?id=ORD-…),
    // extract just the order identifier so downstream matching works with plain IDs.
    let code = raw
    try {
      if (/^https?:\/\//i.test(raw)) {
        const url = new URL(raw)
        const queryId =
          url.searchParams.get('id') ||
          url.searchParams.get('displayId') ||
          url.searchParams.get('orderId') ||
          url.searchParams.get('order')
        if (queryId) {
          code = queryId.trim()
        } else {
          const segments = url.pathname.split('/').filter(Boolean)
          const last = segments[segments.length - 1]
          if (last && last.toLowerCase() !== 'orders') code = last
        }
      }
    } catch { /* not a URL — use raw value */ }
    const now = Date.now()
    const last = lastScanRef.current
    if (last && last.code === raw && now - last.at < 2000) return
    lastScanRef.current = { code: raw, at: now }


    // Search in the active queue (contains both Confirmed & Packing Hold statuses!)
    const matched = queueRef.current.find((o) =>
      o.id.toLowerCase() === code.toLowerCase() ||
      o.displayId.toLowerCase() === code.toLowerCase()
    )

    if (matched) {
      if (navigator.vibrate) navigator.vibrate(100)
      openAndSelect(matched)
    } else {
      try {
        const res = await checkStatus.mutateAsync(code)
        if (res.exists) {
          const orderStatus = res.status || ''
          const orderDisplayId = res.displayId || code

          if (orderStatus.toLowerCase() === 'confirmed' || orderStatus.toLowerCase() === 'packing hold') {
            // The order IS packable — it just isn't in the loaded page (the queue
            // is capped). The old code fell through to the generic "not ready for
            // packing" branch and told the packer that a Confirmed order could
            // not be packed, which is false and looks like the scanner is broken.
            if (!res.id) {
              toast.error(`Order "${orderDisplayId}" could not be loaded.`, { id: 'packing-order-error' })
              return
            }
            try {
              if (navigator.vibrate) navigator.vibrate(100)
              await openOrder.mutateAsync(res.id)
              // Fetch the real order (items, lock, photos) rather than
              // synthesising an empty shell.
              const detail = await orderDetail.mutateAsync(res.id)
              if (!detail?.orders?.[0]) {
                toast.error(`Order "${orderDisplayId}" is no longer in the packing queue.`, { id: 'packing-order-error' })
                return
              }
              setOutOfPageOrder(detail.orders[0])
              setOutOfPageCatalog(detail.photoCatalog)
              setSelectedOrderId(res.id)
              setCurrentProductIdx(0)
              setShowCustomerDetails(false)
              toast.success(`Loaded Order ${orderDisplayId}`, { id: 'packing-order-loaded' })
            } catch (err: any) {
              toast.error(
                err.response?.data?.message ||
                  'Failed to lock order. It may be locked by another user.',
                { id: 'packing-order-error' },
              )
            }
            return
          }

          if (orderStatus.toLowerCase() === 'packed' || orderStatus.toLowerCase() === 'shipped' || orderStatus.toLowerCase() === 'delivered') {
            if (navigator.vibrate) navigator.vibrate([150, 100, 150])
            toast.error(`Order "${orderDisplayId}" is already packed (current status: ${orderStatus}).`, {
              id: 'packing-order-error',
              position: 'top-center',
              duration: 5000
            })
          } else {
            if (navigator.vibrate) navigator.vibrate([150, 100, 150])
            toast.error(`Order "${orderDisplayId}" is not ready for packing (current status: ${orderStatus}).`, {
              id: 'packing-order-error',
              position: 'top-center',
              duration: 5000
            })
          }
        } else {
          if (navigator.vibrate) navigator.vibrate([50, 50, 50])
          toast.error(`Order "${code}" was not found in the system.`, {
            id: 'packing-order-error',
            position: 'top-center'
          })
        }
      } catch (err) {
        if (import.meta.env.DEV) console.error("Failed to check order status", err)
        if (navigator.vibrate) navigator.vibrate([50, 50, 50])
        toast.error(`Order "${code}" was not found in the system.`, {
          id: 'packing-order-error',
          position: 'top-center'
        })
      }
    }
  }, [openAndSelect, checkStatus])

  // `useMutation` returns a fresh object on every render, so anything that
  // depends on one gets a new identity each time. The camera effect below must
  // NOT depend on `onScanSuccess` directly, or every unrelated re-render — most
  // importantly the 15s queue poll and any mutation state flip — tears the
  // camera down and re-issues getUserMedia. Mirroring the latest handler in a
  // ref lets the effect depend only on stable primitives.
  const onScanSuccessRef = useRef(onScanSuccess)
  useEffect(() => {
    onScanSuccessRef.current = onScanSuccess
  }, [onScanSuccess])

  // Get cameras list on mount
  useEffect(() => {
    Html5Qrcode.getCameras()
      .then(devices => {
        if (devices && devices.length > 0) {
          setCameras(devices)
          setSelectedCameraId(pickDefaultCamera(devices))
        }
        // No devices / rejection is NOT an error state by itself:
        // getCameras() rejects before permission is granted, and the
        // session (facingMode fallback) is what prompts for it. The
        // session's own error is the single truth shown to the operator.
      })
      .catch(err => {
        if (import.meta.env.DEV) console.error("Camera detection error", err)
      })
  }, [])

  // Camera session — ONE shared session for the whole admin. The session
  // survives the order → item transition (the packer verifies products with
  // the same camera), and a decode NEVER restarts it: the handler is read
  // from a ref by the shared hook.
  const cameraSession = useCameraSession({
    active: packingCameraActive({ activeTab, scannerActive, cameraId: selectedCameraId }),
    cameraId: selectedCameraId,
    // ONE routing decision for both steps: an order reference that reaches
    // the item step is a leak from the order step and is ignored SILENTLY
    // (it used to raise a "Wrong Product!" toast ~10x per second).
    onScan: (decoded) => {
      const raw = decoded.trim()
      if (!raw) return
      return routePackingScan(raw, {
        orderOpen: !!selectedOrderIdRef.current && !!activeOrderRef.current,
        onOrder: (code) => {
          // The ORDER step consumes this value: the EXACT camera value is
          // remembered so the item step never re-processes it.
          consumedOrderScanRef.current = raw
          return onScanSuccessRef.current(code)
        },
        onProduct: (code) => handleProductScanRef.current(code),
      })
    },
    fps: 15,
    qrboxHeightRatio: 0.7,
  })

  const handleDone = useCallback(async (orderId: string) => {
    // P0-3: a hardware scanner sends a trailing Enter, so double-submit is the
    // norm rather than the exception. Without this guard the second call hits
    // "Order is not opened for packing" and reports a FAILURE for an order that
    // actually packed successfully.
    if (submittingRef.current) return
    submittingRef.current = true
    try {
      await markDone.mutateAsync({ orderId, verificationMode })
      // Only discard verification progress once the server has accepted it.
      clearChecklist(orderId)
      setSelectedOrderId(null)
      setOutOfPageOrder(null)
      setOutOfPageCatalog(null)
      setManualSearch('')
      consumedOrderScanRef.current = ''
      mismatchToastGateRef.current.reset()
      toast.success("Order packed successfully!", { id: 'packing-packed' })
    } catch (err: any) {
      const msg = err.response?.data?.message
      toast.error(msg || "Failed to complete packing.", { id: 'packing-packed' })
    } finally {
      submittingRef.current = false
    }
  }, [markDone, verificationMode, clearChecklist])

  const handleHold = useCallback((orderId: string) => {
    setHoldOrderId(orderId)
  }, [])

  const handleHoldSubmit = useCallback(async (data: HoldFormData) => {
    if (!holdOrderId) return
    if (submittingRef.current) return
    submittingRef.current = true
    try {
      await markHold.mutateAsync({ orderId: holdOrderId, data })
      clearChecklist(holdOrderId)
      setHoldOrderId(null)
      setSelectedOrderId(null)
      setOutOfPageOrder(null)
      setOutOfPageCatalog(null)
      setManualSearch('')
      toast.success("Order placed on hold.")
    } catch (err: any) {
      const msg = err.response?.data?.message
      toast.error(msg || "Failed to put order on hold.")
    } finally {
      submittingRef.current = false
    }
  }, [holdOrderId, markHold, clearChecklist])

  // Auto-slide to the next product. The timer is tracked and cleared so a
  // pending slide can never fire against a different order (P2-2).
  const scheduleAutoAdvance = useCallback((delay = 400) => {
    if (autoAdvanceTimerRef.current) clearTimeout(autoAdvanceTimerRef.current)
    autoAdvanceTimerRef.current = setTimeout(() => {
      autoAdvanceTimerRef.current = null
      setCurrentProductIdx(prev => prev + 1)
    }, delay)
  }, [])

  // Toggle checklist item packed state
  const handleToggleVerify = (itemId: string) => {
    if (!activeOrder) return
    const item = activeOrder.items.find(i => i.id === itemId)
    if (!item) return

    // Block manual click verification if strict scan mode is active
    const currentQty = verifiedRef.current[itemId] ?? 0
    if (verificationMode === 'strict_scan' && currentQty < item.quantity) {
      if (navigator.vibrate) navigator.vibrate([100, 50, 100])
      toast.warning("Strict Scan Mode is enabled. Scan the product barcode/SKU to verify.", {
        id: 'packing-strict-scan',
        position: 'top-center'
      })
      return
    }

    const current = currentQty
    // Toggle back to 0 if clicked when fully verified, otherwise increment.
    const nextVal = current >= item.quantity ? 0 : current + 1
    // P2-3: computed outside the updater. Updaters must stay pure — the old
    // code called vibrate() and setTimeout() *inside* it, so StrictMode's
    // double-invoke fired both twice.
    commitChecklist({ ...verifiedRef.current, [itemId]: nextVal })

    if (nextVal === item.quantity && currentProductIdx < activeOrder.items.length - 1) {
      scheduleAutoAdvance()
    }
  }

  // Handle manual input search
  const handleManualSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!manualSearch.trim()) return
    // Clear on every outcome (loaded, not found, already packed) — a
    // retained fake ID looked like the error had not registered and
    // blocked the next entry. Same rule as the scanner page.
    try { await onScanSuccess(manualSearch.trim()) } finally { setManualSearch('') }
  }

  const openZoom = useCallback((src: string, fallbackSrc?: string | null) => {
    setZoomImage({ src, fallbackSrc: fallbackSrc || null })
  }, [])

  // Log list filter sets. The backend returns `statusName` (not `status`) on
  // history entries — filtering on `h.status` matched nothing and left the
  // Packed tab permanently empty.
  const packedLogs = history.filter(h => h.statusName === 'Packed')
  // Single source of truth: every count (stat card + tab badge) derives
  // from the exact list the operator can open. The /stats endpoint counts
  // only orders assigned to / packed by the caller, while history/queue
  // show the whole desk — mixing them showed Packed 0 beside Packed (1)
  // and Queue 2 with no Queue tab.
  const packedCount = packedLogs.length
  const heldLogs = queue.filter(o => o.statusName === 'Packing Hold')
  const heldCount = heldLogs.length
  const queueCount = queueTotal

  // Verification helper variables (read from the ref, which is always in sync
  // with the persisted checklist even before a re-render lands)
  const totalItemCount = activeOrder?.items.reduce((sum, item) => sum + item.quantity, 0) ?? 0
  const verifiedCount = activeOrder?.items.reduce((sum, item) => sum + (verifiedRef.current[item.id] ?? 0), 0) ?? 0
  const isAllVerified = activeOrder ? activeOrder.items.every(item => (verifiedRef.current[item.id] ?? 0) === item.quantity) : false

  // Hands-free USB barcode scanner input buffer
  useEffect(() => {
    if (selectedOrderId || activeTab !== 'scan') return

    let buffer = ''
    let lastKeyTime = Date.now()

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // Ignore typing inside inputs
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return
      }

      const currentTime = Date.now()
      // If more than 200ms elapsed since last keystroke, treat it as a new scan (resets buffer)
      if (currentTime - lastKeyTime > 200) {
        buffer = ''
      }
      lastKeyTime = currentTime

      if (e.key === 'Enter') {
        if (buffer.trim()) {
          onScanSuccess(buffer.trim())
          buffer = ''
        }
      } else if (e.key.length === 1) {
        buffer += e.key
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => window.removeEventListener('keydown', handleGlobalKeyDown)
  }, [selectedOrderId, activeTab, onScanSuccess])

  // Product barcode → verify one unit of the matching item. ONE implementation
  // shared by the keyboard-wedge scanner and the camera, so both behave the
  // same (and the camera can verify products at all).
  const handleProductScan = useCallback((scannedCode: string) => {
    const order = activeOrderRef.current
    if (!order) return
    // An order reference never belongs to the item step — it is the order
    // label leaking into the product handler. Ignore it SILENTLY.
    if (isOrderReference(scannedCode)) return
    // The value the ORDER step consumed is never re-processed.
    if (scannedCode === consumedOrderScanRef.current) return
    const matchIdx = order.items.findIndex(
      (item) => item.sku && item.sku.toLowerCase() === scannedCode.toLowerCase(),
    )

    if (matchIdx === -1) {
      // Wrong SKU alert — ONE stable toast id (a repeat updates it in place,
      // never stacks) and the same value may toast once per arm cycle.
      if (!mismatchToastGateRef.current.shouldToast(scannedCode, Date.now())) return
      if (navigator.vibrate) navigator.vibrate([150, 100, 150])
      toast.error(`Wrong Product! SKU "${scannedCode}" does not belong to this order!`, {
        id: 'packing-wrong-product',
        position: 'top-center',
        duration: 4000,
      })
      return
    }

    const matchedItem = order.items[matchIdx]
    const currentVerified = verifiedRef.current[matchedItem.id] ?? 0

    if (currentVerified >= matchedItem.quantity) {
      if (navigator.vibrate) navigator.vibrate([50, 50])
      toast.info(`Product "${matchedItem.productName}" is already fully verified.`, { id: 'packing-already-verified' })
      return
    }

    if (navigator.vibrate) navigator.vibrate(100)
    const nextVal = currentVerified + 1
    // P2-3: no side effects inside the state updater.
    commitChecklist({
      ...verifiedRef.current,
      [matchedItem.id]: nextVal,
    })

    // Auto-advance slide if this scan fully verifies the item
    if (nextVal === matchedItem.quantity && matchIdx < order.items.length - 1) {
      scheduleAutoAdvance(450)
    }

    // Focus slide on matching item
    setCurrentProductIdx(matchIdx)
  }, [commitChecklist, scheduleAutoAdvance])
  handleProductScanRef.current = handleProductScan

  // Active Order Keyboard Inputs (Hotkeys & Product Scanner)
  useEffect(() => {
    if (!selectedOrderId || !activeOrder) return

    let buffer = ''
    let lastKeyTime = Date.now()

    const handleActiveOrderKeyDown = (e: KeyboardEvent) => {
      // Ignore if typing inside inputs
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return
      }

      const currentTime = Date.now()
      if (currentTime - lastKeyTime > 200) {
        buffer = ''
      }
      lastKeyTime = currentTime

      if (e.key === 'Escape') {
        e.preventDefault()
        handleBackAndRelease()
        return
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setCurrentProductIdx(p => Math.max(0, p - 1))
        return
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault()
        setCurrentProductIdx(p => Math.min(activeOrder.items.length - 1, p + 1))
        return
      }

      if (e.key === ' ') {
        e.preventDefault()
        const activeItem = activeOrder.items[currentProductIdx]
        if (activeItem) {
          handleToggleVerify(activeItem.id)
        }
        return
      }

      if (e.key === 'Enter') {
        e.preventDefault()
        if (buffer.trim()) {
          const scannedCode = buffer.trim()
          buffer = ''
          handleProductScan(scannedCode)
        } else if (isAllVerified) {
          handleDone(activeOrder.id)
        }
        return
      }

      // Buffer characters
      if (e.key.length === 1) {
        buffer += e.key
      }
    }

    window.addEventListener('keydown', handleActiveOrderKeyDown)
    return () => window.removeEventListener('keydown', handleActiveOrderKeyDown)
  }, [selectedOrderId, activeOrder, isAllVerified, handleBackAndRelease, handleDone, handleProductScan])

  // Cancel any pending carousel auto-advance when the order changes or the
  // workspace unmounts, so it can never slide a different order (P2-2).
  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current) {
        clearTimeout(autoAdvanceTimerRef.current)
        autoAdvanceTimerRef.current = null
      }
    }
  }, [selectedOrderId])

  // ONE camera state drives overlay, banner and toggle — never
  // "paused" + "permission denied" + "Pause Scanner" at once.
  const cameraState: 'live' | 'starting' | 'error' | 'paused' | 'off' =
    cameraSession.isLive ? 'live'
    : cameraSession.error ? 'error'
    : cameraSession.status === 'starting' ? 'starting'
    : !scannerActive ? 'paused'
    : 'off'
  const startCamera = () => { setScannerActive(true); if (cameraState === 'error' || cameraState === 'off') cameraSession.restart() }

  return (
    <div className="flex h-full min-h-0 w-full max-w-full flex-col overflow-hidden bg-[var(--canvas)] text-[var(--ink)] font-sans select-none">
      
      {/* 1. Header Navigation Panel */}
      <header className="h-12 shrink-0 px-3 border-b border-[var(--border)] bg-[var(--surface)] flex items-center justify-between select-none">
        {/* Left: Brand/Logo */}
        <div className="flex flex-col text-start justify-center min-w-0">
          <h1 className="text-xs sm:text-sm font-black text-[var(--ink)] tracking-tight flex items-center gap-1 sm:gap-1.5 truncate">
            <Package className="h-3.5 w-3.5 text-info shrink-0" />
            <span className="truncate">EcoMate Pack</span>
          </h1>
        </div>

        {/* Right: Actions and Mode Selector */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Verification Mode Selector */}
          <div className="flex h-8 items-center gap-1 border border-[var(--border)] bg-[var(--canvas)] rounded px-1.5 text-[10px] md:text-xs">
            <Scan className="h-3 w-3 text-[var(--ink-muted)] shrink-0" />
            <select
              value={verificationMode}
              onChange={(e) => handleSetVerificationMode(e.target.value as any)}
              className="bg-transparent font-extrabold text-[var(--ink-muted)] outline-none cursor-pointer focus:text-[var(--ink)] border-none p-0 pr-0.5 text-[10px] md:text-xs"
            >
              <option value="strict_scan" className="bg-[var(--canvas)] text-foreground">Strict</option>
              <option value="manual_allowed" className="bg-[var(--canvas)] text-foreground">Manual</option>
            </select>
          </div>

          {/* Exit for supervisors */}
          {currentPackerRole !== 'packing_assistant' && (
            <button
              onClick={() => navigate({ to: '/op/overview' })}
              className="inline-flex h-8 items-center gap-1 px-2 text-[10px] md:text-xs font-semibold rounded border border-[var(--border)] hover:border-[var(--border)] bg-[var(--canvas)] text-[var(--ink-muted)] hover:text-[var(--ink)] transition-all cursor-pointer shrink-0"
            >
              <LogOut className="h-3 w-3" />
              <span>Exit</span>
            </button>
          )}
        </div>
      </header>

      {/* 2. Main Content Viewport */}
      <main className="flex-1 overflow-y-auto flex flex-col relative bg-[var(--canvas)]">
        {isQueueError && !queuePage && activeTab !== 'scan' && !selectedOrderId && (
          <div className="mx-auto w-full max-w-lg p-3"><QueryError message='Failed to load packing queue.' onRetry={() => refetchQueue()} /></div>
        )}
        
        {/* TAB A: Live QR/Barcode Camera Scanner */}
        {activeTab === 'scan' && (
          <div className={selectedOrderId ? "relative z-50 pointer-events-none" : "flex-1 flex min-h-0 w-full max-w-lg flex-col space-y-3 overflow-y-auto p-3 sm:space-y-4 sm:p-4 mx-auto"}>
            {/* The queue page is capped so a single poll never ships the whole
                backlog. Say so explicitly — otherwise the packer cannot tell
                "no more orders" from "more orders exist beyond this page". */}
            {!selectedOrderId && isQueueError && !queuePage && (
              <QueryError message='Failed to load packing queue.' onRetry={() => refetchQueue()} />
            )}
            {!selectedOrderId && isQueueTruncated && (
              <div className="p-2 bg-info-soft border border-info/30 rounded text-[11px] sm:text-xs text-info font-semibold text-center select-none">
                Showing the {queue.length} oldest of {queueTotal} orders in the queue.
                Scan or type any order ID to open it directly.
              </div>
            )}
            {/* Live camera frame — the container is ALWAYS mounted: the
                library owns its children (the <video>), so React must never
                remount it. When the camera is not live the overlay says so
                instead of painting an empty "live looking" disc.

                ITEM STEP: the viewport is a WIDE strip, not a small disc. The
                decode region spans the FULL frame width (see buildQrBox), so a
                wide 1D SKU label only fits (and only stays visible) in a wide
                viewport — a disc cropped the label's ends out of sight. The
                strip is pinned to the top-right, below the order header, so it
                never covers the item cards or the verify button. */}
            <div className={selectedOrderId
              ? "fixed top-14 right-2 z-50 w-[min(68%,320px)] pointer-events-auto"
              : "relative w-full aspect-[4/3] max-h-[44dvh] sm:aspect-square sm:max-h-[520px] rounded border-2 border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col items-center justify-center shadow"
            }>
              <div className={selectedOrderId
                ? "relative w-full h-20 md:h-24 rounded border-2 border-success bg-[var(--surface)] shadow overflow-hidden"
                : "relative w-full aspect-[4/3] max-h-[44dvh] sm:aspect-square sm:max-h-[520px] rounded border-2 border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col items-center justify-center shadow"
              }>
                <div
                  ref={cameraSession.containerRef}
                  id={cameraSession.containerId}
                  className="relative h-full w-full"
                ></div>

                {!cameraSession.isLive && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center p-3 text-center space-y-1 text-muted-foreground select-none bg-[var(--surface)]">
                    <Camera className={`${selectedOrderId ? 'h-4 w-4' : 'h-8 w-8'} mx-auto text-[var(--ink-muted)]`} />
                    {!selectedOrderId && (
                      <>
                        <p className="text-[var(--ink-muted)] text-sm font-semibold">
                          {cameraState === 'starting' ? 'Starting camera…'
                            : cameraState === 'error' ? 'Camera unavailable'
                            : cameraState === 'paused' ? 'Camera paused'
                            : 'Camera off'}
                        </p>
                        {(cameraState === 'paused' || cameraState === 'off' || cameraState === 'error') && (
                          <button onClick={startCamera} className="mt-1 inline-flex items-center gap-1.5 rounded bg-info px-3 py-1.5 text-xs font-bold text-white cursor-pointer">
                            <Play className="h-3.5 w-3.5" /> {cameraState === 'error' ? 'Retry camera' : 'Start camera'}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Animated scanning laser line overlay */}
                {cameraSession.isLive && !selectedOrderId && (
                  <div className="absolute inset-x-0 top-0 h-1 bg-danger opacity-60 shadow-lg shadow-danger animate-scan-laser pointer-events-none"></div>
                )}

                {/* Picture-in-picture scan indicator laser */}
                {cameraSession.isLive && selectedOrderId && (
                  <div className="absolute inset-x-0 top-0 h-0.5 bg-success shadow-[0_0_8px_var(--success)] animate-scan-laser pointer-events-none z-10"></div>
                )}

                {/* Scanner Frame Guide Overlay — a WIDE band (the aim zone) with
                    corner brackets, matching the shape of the decode region.
                    Subtle by design: it must never obscure the feed. */}
                {cameraSession.isLive && !selectedOrderId && (
                  <div className="absolute inset-0 border-[14px] sm:border-[24px] border-black/35 flex items-center justify-center pointer-events-none">
                    <div className="w-[86%] h-[30%] min-h-[56px] sm:min-h-[72px] border border-info/50 rounded relative shadow-md">
                      <div className="absolute -left-1 -top-1 h-4 w-4 border-l-2 border-t-2 border-info"></div>
                      <div className="absolute -right-1 -top-1 h-4 w-4 border-r-2 border-t-2 border-info"></div>
                      <div className="absolute -left-1 -bottom-1 h-4 w-4 border-l-2 border-b-2 border-info"></div>
                      <div className="absolute -right-1 -bottom-1 h-4 w-4 border-r-2 border-b-2 border-info"></div>
                    </div>
                  </div>
                )}

                {/* Item step: small corner brackets on the wide strip, so the
                    aim zone reads the same way as on the order step. */}
                {cameraSession.isLive && selectedOrderId && (
                  <div className="absolute inset-1 pointer-events-none">
                    <div className="absolute left-0 top-0 h-3 w-3 border-l-2 border-t-2 border-success/80"></div>
                    <div className="absolute right-0 top-0 h-3 w-3 border-r-2 border-t-2 border-success/80"></div>
                    <div className="absolute left-0 bottom-0 h-3 w-3 border-l-2 border-b-2 border-success/80"></div>
                    <div className="absolute right-0 bottom-0 h-3 w-3 border-r-2 border-b-2 border-success/80"></div>
                  </div>
                )}
              </div>
            </div>

            {!selectedOrderId && (
              <>
                {/* Error logs */}
                {cameraState === 'error' && (
                  <div className="p-2.5 bg-danger-soft border border-danger/30 rounded text-xs text-danger font-semibold text-center select-text space-y-2" role="alert">
                    <p>{cameraSession.error}</p>
                    <button
                      onClick={startCamera}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-danger/15 border border-danger/40 text-danger hover:bg-danger/25 font-bold text-xs cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Retry camera
                    </button>
                  </div>
                )}

                {/* Camera Control Actions */}
                <div className="flex min-w-0 gap-2">
                  {/* Start/Stop toggle button */}
                  <button
                    onClick={() => (cameraState === 'live' || cameraState === 'starting' ? setScannerActive(false) : startCamera())}
                    aria-pressed={cameraState === 'live'}
                    className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded border px-2 text-[13px] font-bold cursor-pointer transition-all sm:px-3 sm:text-sm ${
                      cameraState === 'live' || cameraState === 'starting'
                        ? 'bg-[var(--surface)] border-[var(--border)] text-[var(--ink-muted)] hover:bg-[var(--surface-raised)]'
                        : 'bg-info border-info hover:bg-blue-700 text-white'
                    }`}
                  >
                    {cameraState === 'live' || cameraState === 'starting' ? (
                      <>
                        <Pause className="h-4 w-4 shrink-0 text-warning" />
                        <span className="truncate whitespace-nowrap">Pause Scanner</span>
                      </>
                    ) : (
                      <>
                        <Play className="h-4 w-4 shrink-0" />
                        <span className="truncate whitespace-nowrap">{cameraState === 'error' ? 'Retry Camera' : 'Start Camera'}</span>
                      </>
                    )}
                  </button>

                  {/* Camera Source Selector */}
                  {cameras.length > 1 && (
                    <div className="relative min-w-0 flex-1">
                      <select
                        value={selectedCameraId}
                        onChange={(e) => setSelectedCameraId(e.target.value)}
                        className="h-11 w-full min-w-0 truncate appearance-none select-none rounded border border-[var(--border)] bg-[var(--surface)] pl-2.5 pr-8 text-[13px] font-semibold text-foreground outline-none cursor-pointer focus:border-[var(--border)] sm:pl-3 sm:text-sm"
                      >
                        {cameras.map((c, i) => (
                          <option key={c.id} value={c.id}>
                            Camera {i + 1} ({c.label.substring(0, 15) || 'Source'})
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                    </div>
                  )}
                </div>

                {/* Quick manual keyboard entry option */}
                <div className="border-t border-[var(--border)] pt-1">
                  <button
                    onClick={() => setShowManualSearch(!showManualSearch)}
                    className="w-full text-center text-xs font-semibold text-[var(--ink-muted)] hover:text-[var(--ink-muted)] flex items-center justify-center gap-1 py-1.5 cursor-pointer"
                  >
                    <Search className="h-3.5 w-3.5" />
                    {showManualSearch ? 'Hide Keyboard Input' : 'Type Order ID Manually'}
                  </button>

                  {showManualSearch && (
                    <form onSubmit={handleManualSearchSubmit} className="mt-1.5 flex min-w-0 gap-2">
                      <Input
                        type="text"
                        placeholder="Type display ID, guest, etc."
                        className="h-10 min-w-0 flex-1 bg-[var(--surface)] border-[var(--border)] text-[var(--ink)] text-sm rounded font-medium focus-visible:ring-1 focus-visible:ring-blue-500 focus-visible:border-info placeholder-[var(--ink-muted)] select-text"
                        value={manualSearch}
                        onChange={(e) => setManualSearch(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="h-10 shrink-0 px-3 bg-[var(--surface)] border border-[var(--border)] rounded text-xs font-bold text-[var(--ink)] hover:bg-[var(--surface-raised)] cursor-pointer"
                      >
                        Load
                      </button>
                    </form>
                  )}
                </div>

                {/* Personal Packer Dashboard Statistics */}
                <div className="border border-[var(--border)] bg-zinc-900/10 rounded p-3">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-muted-foreground block text-center mb-2">
                    Desk Packing stats today
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="flex min-w-0 flex-col rounded bg-success-soft border border-success/25 px-1 py-2 text-center">
                      <span className="text-success text-base font-black leading-tight">{packedCount}</span>
                      <span className="w-full truncate text-[8px] sm:text-[9px] text-[var(--ink-muted)] font-bold uppercase tracking-wider">Packed</span>
                    </div>
                    <div className="flex min-w-0 flex-col rounded bg-warning-soft border border-warning/25 px-1 py-2 text-center">
                      <span className="text-warning text-base font-black leading-tight">{heldCount}</span>
                      <span className="w-full truncate text-[8px] sm:text-[9px] text-[var(--ink-muted)] font-bold uppercase tracking-wider">Held</span>
                    </div>
                    <div className="flex min-w-0 flex-col rounded bg-info-soft border border-info/25 px-1 py-2 text-center">
                      <span className="text-info text-base font-black leading-tight">{queueCount}</span>
                      <span className="w-full truncate text-[8px] sm:text-[9px] text-[var(--ink-muted)] font-bold uppercase tracking-wider">Queue</span>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* TAB B: Packed Order Logs (History) */}
        {activeTab === 'packed' && (
          <div className="flex-1 flex min-h-0 w-full max-w-lg flex-col space-y-2.5 overflow-y-auto p-3 sm:p-4 mx-auto">
            <h2 className="text-sm font-bold text-[var(--ink)]">Packed Orders Today</h2>
            {isHistoryLoading ? (
              <div className="text-center py-10 text-[var(--ink-muted)] text-sm">Loading packed logs...</div>
            ) : packedLogs.length === 0 ? (
              <div className="text-center py-8 border border-dashed border-[var(--border)] rounded p-4 text-[var(--ink-muted)] space-y-2">
                <CheckCircle2 className="h-8 w-8 text-[var(--ink-muted)] mx-auto" />
                <p className="font-semibold text-sm">No packed logs found today</p>
                <p className="text-xs text-muted-foreground">Scan and complete packing to see them here.</p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {packedLogs.map((log) => (
                  <div
                    key={log.id}
                    onClick={() => setViewedPackedOrder(log)}
                    className="flex min-w-0 items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface)] p-3 cursor-pointer transition-all active:scale-[0.99]"
                  >
                    <div className="flex flex-col text-start">
                      <span className="font-mono text-sm font-bold text-[var(--ink)]">{log.displayId}</span>
                      <span className="text-[10px] text-[var(--ink-muted)] mt-0.5">
                        {new Date(log.updatedAt).toLocaleTimeString(undefined, { timeZone: 'Asia/Dhaka' })}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-success-soft border border-success/25 text-success uppercase tracking-wider">
                        Packed
                      </span>
                      <ExternalLink className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB Queue: exists whenever the queue is non-empty */}
        {activeTab === 'queue' && (
          <div className="flex-1 flex min-h-0 w-full max-w-lg flex-col space-y-2.5 overflow-y-auto p-3 sm:p-4 mx-auto">
            <h2 className="text-sm font-bold text-[var(--ink)]">Queue ({queueCount})</h2>
            {isQueueLoading ? (
              <div className="text-center py-10 text-[var(--ink-muted)] text-sm">Loading queue…</div>
            ) : queue.length === 0 ? (
              <div className="text-center py-8 border border-dashed border-[var(--border)] rounded p-4 text-[var(--ink-muted)] text-sm">Queue is empty</div>
            ) : (
              <div className="space-y-2.5">
                {queue.map((order) => (
                  <button key={order.id} onClick={() => { setActiveTab('scan'); openAndSelect(order) }}
                    className="flex w-full min-w-0 items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface)] p-3 text-start cursor-pointer transition-all active:scale-[0.99]">
                    <span className="flex flex-col">
                      <span className="font-mono text-sm font-bold text-[var(--ink)]">{order.displayId}</span>
                      <span className="text-[10px] text-[var(--ink-muted)] mt-0.5">{order.statusName} · {order.totalItems} items</span>
                    </span>
                    <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />
                  </button>
                ))}
                {isQueueTruncated && <p className="text-center text-[11px] text-[var(--ink-muted)]">Showing {queue.length} of {queueTotal} — scan or type any order ID to open it.</p>}
              </div>
            )}
          </div>
        )}

        {/* TAB C: Held Order Logs (Packing Holds) */}
        {activeTab === 'held' && (
          <div className="flex-1 flex min-h-0 w-full max-w-lg flex-col space-y-2.5 overflow-y-auto p-3 sm:p-4 mx-auto">
            <h2 className="text-sm font-bold text-[var(--ink)]">Currently Held Orders</h2>
            {isQueueLoading ? (
              <div className="text-center py-10 text-[var(--ink-muted)] text-sm">Loading hold list...</div>
            ) : heldLogs.length === 0 ? (
              <div className="text-center py-8 border border-dashed border-[var(--border)] rounded p-4 text-[var(--ink-muted)] space-y-2">
                <AlertTriangle className="h-8 w-8 text-[var(--ink-muted)] mx-auto" />
                <p className="font-semibold text-sm">No orders currently on hold</p>
                <p className="text-xs text-muted-foreground">Held orders will show up here for easy resumption.</p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {heldLogs.map((order) => (
                  <div
                    key={order.id}
                    onClick={() => setViewedHeldOrder(order)}
                    className="flex min-w-0 items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface)] p-3 cursor-pointer transition-all active:scale-[0.99]"
                  >
                    <div className="flex flex-col text-start">
                      <span className="font-mono text-sm font-bold text-[var(--ink)]">{order.displayId}</span>
                      <span className="text-[10px] text-warning/80 font-medium mt-0.5 flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        On hold ({order.totalItems} items)
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-warning-soft border border-warning/25 text-warning uppercase tracking-wider">
                        Held
                      </span>
                      <ExternalLink className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 3. visual Details Active Order Overlay (Carousel layout) */}
        {selectedOrderId && activeOrder && (
          <div className="absolute inset-0 z-40 bg-[var(--canvas)] flex flex-col h-full overflow-hidden">
            {/* Overlay Header */}
            <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-zinc-900/60 px-3">
              <button
                onClick={handleBackAndRelease}
                className="flex shrink-0 items-center justify-center rounded border border-[var(--border)] px-1.5 py-1.5 text-muted-foreground transition-colors hover:bg-[var(--surface-raised)] hover:text-[var(--ink)] cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
                <span className="text-xs font-semibold pr-1">Back</span>
              </button>

              <div className="flex min-w-0 flex-col text-center">
                <span className="truncate font-mono text-sm font-extrabold text-[var(--ink)] sm:text-base">
                  Order {activeOrder.displayId}
                </span>
                <span className="text-[9px] font-bold text-[var(--ink-muted)]">
                  {activeOrder.statusName} status
                </span>
              </div>

              {/* Progress counter */}
              <div className="flex items-center gap-1 select-none">
                <span className="whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] font-black text-muted-foreground">
                  {verifiedCount}/{totalItemCount} packed
                </span>
              </div>
            </div>

            {/* Carousel Item Viewport */}
            <div className="flex min-h-0 flex-1 flex-col justify-between space-y-3 overflow-y-auto px-3 py-3 sm:px-4">
              
              {/* Locked Warning */}
              {activeOrder.packingLock && activeOrder.packingLock.packerId !== currentPackerId && (
                <div className="p-2.5 rounded bg-warning-soft border border-warning/25 text-warning text-xs font-semibold flex items-center gap-2 select-none">
                  <Lock className="h-3.5 w-3.5 shrink-0 text-warning" />
                  Locked by {activeOrder.packingLock.packerName}. Actions disabled.
                </div>
              )}

              {/* Active Product Swiper Card */}
              {activeOrder.items[currentProductIdx] ? (
                (() => {
                  const item = activeOrder.items[currentProductIdx]
                  const currentVerifiedQty = verifiedRef.current[item.id] ?? 0
                  const isVerified = currentVerifiedQty === item.quantity
                  const isMultiple = item.quantity > 1
                  // Canonical hierarchy: variant → color-sibling → product.
                  // A broken/missing variant image never hides which product
                  // the packer is looking at (fallback terminates at the
                  // controlled SafeImage placeholder).
                  // P1-9: only look up a catalog entry when we have BOTH ids.
                  // Keying on `?? ''` used to silently miss and could match a
                  // catalog variant whose id was itself null, showing the
                  // wrong product's photo.
                  const catalog = (item.productId
                    ? photoCatalog?.[item.productId]
                    : undefined) as ProductImageSource | null | undefined
                  const variant = (item.variantId && catalog
                    ? catalog?.variants?.find(
                        (v) => v.id != null && v.id === item.variantId,
                      )
                    : undefined) as ProductVariantImageSource | null | undefined
                  const resolvedImg = resolveOrderItemImages(
                    catalog ?? null,
                    variant ?? null,
                  )
                  const primaryImage = mediaUrl(
                    resolvedImg.image ?? item.image,
                  )
                  const fallbackImage = mediaUrl(
                    resolvedImg.colorImage ??
                      resolvedImg.productImage ??
                      item.fallbackImage,
                  )
                  const zoomSource = primaryImage || fallbackImage

                  return (
                    <div className="flex flex-1 flex-col justify-between space-y-3">
                      {/* Product Image Box */}
                      <div className="relative h-44 w-full shrink-0 rounded bg-[var(--surface)] sm:h-56 md:h-72 border border-[var(--border)] flex items-center justify-center overflow-hidden shadow-inner">
                        <SafeImage
                          src={primaryImage}
                          fallbackSrc={fallbackImage}
                          alt=""
                          className="h-full w-full object-contain cursor-zoom-in active:scale-95 transition-transform"
                          onClick={() => zoomSource && openZoom(zoomSource, fallbackImage)}
                        />

                        {/* Zoom magnifier indicator icon */}
                        {zoomSource && (
                          <button 
                            onClick={() => zoomSource && openZoom(zoomSource, fallbackImage)}
                            className="absolute right-2 bottom-2 p-1.5 rounded bg-black/60 text-zinc-300 border border-[var(--border)] hover:text-white transition-colors cursor-pointer"
                          >
                            <Maximize2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      {/* Product details text container */}
                      <div className="flex flex-1 flex-col justify-center space-y-1.5">
                        <h3 className="text-[15px] font-black leading-tight text-[var(--ink)] sm:text-base md:text-lg">
                          {item.productName}
                        </h3>

                        <div className="flex flex-wrap gap-1.5 justify-center items-center">
                          {item.variantName && (
                            <span className="max-w-full truncate rounded border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-0.5 text-xs font-bold text-[var(--ink-muted)]">
                              {item.variantName}
                            </span>
                          )}
                          {item.sku && (
                            <span className="font-mono text-[10px] text-[var(--ink-muted)] bg-[var(--canvas)] px-2 py-0.5 rounded border border-[var(--border)] select-text selection:bg-info">
                              SKU: {item.sku}
                            </span>
                          )}
                        </div>

                        {/* Multiple Quantity warning blinks */}
                        {isMultiple && !isVerified && (
                          <div className="flex items-center justify-center gap-1.5 rounded border border-danger/30 bg-danger-soft px-3 py-2 text-center text-[11px] font-extrabold text-danger animate-pulse select-none sm:text-xs">
                            <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
                            PACK {item.quantity} ITEMS! MULTIPLE QUANTITY DETECTED.
                          </div>
                        )}

                        {/* Strict Scan Guide banner */}
                        {!isVerified && (
                          <div className="flex items-center justify-center gap-1.5 rounded border border-success/30 bg-success-soft px-3 py-2 text-center text-[11px] font-extrabold text-success animate-pulse select-none sm:text-xs">
                            <Scan className="h-4.5 w-4.5 shrink-0 text-success" />
                            {verificationMode === 'strict_scan' 
                              ? "SCAN PRODUCT SKU BARCODE TO PACK" 
                              : "SCAN BARCODE OR TAP BUTTON TO PACK"
                            }
                          </div>
                        )}
                      </div>

                      {/* Giant Qty Status Widget */}
                      <div className="flex items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--surface)] p-3">
                        <span className="text-xs font-black text-muted-foreground uppercase tracking-wider select-none">
                          Items to Pack
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className={`rounded border px-3 py-1 text-xl font-black select-none ${
                            isVerified
                              ? 'bg-green-600/10 border-green-500 text-success'
                              : isMultiple
                                ? 'bg-warning-soft border-amber-500 text-amber-500'
                                : 'bg-info-soft border-info text-blue-500'
                          }`}>
                            {currentVerifiedQty} / {item.quantity}
                          </span>
                        </div>
                      </div>

                      {/* Verification click off button */}
                      <div>
                        <button
                          onClick={() => handleToggleVerify(item.id)}
                          className={`flex h-11 w-full items-center justify-center gap-2 rounded px-3 text-sm font-extrabold shadow transition-all active:scale-[0.98] md:text-base ${
                            isVerified
                              ? 'bg-green-600 hover:bg-green-700 text-white cursor-pointer'
                              : verificationMode === 'strict_scan'
                                ? 'bg-[var(--canvas)] border border-[var(--border)] text-muted-foreground cursor-not-allowed opacity-70'
                                : 'bg-[var(--surface)] border border-[var(--border)] text-foreground hover:bg-[var(--surface-raised)] cursor-pointer'
                          }`}
                        >
                          {isVerified ? (
                            <>
                              <Check className="h-4 w-4 stroke-[3]" />
                              Verified & Packed
                            </>
                          ) : verificationMode === 'strict_scan' ? (
                            <>
                              <Scan className="h-4 w-4 text-[var(--ink-muted)] animate-pulse" />
                              Scan Barcode to Verify ({currentVerifiedQty}/{item.quantity})
                            </>
                          ) : (
                            <>
                              <Check className="h-4 w-4 stroke-[3] text-[var(--ink-muted)] animate-pulse" />
                              Verify 1 Piece ({currentVerifiedQty}/{item.quantity})
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  )
                })()
              ) : (
                <div className="text-muted-foreground text-sm">No items in this order.</div>
              )}

              {/* Slider Navigation arrows */}
              {activeOrder.items.length > 1 && (
                <div className="flex shrink-0 items-center justify-between rounded bg-zinc-900/10 px-1.5 py-1 select-none">
                  <button
                    disabled={currentProductIdx === 0}
                    onClick={() => setCurrentProductIdx(prev => prev - 1)}
                    className="shrink-0 rounded border border-[var(--border)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--surface-raised)] disabled:opacity-30 cursor-pointer"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span className="min-w-0 truncate px-1 text-center text-[11px] font-semibold text-[var(--ink-muted)] sm:text-xs">
                    Product {currentProductIdx + 1} of {activeOrder.items.length} ({totalItemCount} total items)
                  </span>
                  <button
                    disabled={currentProductIdx === activeOrder.items.length - 1}
                    onClick={() => setCurrentProductIdx(prev => prev + 1)}
                    className="shrink-0 rounded border border-[var(--border)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--surface-raised)] disabled:opacity-30 cursor-pointer"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              )}

              {/* Toggle Customer Info Panel */}
              <div className="shrink-0 overflow-hidden rounded border border-[var(--border)] bg-zinc-900/20">
                <button
                  onClick={() => setShowCustomerDetails(!showCustomerDetails)}
                  className="flex w-full items-center justify-between px-3 py-2.5 text-[11px] font-extrabold uppercase tracking-wider text-muted-foreground transition-all hover:text-[var(--ink)] cursor-pointer"
                >
                  <span className="flex items-center gap-1.5">
                    <Info className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    Customer & courier metadata
                  </span>
                  <span className="text-xs font-semibold text-blue-500">
                    {showCustomerDetails ? 'Hide' : 'View'}
                  </span>
                </button>

                {showCustomerDetails && (
                  <div className="space-y-1.5 border-t border-[var(--border)] bg-zinc-900/10 px-3 py-3 text-start text-xs text-[var(--ink-muted)] select-text">
                    {/* D-A: queue customer is snapshot-mapped; helpers read snapshot first. */}
                    <p><span className="text-[var(--ink-muted)] font-bold select-none">Name:</span> {getCustomerDisplayName(activeOrder) === 'Guest' ? 'Guest User' : getCustomerDisplayName(activeOrder)}</p>
                    <p><span className="text-[var(--ink-muted)] font-bold select-none">Phone:</span> {getCustomerPhone(activeOrder) || 'N/A'}</p>
                    <p><span className="text-[var(--ink-muted)] font-bold select-none">Created Date:</span> {new Date(activeOrder.createdAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</p>
                    <p><span className="text-[var(--ink-muted)] font-bold select-none">Order Status:</span> {activeOrder.statusName}</p>
                  </div>
                )}
              </div>
            </div>

            {/* Giant Sticky actions drawer footer */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] bg-zinc-900/60 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] select-none">
              <div className="flex gap-2">
                {/* Print */}
                <button
                  onClick={() => window.open(appHref(`/op/print/sticker/${activeOrder.id}`), '_blank', 'noopener,noreferrer')}
                  className="shrink-0 rounded border border-[var(--border)] bg-[var(--canvas)] p-3 text-muted-foreground hover:text-[var(--ink)] cursor-pointer"
                  title="Print sticker label"
                >
                  <Printer className="h-4 w-4" />
                </button>
                {/* Hold */}
                <button
                  onClick={() => handleHold(activeOrder.id)}
                  className="shrink-0 rounded border border-[var(--border)] bg-[var(--canvas)] p-3 text-warning hover:text-warning cursor-pointer"
                  title="Put order on hold"
                >
                  <AlertTriangle className="h-4 w-4" />
                </button>
              </div>

              {/* Giant packed done button */}
              <button
                disabled={
                  markDone.isPending ||
                  (activeOrder.packingLock
                    ? activeOrder.packingLock.packerId !== currentPackerId
                    : false)
                }
                onClick={() => handleDone(activeOrder.id)}
                className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded px-3 text-sm font-extrabold text-[var(--ink)] shadow transition-all cursor-pointer active:scale-[0.98] disabled:opacity-60 ${
                  isAllVerified
                    ? 'bg-green-600 hover:bg-green-700 text-white animate-pulse-subtle'
                    : 'bg-[var(--surface-raised)] hover:bg-[var(--surface-raised)] text-[var(--ink-muted)] border border-zinc-700/50'
                }`}
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span className="truncate whitespace-nowrap">Complete Pack (Done)</span>
              </button>
            </div>
          </div>
        )}
      </main>

      {/* 4. Bottom Tab Bar Navigation panel */}
      {!selectedOrderId && (
        <nav className="flex shrink-0 items-stretch justify-around border-t border-[var(--border)] bg-[var(--surface)] pb-[env(safe-area-inset-bottom)] select-none">
          {/* Tab 1: Scanner */}
          <button
            onClick={() => setActiveTab('scan')}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 py-2 cursor-pointer transition-colors ${
              activeTab === 'scan' ? 'text-blue-500 font-bold' : 'text-[var(--ink-muted)] hover:text-muted-foreground'
            }`}
          >
            <Camera className="h-[18px] w-[18px] shrink-0" />
            <span className="max-w-full truncate text-[10px] leading-tight">Scan & Pack</span>
          </button>

          {(queueCount > 0 || activeTab === 'queue') && (
            <button onClick={() => setActiveTab('queue')} aria-current={activeTab === 'queue' ? 'page' : undefined}
              className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 py-2 cursor-pointer transition-colors ${activeTab === 'queue' ? 'text-blue-500 font-bold' : 'text-[var(--ink-muted)]'}`}>
              <Package className="h-[18px] w-[18px] shrink-0" />
              <span className="max-w-full truncate text-[10px] leading-tight">Queue ({queueCount})</span>
            </button>
          )}
          {/* Tab 2: Packed Logs */}
          <button
            onClick={() => setActiveTab('packed')}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 py-2 cursor-pointer transition-colors ${
              activeTab === 'packed' ? 'text-blue-500 font-bold' : 'text-[var(--ink-muted)] hover:text-muted-foreground'
            }`}
          >
            <CheckCircle2 className="h-[18px] w-[18px] shrink-0" />
            <span className="max-w-full truncate text-[10px] leading-tight">Packed ({packedCount})</span>
          </button>

          {/* Tab 3: Held Logs */}
          <button
            onClick={() => setActiveTab('held')}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 py-2 cursor-pointer transition-colors ${
              activeTab === 'held' ? 'text-blue-500 font-bold' : 'text-[var(--ink-muted)] hover:text-muted-foreground'
            }`}
          >
            <AlertTriangle className="h-[18px] w-[18px] shrink-0" />
            <span className="max-w-full truncate text-[10px] leading-tight">Held ({heldCount})</span>
          </button>
        </nav>
      )}

      {/* 5. MODAL: Packed Log details viewer */}
      {viewedPackedOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs select-text" onClick={() => setViewedPackedOrder(null)}>
          <div className="w-full max-w-md space-y-3 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center border-b border-[var(--border)] pb-2.5">
              <span className="font-mono font-bold text-[var(--ink)]">Packed Details {viewedPackedOrder.displayId}</span>
              <button onClick={() => setViewedPackedOrder(null)} className="p-1 rounded-full hover:bg-[var(--surface-raised)] text-[var(--ink-muted)] select-none cursor-pointer">
                <X className="h-4.5 w-4.5" />
              </button>
            </div>
            <div className="text-xs space-y-2 text-[var(--ink-muted)] text-start">
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Order status:</span> <span className="text-success font-semibold uppercase">Packed</span></p>
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Packed Timestamp:</span> {new Date(viewedPackedOrder.updatedAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</p>
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Packer user:</span> {viewedPackedOrder.packerName}</p>
            </div>
            <div className="border-t border-[var(--border)] pt-2 text-start select-none">
              <button 
                onClick={() => setViewedPackedOrder(null)}
                className="h-10 w-full rounded bg-[var(--surface-raised)] text-xs font-semibold hover:bg-[var(--surface-raised)] text-[var(--ink)] cursor-pointer"
              >
                Close Logs
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6. MODAL: Held Log details viewer with Resume */}
      {viewedHeldOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs select-text" onClick={() => setViewedHeldOrder(null)}>
          <div className="w-full max-w-md space-y-3 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center border-b border-[var(--border)] pb-2.5">
              <span className="font-mono font-bold text-[var(--ink)]">Held Details {viewedHeldOrder.displayId}</span>
              <button onClick={() => setViewedHeldOrder(null)} className="p-1 rounded-full hover:bg-[var(--surface-raised)] text-muted-foreground select-none cursor-pointer">
                <X className="h-4.5 w-4.5" />
              </button>
            </div>
            <div className="text-xs space-y-2 text-[var(--ink-muted)] text-start">
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Order Status:</span> <span className="text-warning font-semibold uppercase">Packing Hold</span></p>
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Total Items:</span> {viewedHeldOrder.totalItems}</p>
              <p><span className="text-[var(--ink-muted)] font-bold select-none">Hold Timestamp:</span> {new Date(viewedHeldOrder.createdAt).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })}</p>
              {viewedHeldOrder.customer && (
                <>
                  <p><span className="text-[var(--ink-muted)] font-bold select-none">Customer Name:</span> {getCustomerDisplayName(viewedHeldOrder)}</p>
                  <p><span className="text-[var(--ink-muted)] font-bold select-none">Phone:</span> {getCustomerPhone(viewedHeldOrder) || 'N/A'}</p>
                </>
              )}
            </div>
            <div className="flex gap-2.5 border-t border-[var(--border)] pt-3 select-none">
              <button 
                onClick={() => setViewedHeldOrder(null)}
                className="h-10 flex-1 rounded border border-[var(--border)] bg-[var(--surface-raised)] text-xs font-semibold hover:bg-[var(--surface-raised)] text-[var(--ink-muted)] cursor-pointer"
              >
                Close
              </button>
              <button 
                onClick={() => {
                  const ordId = viewedHeldOrder.id
                  setViewedHeldOrder(null)
                  // P2-1: the order may no longer be in the polled queue —
                  // don't call openAndSelect(undefined) and throw.
                  const qItem = queue.find(q => q.id === ordId)
                  if (qItem) {
                    openAndSelect(qItem)
                  } else {
                    toast.error("This order is no longer in the packing queue.")
                  }
                }}
                className="h-10 flex-1 rounded bg-amber-500 text-xs font-extrabold hover:bg-amber-600 text-white cursor-pointer"
              >
                Resume Packing
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Full-screen Image zoom overlay */}
      {zoomImage && (
        <div className="fixed inset-0 z-50 bg-black flex items-center justify-center p-4 select-none" onClick={() => setZoomImage(null)}>
          <button 
            onClick={() => setZoomImage(null)}
            className="absolute right-4 top-4 p-2 rounded-full bg-[var(--surface)] border border-[var(--border)] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer"
          >
            <X className="h-6 w-6" />
          </button>
          <SafeImage src={zoomImage.src} fallbackSrc={zoomImage.fallbackSrc} alt="" className="max-h-full max-w-full rounded object-contain shadow-2xl" />
        </div>
      )}

      {/* Hold Modal overlays */}
      {holdOrderId && (
        <HoldModal
          orderId={holdOrderId}
          onClose={() => setHoldOrderId(null)}
          onSubmit={handleHoldSubmit}
          isSubmitting={markHold.isPending}
        />
      )}
    </div>
  )
}
