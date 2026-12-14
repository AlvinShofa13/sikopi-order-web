<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useOrderStore } from '@/stores/orderStore'
import { useAdminStore } from '@/stores/adminStore'
import AppIcon from '@/components/icons/AppIcon.vue'
import AdminPosPanel from '@/components/AdminPosPanel.vue'
import { api } from '@/services/api'
import { formatRupiah, isCustomImage, createToast, parseBundleItems, bundleContentsLabel, bundleSavings, parseVariants, parseVariantGroups, variantsLabel } from '@/utils/format'
import { orderStatusText, pickupReminderText, waLink } from '@/utils/wa'
import { topMenus, paymentBreakdown, ordersToCsv, downloadFromUrl, isOrderCancelled, itemRevenue, matchesBatchFilter } from '@/utils/salesAnalytics'
import { isBluetoothSupported, printReceiptViaBluetooth, getSavedPrinterName, forgetBluetoothPrinter } from '@/utils/bluetoothPrinter'
import { generateDynamicQrisPayload, generateQrisDataUrl, getQrisImageUrl } from '@/utils/qris'

const router = useRouter()
const store = useOrderStore()
const adminStore = useAdminStore()

// Login form state (never prefill credentials)
const inputEmail = ref('')
const inputPassword = ref('')
const loginError = ref('')
const isLoggingIn = ref(false)

// Dashboard state
const searchQuery = ref('')
const selectedBatchFilter = ref('all')
const batchList = ref([])
const selectedOrder = ref(null)
const isPrinting = ref(false)
const printMessage = ref('')
const { toastMessage, toastType, showToast } = createToast()
const copied = ref(false)
const activeTab = ref('orders') // 'orders' | 'pos' | 'menus' | 'mode' | 'analisis' | 'branding'

// Bluetooth printing & paper configuration
const paperWidth = ref(32) // 32 = 58mm, 48 = 80mm
const tearDelaySeconds = ref(7) // Jeda 7 detik antara struk dapur & struk pelanggan
const isWaitingTear = ref(false)
const tearCountdown = ref(7)
const savedPrinterName = ref('')
let tearResolveFn = null

// Menu management form modal state
const showMenuModal = ref(false)
const isEditingMenu = ref(false)
const isUploadingImage = ref(false)
const imageFileInputRef = ref(null)
const showUrlInput = ref(false)
const menuForm = ref({
  id: '',
  name: '',
  category: 'Kopi Pilihan',
  description: '',
  price: 1,
  image: '',
  is_available: true
})

// Realtime Synchronization & Audio Chime
const isRealtimeActive = ref(false)
const serverError = ref(null) // { title, detail } saat HTTP polling ke backend gagal (non-401)
const wsDisconnected = ref(false)
const isRetryingConnection = ref(false)
let wsClient = null
let wsReconnectTimer = null
let wsFailCount = 0
let pollTimer = null
let prevOrderCount = 0

const connectionIssue = computed(() => {
  if (serverError.value) {
    return {
      type: 'error',
      title: serverError.value.title,
      message: serverError.value.detail
    }
  }
  if (wsDisconnected.value) {
    return {
      type: 'warning',
      title: 'Koneksi Realtime (WebSocket) Terputus',
      message: 'Notifikasi pesanan instan sedang terputus — data sementara tetap disinkronkan otomatis tiap 3 detik. Klik "Sambungkan Ulang" atau muat ulang halaman jika berlanjut.'
    }
  }
  return null
})

function playNewOrderChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) return
    const ctx = new AudioCtx()
    const now = ctx.currentTime
    
    // First tone (D5)
    const osc1 = ctx.createOscillator()
    const gain1 = ctx.createGain()
    osc1.type = 'sine'
    osc1.frequency.setValueAtTime(587.33, now)
    gain1.gain.setValueAtTime(0.2, now)
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.28)
    osc1.connect(gain1)
    gain1.connect(ctx.destination)
    osc1.start(now)
    osc1.stop(now + 0.28)

    // Second tone (A5)
    const osc2 = ctx.createOscillator()
    const gain2 = ctx.createGain()
    osc2.type = 'sine'
    osc2.frequency.setValueAtTime(880, now + 0.12)
    gain2.gain.setValueAtTime(0.25, now + 0.12)
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.5)
    osc2.connect(gain2)
    gain2.connect(ctx.destination)
    osc2.start(now + 0.12)
    osc2.stop(now + 0.5)
  } catch {
    // Browser audio autoplay restrictions caught safely
  }
}

function connectWebSocket() {
  if (!adminStore.isAuthenticated) return
  try {
    if (wsClient) {
      wsClient.onclose = null
      wsClient.onerror = null
      wsClient.close()
      wsClient = null
    }

    const wsToken = adminStore.authToken || (typeof localStorage !== 'undefined' ? localStorage.getItem('sikopi_admin_token') : '') || ''
    if (!wsToken) return
    const wsUrl = api.orders.wsUrl(wsToken)

    wsClient = new WebSocket(wsUrl)

    wsClient.onopen = () => {
      const wasDisconnected = wsDisconnected.value
      isRealtimeActive.value = true
      wsFailCount = 0
      wsDisconnected.value = false
      if (wasDisconnected && !serverError.value) {
        showToast('Koneksi realtime kembali terhubung.', 'success')
      }
    }

    wsClient.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data)
        if (data.event === 'NEW_ORDER' && data.order) {
          const isNew = store.handleIncomingOrder(data.order)
          if (isNew) {
            playNewOrderChime()
            showToast(`🔔 Pesanan Baru Masuk! #${data.order.orderId} (${data.order.customer?.name || 'Pelanggan'})`, 'success')
          }
        } else if (data.event === 'STATUS_UPDATED' && data.order) {
          const idx = store.orderHistory.findIndex(o => o.orderId === data.order.orderId)
          if (idx !== -1) {
            store.orderHistory[idx] = data.order
          }
          if (selectedOrder.value && selectedOrder.value.orderId === data.order.orderId) {
            selectedOrder.value = data.order
          }
        }
      } catch {
        // ignore non-json messages
      }
    }

    wsClient.onclose = (event) => {
      isRealtimeActive.value = false
      // 4401 = sesi admin tidak valid: bersihkan sesi dan hentikan reconnect.
      if (event && event.code === 4401) {
        adminStore.clearSession({
          expired: true,
          message: 'Sesi realtime admin ditolak oleh server (kode 4401). Token sesi sudah berakhir atau database server berubah — silakan login ulang.'
        })
        return
      }
      if (adminStore.isAuthenticated) {
        wsFailCount += 1
        if (wsFailCount >= 2) {
          wsDisconnected.value = true
        }
        if (wsReconnectTimer) clearTimeout(wsReconnectTimer)
        wsReconnectTimer = setTimeout(connectWebSocket, 3000)
      }
    }

    wsClient.onerror = () => {
      isRealtimeActive.value = false
    }
  } catch {
    isRealtimeActive.value = false
  }
}

async function syncRealtimeOrders() {
  if (!adminStore.isAuthenticated) return
  const res = await store.refreshOrdersFromDB()
  if (!adminStore.isAuthenticated) return

  if (res && !res.ok) {
    if (res.status !== 401) {
      const wasHealthy = !serverError.value
      const isServerFault = typeof res.status === 'number' && res.status >= 500
      serverError.value = {
        title: isServerFault
          ? `Server Backend Bermasalah (HTTP ${res.status})`
          : 'Koneksi ke Server Backend Terputus',
        detail: isServerFault
          ? `Gagal memuat data pesanan (${res.error || 'Kesalahan server'}). Periksa layanan backend FastAPI, lalu klik "Sambungkan Ulang".`
          : `Tidak dapat menjangkau server (${res.error || 'Jaringan terputus'}). Pastikan server backend & koneksi internet/Tailscale aktif, lalu klik "Sambungkan Ulang".`
      }
      if (wasHealthy) {
        showToast(serverError.value.title + '. Cek koneksi backend.', 'error')
      }
    }
    return
  }

  if (serverError.value) {
    serverError.value = null
    showToast('Koneksi ke server kembali normal.', 'success')
  }

  const newCount = store.orderHistory.length
  if (prevOrderCount > 0 && newCount > prevOrderCount) {
    playNewOrderChime()
    showToast('🔔 Pesanan Baru Masuk!', 'success')
  }
  prevOrderCount = newCount
}

async function retryBackendConnection() {
  if (!adminStore.isAuthenticated || isRetryingConnection.value) return
  isRetryingConnection.value = true
  try {
    wsFailCount = 0
    connectWebSocket()
    await syncRealtimeOrders()
    if (adminStore.isAuthenticated) {
      await Promise.all([fetchModeSettings(), refreshWaStatus()])
    }
  } finally {
    isRetryingConnection.value = false
  }
}

function startRealtimeSync() {
  if (!adminStore.isAuthenticated) return
  serverError.value = null
  wsDisconnected.value = false
  wsFailCount = 0
  connectWebSocket()
  syncRealtimeOrders()
  // 3-second heartbeat polling fallback for guaranteed sync
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(syncRealtimeOrders, 3000)
}

function stopRealtimeSync() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (wsClient) {
    wsClient.onclose = null
    wsClient.onerror = null
    wsClient.close()
    wsClient = null
  }
  isRealtimeActive.value = false
  wsDisconnected.value = false
  wsFailCount = 0
}

watch(() => adminStore.isAuthenticated, (authed, wasAuthed) => {
  if (wasAuthed && !authed) {
    stopRealtimeSync()
    serverError.value = null
    if (waPollTimer.value) {
      clearInterval(waPollTimer.value)
      waPollTimer.value = null
    }
    waPollIntervalMs.value = 0
    if (adminStore.sessionExpired) {
      loginError.value = ''
      showToast('Sesi admin berakhir atau tidak valid. Silakan login ulang.', 'error')
    }
  }
})

function handleVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible' && adminStore.isAuthenticated) {
    refreshWaStatus()
  }
}

onMounted(() => {
  savedPrinterName.value = getSavedPrinterName()
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
  if (adminStore.isAuthenticated) {
    store.fetchMenuFromAPI()
    store.fetchCategories()
    store.refreshOrdersFromDB()
    fetchModeSettings()
    refreshWaStatus()
    startRealtimeSync()
  }
})

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  stopRealtimeSync()
  if (waPollTimer.value) {
    clearInterval(waPollTimer.value)
    waPollTimer.value = null
  }
})

// Data Computeds
const orderHistory = computed(() => store.orderHistory)
const menuItems = computed(() => store.menuItems)

// ---- Sales analytics (server stats preferred, local fallback) ----
// Visual murni CSS (rank bars + legend); tanpa chart lib.
const salesStats = ref(null)
const statsLoading = ref(false)
const isExporting = ref(false)

const analyticsTopMenus = computed(() => {
  if (salesStats.value && Array.isArray(salesStats.value.top_menus)) return salesStats.value.top_menus
  return topMenus(orderHistory.value, 10)
})

const analyticsPayments = computed(() => {
  if (salesStats.value && Array.isArray(salesStats.value.payment_methods)) return salesStats.value.payment_methods
  return paymentBreakdown(orderHistory.value)
})

const topMenuMaxQty = computed(() => Math.max(1, ...analyticsTopMenus.value.map(m => m.qty || 0)))

const adminRatings = ref({ average: 0, total: 0, ratings: [] })

function parseOrderItemNotes(raw) {
  const text = String(raw || '').trim()
  if (!text) return { variants: [], note: '' }

  // Tangkap blok [Varian: ...] meski di dalamnya terdapat kurung siku [Nama Produk]
  const match = text.match(/\[Varian:\s*(.+?)\](?=\s*(?:\[|$))/)
  let variants = []
  let rest = text
  if (match) {
    rest = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim()
    const inner = match[1].replace(/\s*\(\+Rp[\d.]+\)\s*$/, '').trim()
    variants = inner
      .split(',')
      .map((part) => {
        let s = part.trim().replace(/^\[[^\]]+\]\s*/, '')
        const colonIdx = s.indexOf(':')
        if (colonIdx !== -1) s = s.slice(colonIdx + 1).trim()
        return s
      })
      .filter(Boolean)
  }
  return { variants, note: rest }
}

async function fetchSalesStats() {
  statsLoading.value = true
  try {
    const [statsRes, ratingsRes] = await Promise.all([
      api.orders.getStats(),
      api.orders.getRatings()
    ])
    if (statsRes.ok) salesStats.value = statsRes.data
    if (ratingsRes.ok && ratingsRes.data) adminRatings.value = ratingsRes.data
  } catch {
    // fallback lokal via computed
  } finally {
    statsLoading.value = false
  }
}

function openAnalyticsTab() {
  activeTab.value = 'analisis'
  fetchSalesStats()
}

async function handleExport(format) {
  const stamp = new Date().toISOString().slice(0, 10)
  const filename = `penjualan-sikopi-${stamp}.${format}`
  isExporting.value = true
  try {
    const adminToken = (typeof localStorage !== 'undefined' ? localStorage.getItem('sikopi_admin_token') : '') || ''
    const res = await fetch(api.orders.exportUrl(format), {
      headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {}
    })
    if (!res.ok) throw new Error(`Server ${res.status}`)
    downloadFromUrl(URL.createObjectURL(await res.blob()), filename)
    showToast(`File ${filename} berhasil diunduh.`)
  } catch {
    if (format === 'csv') {
      // Fallback lokal: rakit CSV dari data yang sudah ada
      downloadFromUrl(URL.createObjectURL(new Blob([ordersToCsv(filteredOrders.value)], { type: 'text/csv;charset=utf-8' })), filename)
      showToast('Server tidak terjangkau, CSV dirakit dari data lokal.')
    } else {
      showToast('Gagal mengunduh Excel dari server. Pastikan backend berjalan.', 'error')
    }
  } finally {
    isExporting.value = false
  }
}

const activeOrderHistory = computed(() => {
  return orderHistory.value.filter(ord => !isOrderCancelled(ord))
})

// Pendapatan per item di tab Analisis: paket bundel diuraikan ke item penyusunnya
// (lihat itemRevenue), bisa difilter per batch / on-site.
const analisisBatchFilter = ref('all')
const analisisBatchOrders = computed(() => {
  return activeOrderHistory.value.filter(ord => matchesBatchFilter(ord, analisisBatchFilter.value))
})
const itemRevenueRows = computed(() => itemRevenue(analisisBatchOrders.value, menuItems.value))
const itemRevenueTotal = computed(() => itemRevenueRows.value.reduce((sum, r) => sum + r.revenue, 0))
const itemRevenueMax = computed(() => Math.max(1, ...itemRevenueRows.value.map(r => r.revenue)))

const cancelledOrderHistory = computed(() => {
  return orderHistory.value.filter(ord => isOrderCancelled(ord))
})

const totalRevenue = computed(() => {
  return activeOrderHistory.value.reduce((sum, ord) => sum + (ord.breakdown?.total || 0), 0)
})

const cancelledOrdersCount = computed(() => cancelledOrderHistory.value.length)

const cancelledRevenue = computed(() => {
  return cancelledOrderHistory.value.reduce((sum, ord) => sum + (ord.breakdown?.total || 0), 0)
})

const totalPortionsSold = computed(() => {
  return activeOrderHistory.value.reduce((sum, ord) => {
    return sum + (ord.items?.reduce((s, it) => s + (it.quantity || 1), 0) || 0)
  }, 0)
})

const unpaidActiveOrdersCount = computed(() => {
  return activeOrderHistory.value.filter(o => !o.payment?.paid).length
})

const ORDERS_PER_PAGE = 10
const currentOrderPage = ref(1)

const onsiteOrdersCount = computed(() => {
  return orderHistory.value.filter(ord => !ord.batch?.id).length
})

const batchFilterOptions = computed(() => {
  const countsByBatchId = new Map()
  for (const ord of orderHistory.value) {
    if (ord.batch?.id != null) {
      const key = String(ord.batch.id)
      countsByBatchId.set(key, (countsByBatchId.get(key) || 0) + 1)
    }
  }

  const options = []
  const seen = new Set()

  // Prioritaskan urutan resmi dari daftar batch (terbaru di atas)
  for (const b of batchList.value || []) {
    if (b?.id == null) continue
    const key = String(b.id)
    if (seen.has(key)) continue
    seen.add(key)
    options.push({
      id: b.id,
      name: b.name || `Batch #${b.id}`,
      status: b.status || '',
      count: countsByBatchId.get(key) || 0
    })
  }

  // Sertakan batch yang muncul di riwayat pesanan jika belum ada di batchList
  for (const ord of orderHistory.value) {
    if (ord.batch?.id == null) continue
    const key = String(ord.batch.id)
    if (seen.has(key)) continue
    seen.add(key)
    options.push({
      id: ord.batch.id,
      name: ord.batch.name || `Batch #${ord.batch.id}`,
      status: '',
      count: countsByBatchId.get(key) || 0
    })
  }

  return options
})

const filteredOrders = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  const batchFilter = selectedBatchFilter.value

  return orderHistory.value.filter(ord => {
    if (!matchesBatchFilter(ord, batchFilter)) return false

    if (!query) return true
    return ord.orderId.toLowerCase().includes(query) ||
      (ord.customer?.name || '').toLowerCase().includes(query) ||
      (ord.customer?.phone || '').includes(query) ||
      (ord.batch?.name || '').toLowerCase().includes(query) ||
      (ord.payment?.label || '').toLowerCase().includes(query)
  })
})

const totalOrderPages = computed(() => {
  return Math.max(1, Math.ceil(filteredOrders.value.length / ORDERS_PER_PAGE))
})

const paginatedOrders = computed(() => {
  const start = (currentOrderPage.value - 1) * ORDERS_PER_PAGE
  return filteredOrders.value.slice(start, start + ORDERS_PER_PAGE)
})

const orderPageStart = computed(() => {
  return filteredOrders.value.length === 0 ? 0 : (currentOrderPage.value - 1) * ORDERS_PER_PAGE + 1
})

const orderPageEnd = computed(() => {
  return Math.min(currentOrderPage.value * ORDERS_PER_PAGE, filteredOrders.value.length)
})

const visibleOrderPages = computed(() => {
  const total = totalOrderPages.value
  const current = currentOrderPage.value
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1)
  }
  const pages = [1]
  const start = Math.max(2, current - 1)
  const end = Math.min(total - 1, current + 1)
  if (start > 2) pages.push('...')
  for (let p = start; p <= end; p++) pages.push(p)
  if (end < total - 1) pages.push('...')
  pages.push(total)
  return pages
})

function goToOrderPage(page) {
  if (typeof page !== 'number') return
  currentOrderPage.value = Math.min(Math.max(1, page), totalOrderPages.value)
}

watch([searchQuery, selectedBatchFilter], () => {
  currentOrderPage.value = 1
})

watch(totalOrderPages, (maxPage) => {
  if (currentOrderPage.value > maxPage) {
    currentOrderPage.value = maxPage
  }
})

async function handleLogin() {
  loginError.value = ''
  isLoggingIn.value = true

  const res = await adminStore.login(inputEmail.value, inputPassword.value)
  isLoggingIn.value = false

  if (!res.success) {
    loginError.value = res.message
    return
  }

  store.fetchMenuFromAPI()
  store.refreshOrdersFromDB()
  fetchModeSettings()
  refreshWaStatus()
  startRealtimeSync()
  showToast('Selamat datang di Panel Admin & Kasir SIKopi!')
}

function handleLogout() {
  stopRealtimeSync()
  if (waPollTimer.value) {
    clearInterval(waPollTimer.value)
    waPollTimer.value = null
  }
  waPollIntervalMs.value = 0
  adminStore.logout()
  showToast('Anda telah keluar dari sesi admin.')
}

// ---- Mode operasional (saling eksklusif) & batch Open PO ----
const modeSaving = ref(false)
const batchForm = ref({ name: '', orderDeadline: '', pickupDate: '', notes: '', activateNow: true })
const editingBatchId = ref(null)
const isCreatingBatch = ref(false)

async function fetchModeSettings() {
  await store.fetchPublicSettings()
  pauseMsgInput.value = store.pauseMessage || ''
  pickupLocationInput.value = store.pickupLocation || ''
  const res = await api.preorder.listBatches()
  if (res.ok && Array.isArray(res.data)) batchList.value = res.data
}

const pickupLocationInput = ref('')
const pickupLocationSaving = ref(false)

async function savePickupLocation() {
  pickupLocationSaving.value = true
  const res = await store.updatePickupLocation(pickupLocationInput.value.trim())
  pickupLocationSaving.value = false
  if (!res.ok) {
    showToast(res.error || 'Gagal menyimpan lokasi pengambilan.', 'error')
    return
  }
  showToast('Lokasi pengambilan berhasil disimpan dan dipakai di pesan WA pelanggan.')
}

const pauseSaving = ref(false)
const pauseMsgInput = ref('')

async function toggleOrderingPause() {
  pauseSaving.value = true
  const nextPaused = !store.orderingPaused
  const res = await store.setOrderingPause(nextPaused, pauseMsgInput.value.trim() || null)
  pauseSaving.value = false
  if (!res.ok) {
    showToast(res.error || 'Gagal mengubah status jeda pemesanan.', 'error')
    return
  }
  showToast(
    nextPaused
      ? 'Pemesanan web dijeda (pelanggan tetap bisa melihat-lihat menu).'
      : 'Pemesanan web dibuka kembali!'
  )
}

const recapBatch = ref(null)
const recapData = ref(null)
const recapLoading = ref(false)

async function loadRecap(meta, fetcher) {
  recapBatch.value = meta
  recapData.value = null
  recapLoading.value = true
  const res = await fetcher()
  recapLoading.value = false
  if (!res.ok) {
    showToast(res.error || 'Gagal memuat rekap pesanan.', 'error')
    recapBatch.value = null
    return
  }
  recapData.value = res.data
}

function openBatchRecap(batch) {
  return loadRecap(batch, () => api.preorder.getBatchRecap(batch.id))
}

function openOnsiteRecap() {
  return loadRecap({ id: null, name: 'On-site (Belum Selesai)' }, () => api.preorder.getOnsiteRecap())
}

function closeBatchRecap() {
  recapBatch.value = null
  recapData.value = null
}

function buildChefRecapText() {
  if (!recapData.value) return ''
  const { batch, pickup_location: pickupLoc, summary, items_summary: items, chef_totals: chefTotals, orders } = recapData.value
  const activeOrders = (orders || []).filter((o) => o.orderStatus !== 'Batal' && o.orderStatus !== 'Dibatalkan')
  const nowWib = new Date().toLocaleString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta'
  })

  const lines = [
    `*REKAP PRODUKSI — ${batch.name}*`,
    pickupLoc ? `Lokasi Pengambilan: ${pickupLoc}` : null,
    `Per: ${nowWib} WIB`,
    `Total Pesanan: ${summary.total_orders} | Total Item: ${summary.total_items_qty} pcs`
  ]

  function appendCustomerSection(sectionTitle, targetGroup) {
    lines.push('', sectionTitle)
    let hasRows = false
    for (const ord of activeOrders) {
      const sourceItems = Array.isArray(ord.production_items) && ord.production_items.length > 0
        ? ord.production_items
        : (ord.items || [])
      const matched = sourceItems.filter((it) => {
        const g = it.group || 'makanan'
        return targetGroup === 'minuman' ? g === 'minuman' : g !== 'minuman'
      })
      if (matched.length === 0) continue
      hasRows = true
      lines.push(`${ord.customerName}:`)
      for (const it of matched) {
        let details = ''
        if (Array.isArray(it.variants) || 'note' in it) {
          details = [...(it.variants || []), it.note || ''].filter(Boolean).join(', ')
        } else {
          const parsed = parseOrderItemNotes(it.notes)
          details = [...parsed.variants, parsed.note].filter(Boolean).join(', ')
        }
        lines.push(`- ${it.quantity}x ${it.name}${details ? ` (${details})` : ''}`)
      }
      lines.push('')
    }
    if (!hasRows) {
      lines.push(`- (Tidak ada ${targetGroup})`)
    } else if (lines[lines.length - 1] === '') {
      lines.pop()
    }
  }

  appendCustomerSection('===== MINUMAN =====', 'minuman')
  appendCustomerSection('===== MAKANAN =====', 'makanan')

  const totalsList = Array.isArray(chefTotals) && chefTotals.length > 0 ? chefTotals : (items || [])
  lines.push('', '===== TOTAL =====')
  if (totalsList.length === 0) {
    lines.push('- (Belum ada item)')
  } else {
    for (const it of totalsList) {
      lines.push(`${it.name}: ${it.total_qty}`)
    }
  }
  return lines.filter((l) => l !== null).join('\n')
}

async function copyBatchRecapText() {
  const txt = buildChefRecapText()
  if (!txt) return
  try {
    await navigator.clipboard.writeText(txt)
    showToast('Rekap pesanan (Makanan & Minuman) disalin ke clipboard.')
  } catch {
    showToast('Gagal menyalin rekap.', 'error')
  }
}

function sendBatchRecapToWaGroup() {
  const txt = buildChefRecapText()
  if (!txt) return
  window.open(`https://wa.me/?text=${encodeURIComponent(txt)}`, '_blank', 'noopener')
}

async function sendOrderPickupReminder(order) {
  const phone = order?.customer?.phone || order?.customerPhone || ''
  if (!phone || phone === '-') {
    showToast('Nomor WhatsApp customer kosong pada pesanan ini.', 'error')
    return
  }
  if (store.waConnected) {
    const res = await api.wa.sendReminder(order.orderId)
    if (res.ok && res.data?.success) {
      showToast(res.data.message || `Reminder pengambilan ${order.orderId} terkirim.`)
      return
    }
  }
  const msg = pickupReminderText(
    {
      ...order,
      batch: order.batch || recapData.value?.batch || null
    },
    store.brandName,
    store.pickupLocation
  )
  const url = waLink(phone, msg)
  if (!url) {
    showToast('Nomor WhatsApp tidak valid.', 'error')
    return
  }
  window.open(url, '_blank', 'noopener')
}

async function switchMode(mode) {
  if (store.activeMode === mode) return
  modeSaving.value = true
  const res = await store.switchMode(mode)
  modeSaving.value = false
  if (!res.ok) {
    showToast(res.error || 'Gagal mengubah mode.', 'error')
    return
  }
  showToast(`Mode pemesanan diganti ke ${mode === 'pos' ? 'On-site / Hari Jualan' : 'Open PO'}.`)
}

// ---- Gateway WhatsApp (Baileys): status pairing ----
const waPollTimer = ref(null)
const waPollIntervalMs = ref(0)

function scheduleWaPoll(intervalMs) {
  if (waPollTimer.value && waPollIntervalMs.value === intervalMs) return
  if (waPollTimer.value) {
    clearInterval(waPollTimer.value)
    waPollTimer.value = null
  }
  waPollIntervalMs.value = intervalMs
  waPollTimer.value = setInterval(async () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (!adminStore.isAuthenticated) return
    await store.fetchWaStatus()
    if (!adminStore.isAuthenticated) return
    const nextMs = store.waConnected ? 30000 : 5000
    if (nextMs !== waPollIntervalMs.value) {
      scheduleWaPoll(nextMs)
    }
  }, intervalMs)
}

async function refreshWaStatus() {
  if (!adminStore.isAuthenticated) return
  await store.fetchWaStatus()
  if (!adminStore.isAuthenticated) return
  // 5 detik saat menunggu QR pairing; 30 detik ringan saat sudah terhubung agar status selalu sinkron
  scheduleWaPoll(store.waConnected ? 30000 : 5000)
}

// Lepas sesi WA yang sudah pairing dari panel admin (tanpa buka WA di HP)
const isReleasingWa = ref(false)

async function releaseWaSession() {
  if (isReleasingWa.value) return
  if (!confirm('Lepas sesi WhatsApp yang terhubung? Nomor pengirim saat ini terputus dan perlu scan QR ulang.')) return
  isReleasingWa.value = true
  try {
    const res = await api.wa.release()
    if (!res.ok) throw new Error(res.error || 'Gagal melepas sesi WhatsApp.')
    showToast('Sesi WhatsApp dilepas. QR baru muncul otomatis untuk scan ulang.', 'success')
    await refreshWaStatus()
  } catch (err) {
    showToast(err.message || 'Gagal melepas sesi WhatsApp.', 'error')
  } finally {
    isReleasingWa.value = false
  }
}

function toLocalDateTimeInput(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function startEditBatch(b) {
  editingBatchId.value = b.id
  batchForm.value = {
    name: b.name || '',
    orderDeadline: toLocalDateTimeInput(b.orderDeadline),
    pickupDate: toLocalDateTimeInput(b.pickupDate),
    notes: b.notes || '',
    activateNow: b.status === 'open'
  }
}

function cancelEditBatch() {
  editingBatchId.value = null
  batchForm.value = { name: '', orderDeadline: '', pickupDate: '', notes: '', activateNow: true }
}

async function createBatch() {
  if (!batchForm.value.name.trim()) {
    showToast('Nama batch wajib diisi.', 'error')
    return
  }
  isCreatingBatch.value = true
  const payload = {
    name: batchForm.value.name.trim(),
    order_deadline: batchForm.value.orderDeadline ? new Date(batchForm.value.orderDeadline).toISOString() : null,
    pickup_date: batchForm.value.pickupDate ? new Date(batchForm.value.pickupDate).toISOString() : null,
    notes: (batchForm.value.notes || '').trim()
  }

  let res
  if (editingBatchId.value) {
    res = await api.preorder.updateBatch(editingBatchId.value, payload)
  } else {
    res = await api.preorder.createBatch({
      ...payload,
      activate_now: batchForm.value.activateNow
    })
  }
  isCreatingBatch.value = false
  if (!res.ok) {
    showToast(res.error || (editingBatchId.value ? 'Gagal memperbarui batch.' : 'Gagal membuat batch.'), 'error')
    return
  }

  const wasEditing = !!editingBatchId.value
  const wasActivated = batchForm.value.activateNow
  cancelEditBatch()
  await fetchModeSettings()
  showToast(
    wasEditing
      ? 'Batch Open PO berhasil diperbarui.'
      : (wasActivated
        ? 'Batch Open PO baru dibuka. Customer otomatis masuk ke batch ini.'
        : 'Batch ditambahkan ke daftar antrean tanpa menutup batch aktif.')
  )
}

async function closeBatch(batchId) {
  if (!confirm('Tutup batch ini? Customer tidak bisa lagi memesan Open PO untuk batch tersebut.')) return
  const res = await api.preorder.closeBatch(batchId)
  if (!res.ok) {
    showToast(res.error || 'Gagal menutup batch.', 'error')
    return
  }
  await fetchModeSettings()
  showToast('Batch ditutup.')
}

async function reopenBatch(batchId) {
  const res = await api.preorder.reopenBatch(batchId)
  if (!res.ok) {
    showToast(res.error || 'Gagal membuka batch.', 'error')
    return
  }
  await fetchModeSettings()
  showToast('Batch dibuka kembali.')
}

function formatDateTimeShort(iso) {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

// ---- Notifikasi WhatsApp ke customer ----
// Satu klik membuka wa.me dengan pesan status sudah terisi; kasir menekan "Kirim".
const WA_STATUS_OPTIONS = [
  'Diterima & Disiapkan',
  'Sedang Disiapkan',
  'Siap Diambil',
  'Reschedule Pengambilan',
  'Selesai',
  'Batal'
]

function sendWaStatus(order, status) {
  if (!order?.customer?.phone) {
    showToast('Nomor WhatsApp customer kosong pada pesanan ini.', 'error')
    return
  }
  const url = waLink(order.customer.phone, orderStatusText(order, status, store.brandName, store.pickupLocation))
  if (!url) {
    showToast('Nomor WhatsApp tidak valid.', 'error')
    return
  }
  window.open(url, '_blank', 'noopener')
  showToast(`WhatsApp dibuka untuk "${status}". Tekan Kirim di WhatsApp.`)
}

const isSendingReceipt = ref(false)

// Kirim nota digital langsung via gateway — tanpa membuka wa.me.
async function sendWaReceipt(order) {
  if (!order || isSendingReceipt.value) return
  isSendingReceipt.value = true
  try {
    const res = await api.wa.sendReceipt(order.orderId)
    if (res.ok && res.data?.success) {
      showToast(`Nota digital ${order.orderId} terkirim ke WhatsApp customer.`, 'success')
    } else {
      showToast(res.data?.message || res.error || 'Gagal mengirim nota digital.', 'error')
    }
  } catch (err) {
    showToast(err.message || 'Gagal mengirim nota digital.', 'error')
  } finally {
    isSendingReceipt.value = false
  }
}

// State Pembayaran di Kasir: tab Tunai / QRIS + Kalkulator Tunai
const cashAmountReceived = ref(0)
const isValidatingCash = ref(false)
const cashPayTab = ref('tunai') // 'tunai' | 'qris'

function openOrderDetail(order) {
  selectedOrder.value = order
  savedPrinterName.value = getSavedPrinterName()
  cashPayTab.value = 'tunai'
  const total = Number(order.breakdown?.total || 0)
  const existingReceived = order.payment?.cashReceived ?? order.payment?.cash_received
  if (order.payment?.paid && existingReceived !== undefined && existingReceived > 0) {
    cashAmountReceived.value = Number(existingReceived)
  } else {
    cashAmountReceived.value = total
  }
}

const cashChange = computed(() => {
  if (!selectedOrder.value) return 0
  const total = Number(selectedOrder.value.breakdown?.total || 0)
  const received = Number(cashAmountReceived.value || 0)
  return Math.max(0, received - total)
})

const isCashSufficient = computed(() => {
  if (!selectedOrder.value) return false
  const total = Number(selectedOrder.value.breakdown?.total || 0)
  const received = Number(cashAmountReceived.value || 0)
  return received >= total
})

function setCashReceived(amount) {
  cashAmountReceived.value = Number(amount) || 0
}

function getCashPresets(total = 0) {
  const t = Number(total) || 0
  const standard = [5000, 10000, 20000, 50000, 100000]
  const filtered = standard.filter(amt => amt > t)
  if (filtered.length === 0) {
    return [Math.ceil((t + 1000) / 10000) * 10000, Math.ceil((t + 1000) / 50000) * 50000].filter(v => v > t)
  }
  return filtered.slice(0, 4)
}

async function validateCashPayment(order) {
  if (!order || order.payment?.paid || isValidatingCash.value) return
  const total = Number(order.breakdown?.total || 0)
  const received = Number(cashAmountReceived.value || 0)

  if (received < total) {
    showToast(`Uang tunai yang diterima kurang ${formatRupiah(total - received)}!`, 'error')
    return
  }

  const change = received - total
  isValidatingCash.value = true

  try {
    const res = await api.orders.updateStatus(order.orderId, {
      is_paid: true,
      payment_status: 'Lunas',
      cash_received: received,
      cash_change: change
    })
    if (!res.ok) throw new Error(res.error || 'Gagal memvalidasi pembayaran tunai.')

    order.payment.paid = true
    order.payment.status = 'Lunas'
    order.payment.cashReceived = received
    order.payment.cashChange = change

    // Broadcast realtime update agar customer view & admin tab lain langsung lunas
    store.broadcastOrderStatusUpdate(order.orderId, {
      is_paid: true,
      payment: {
        ...order.payment,
        paid: true,
        status: 'Lunas',
        cashReceived: received,
        cashChange: change
      }
    })

    showToast(`Pembayaran tunai Rp ${formatRupiah(received)} berhasil divalidasi! Kembalian: ${formatRupiah(change)}`, 'success')
  } catch (err) {
    showToast(err.message || 'Gagal memvalidasi pembayaran tunai.', 'error')
  } finally {
    isValidatingCash.value = false
  }
}

function closeOrderDetail() {
  selectedOrder.value = null
}

function goToCustomerMenu() {
  router.push('/menu')
}

// Menu Management Actions & Image Upload
function triggerFileInput() {
  if (imageFileInputRef.value) {
    imageFileInputRef.value.click()
  }
}

async function handleFileSelected(event) {
  const file = event.target.files?.[0]
  if (!file) return

  // Batas ukuran 10MB
  if (file.size > 10 * 1024 * 1024) {
    showToast('Ukuran file gambar maksimal 10MB.', 'error')
    event.target.value = ''
    return
  }

  isUploadingImage.value = true
  try {
    const uploadedUrl = await store.uploadMenuImage(file)
    menuForm.value.image = uploadedUrl
    showToast('File gambar berhasil diunggah dan disimpan di backend!')
  } catch (err) {
    showToast(err.message || 'Gagal mengunggah file gambar ke backend.', 'error')
  } finally {
    isUploadingImage.value = false
    event.target.value = ''
  }
}

function removeMenuImage() {
  menuForm.value.image = ''
}

function openAddMenuModal() {
  isEditingMenu.value = false
  isUploadingImage.value = false
  showUrlInput.value = false
  menuForm.value = {
    id: `menu-${Date.now()}`,
    name: '',
    category: 'Kopi Pilihan',
    description: '',
    price: 1,
    image: 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=700&auto=format&fit=crop&q=80',
    is_available: true,
    stock: null,
    is_bundle: false,
    bundle_items: [],
    variants: []
  }
  showMenuModal.value = true
}

function openBundleModal() {
  openAddMenuModal()
  menuForm.value.is_bundle = true
}

function openEditMenuModal(item) {
  isEditingMenu.value = true
  isUploadingImage.value = false
  showUrlInput.value = !!(item.image && item.image.startsWith('http'))
  menuForm.value = {
    id: item.id,
    name: item.name,
    category: item.category,
    description: item.description,
    price: item.price,
    image: item.image,
    is_available: item.is_available !== false,
    stock: item.stock ?? null,
    is_bundle: item.is_bundle === true,
    bundle_items: parseBundleItems(item.bundle_items),
    variants: parseVariantGroups(item.variants).map((g) => ({
      group: g.group || 'Varian',
      required: !!g.required,
      multiple: !!g.multiple,
      options: g.options.map((o) => ({ name: o.name, price: o.price }))
    }))
  }
  showMenuModal.value = true
}

function addVariantGroup() {
  if (!Array.isArray(menuForm.value.variants)) menuForm.value.variants = []
  menuForm.value.variants.push({
    group: '',
    required: true,
    multiple: false,
    options: [{ name: '', price: 0 }]
  })
}

function removeVariantGroup(gIdx) {
  menuForm.value.variants.splice(gIdx, 1)
}

function addGroupOption(gIdx) {
  const grp = menuForm.value.variants[gIdx]
  if (!grp) return
  if (!Array.isArray(grp.options)) grp.options = []
  grp.options.push({ name: '', price: 0 })
}

function removeGroupOption(gIdx, oIdx) {
  const grp = menuForm.value.variants[gIdx]
  if (!grp || !Array.isArray(grp.options)) return
  grp.options.splice(oIdx, 1)
}

function mergePresetGroups(presets) {
  if (!Array.isArray(menuForm.value.variants)) menuForm.value.variants = []
  const existing = new Set(menuForm.value.variants.map((g) => (g.group || '').trim().toLowerCase()))
  let added = 0
  for (const p of presets) {
    if (!existing.has(p.group.toLowerCase())) {
      menuForm.value.variants.push({
        group: p.group,
        required: p.required,
        multiple: p.multiple,
        options: p.options.map((o) => ({ ...o }))
      })
      added++
    }
  }
  if (added === 0) {
    showToast('Semua grup preset sudah ada di menu ini.')
  } else {
    showToast(`${added} grup varian preset ditambahkan.`)
  }
}

function applyCoffeePreset() {
  mergePresetGroups([
    {
      group: 'Jenis Biji Kopi',
      required: true,
      multiple: false,
      options: [
        { name: 'Arabica', price: 0 },
        { name: 'Robusta', price: 0 }
      ]
    },
    {
      group: 'Level Es',
      required: true,
      multiple: false,
      options: [
        { name: 'Normal Ice', price: 0 },
        { name: 'Less Ice', price: 0 },
        { name: 'Extra Ice', price: 0 },
        { name: 'No Ice', price: 0 }
      ]
    },
    {
      group: 'Level Gula',
      required: true,
      multiple: false,
      options: [
        { name: 'Normal', price: 0 },
        { name: 'Less', price: 0 },
        { name: 'Extra', price: 0 }
      ]
    },
    {
      group: 'Coffee Strength',
      required: true,
      multiple: false,
      options: [
        { name: 'One Shot', price: 0 },
        { name: 'Double Shot', price: 3000 }
      ]
    }
  ])
}

function applyPandanPreset() {
  mergePresetGroups([
    {
      group: 'Level Sirup Pandan',
      required: true,
      multiple: false,
      options: [
        { name: 'No Pandan', price: 0 },
        { name: 'Less Pandan', price: 0 },
        { name: 'Normal', price: 0 },
        { name: 'Extra', price: 1000 }
      ]
    }
  ])
}

async function saveMenuForm() {
  if (!menuForm.value.name.trim()) {
    showToast('Nama menu wajib diisi.', 'error')
    return
  }
  if (menuForm.value.is_bundle && (menuForm.value.bundle_items || []).length === 0) {
    showToast('Paket bundling wajib berisi minimal 1 menu.', 'error')
    return
  }

  try {
    if (isEditingMenu.value) {
      await store.updateMenuItem(menuForm.value.id, menuForm.value)
      showToast(`Menu "${menuForm.value.name}" berhasil diperbarui.`)
    } else {
      await store.addMenuItem(menuForm.value)
      showToast(`Menu "${menuForm.value.name}" berhasil ditambahkan.`)
    }
    showMenuModal.value = false
  } catch (err) {
    showToast(err.message || 'Gagal menyimpan menu.', 'error')
  }
}

// ---- Builder paket bundling di form menu ----
const bundleCandidates = computed(() =>
  menuItems.value.filter(m => m.id !== menuForm.value.id && m.is_bundle !== true)
)

function bundleLineQty(menuId) {
  const line = (menuForm.value.bundle_items || []).find(l => l.id === menuId)
  return line ? Number(line.quantity || 0) : 0
}

function setBundleLineQty(menuId, qty) {
  const lines = Array.isArray(menuForm.value.bundle_items) ? [...menuForm.value.bundle_items] : []
  const idx = lines.findIndex(l => l.id === menuId)
  const q = Math.max(0, Number(qty) || 0)
  if (q <= 0) {
    if (idx !== -1) lines.splice(idx, 1)
  } else if (idx !== -1) {
    lines[idx] = { ...lines[idx], quantity: q }
  } else {
    lines.push({ id: menuId, quantity: q })
  }
  menuForm.value.bundle_items = lines
}

const bundleContentsSum = computed(() => {
  const byId = new Map(menuItems.value.map(m => [m.id, Number(m.price) || 0]))
  return (menuForm.value.bundle_items || []).reduce(
    (sum, l) => sum + (byId.get(l.id) || 0) * Number(l.quantity || 0), 0
  )
})

function useBundleSumAsPrice() {
  menuForm.value.price = bundleContentsSum.value
}

function bundleSaveInfo(item) {
  return bundleSavings(item.bundle_items, menuItems.value, item.price)
}

async function handleToggleAvailability(menuId, currentStatus) {  await store.toggleMenuAvailability(menuId)
  const newStatus = !currentStatus
  showToast(`Status menu diubah menjadi: ${newStatus ? 'Tersedia' : 'Habis'}`)
}

async function handleDeleteMenu(item) {
  if (confirm(`Apakah Anda yakin ingin menghapus menu "${item.name}"?`)) {
    try {
      await store.deleteMenuItem(item.id)
      showToast(`Menu "${item.name}" berhasil dihapus.`)
    } catch (err) {
      showToast(err.message || 'Gagal menghapus menu.', 'error')
    }
  }
}

// ---- CRUD kategori menu ----
const newCategoryName = ref('')
const editingCategoryId = ref(null)
const editingCategoryName = ref('')

function categoryMenuCount(name) {
  return menuItems.value.filter(m => m.category === name).length
}

async function handleAddCategory() {
  const name = (newCategoryName.value || '').trim()
  if (!name) {
    showToast('Nama kategori wajib diisi.', 'error')
    return
  }
  const res = await store.addCategory(name)
  if (!res.ok) {
    showToast(res.error || 'Gagal menambah kategori.', 'error')
    return
  }
  newCategoryName.value = ''
  showToast(`Kategori "${res.data.name}" ditambahkan.`)
}

function startRenameCategory(cat) {
  editingCategoryId.value = cat.id
  editingCategoryName.value = cat.name
}

function cancelRenameCategory() {
  editingCategoryId.value = null
  editingCategoryName.value = ''
}

async function handleRenameCategory(id) {
  const name = (editingCategoryName.value || '').trim()
  if (!name) {
    showToast('Nama kategori wajib diisi.', 'error')
    return
  }
  const res = await store.renameCategory(id, name)
  if (!res.ok) {
    showToast(res.error || 'Gagal mengubah kategori.', 'error')
    return
  }
  cancelRenameCategory()
  showToast(`Kategori diubah menjadi "${res.data.name}".`)
}

async function handleDeleteCategory(cat) {
  const n = categoryMenuCount(cat.name)
  if (!confirm(`Hapus kategori "${cat.name}"?${n > 0 ? ` Masih dipakai ${n} menu — penghapusan akan ditolak.` : ''}`)) return
  const res = await store.deleteCategory(cat.id)
  if (!res.ok) {
    showToast(res.error || 'Gagal menghapus kategori.', 'error')
    return
  }
  showToast(`Kategori "${cat.name}" dihapus.`)
}

// Payment Status Update (persist ke backend; realtime via WS STATUS_UPDATED)
async function markOrderAsPaid(order) {
  if (!order || order.payment?.paid) return
  try {
    const res = await api.orders.updateStatus(order.orderId, { is_paid: true, payment_status: 'Lunas' })
    if (!res.ok) throw new Error(res.error || 'Gagal menyimpan status.')
    order.payment.paid = true
    order.payment.status = 'Lunas'
    store.broadcastOrderStatusUpdate(order.orderId, {
      is_paid: true,
      payment: { ...order.payment, paid: true, status: 'Lunas' }
    })
    showToast(`Pesanan #${order.orderId} lunas. Struk bisa dicetak.`, 'success')
  } catch (err) {
    showToast(err.message || 'Gagal menandai lunas.', 'error')
  }
}

// Kembalikan status lunas ke belum bayar (koreksi kasir — bisa diubah-ubah manual).
async function revertPaidStatus(order) {
  if (!order || !order.payment?.paid) return
  if (!confirm(`Kembalikan pesanan #${order.orderId} ke "Menunggu Pembayaran"?`)) return
  try {
    const res = await api.orders.updateStatus(order.orderId, { is_paid: false })
    if (!res.ok) throw new Error(res.error || 'Gagal menyimpan status.')
    order.payment.paid = false
    order.payment.status = 'Menunggu Pembayaran'
    store.broadcastOrderStatusUpdate(order.orderId, {
      is_paid: false,
      payment: { ...order.payment, paid: false, status: 'Menunggu Pembayaran' }
    })
    showToast(`Pesanan #${order.orderId} dikembalikan ke belum bayar.`, 'success')
  } catch (err) {
    showToast(err.message || 'Gagal mengembalikan status.', 'error')
  }
}

// Preparation Status Update (Dapur & Barista)
function normalizePrepStatus(status) {
  if (status === 'Siap Diambil' || status === 'Siap Disajikan') return 'Siap Diambil'
  if (status === 'Reschedule Pengambilan') return 'Reschedule Pengambilan'
  if (status === 'Selesai') return 'Selesai'
  if (status === 'Batal' || status === 'Dibatalkan') return 'Batal'
  return 'Sedang Disiapkan'
}

function getPrepClass(status) {
  const s = normalizePrepStatus(status)
  if (s === 'Siap Diambil') return 'prep-ready'
  if (s === 'Reschedule Pengambilan') return 'prep-reschedule'
  if (s === 'Selesai') return 'prep-done'
  if (s === 'Batal') return 'prep-cancelled'
  return 'prep-cooking'
}

const rescheduleTargetOrder = ref(null)
const rescheduleTargetBatchId = ref('')
const rescheduleSaving = ref(false)

async function openRescheduleModal(order) {
  if (!order) return
  if (batchList.value.length === 0) {
    const res = await api.preorder.listBatches()
    if (res.ok && Array.isArray(res.data)) batchList.value = res.data
  }
  rescheduleTargetOrder.value = order
  rescheduleTargetBatchId.value = order.batch?.id || batchList.value[0]?.id || ''
}

function closeRescheduleModal() {
  rescheduleTargetOrder.value = null
  rescheduleTargetBatchId.value = ''
}

async function confirmRescheduleBatch() {
  const order = rescheduleTargetOrder.value
  if (!order) return
  rescheduleSaving.value = true
  try {
    const payload = { order_status: 'Reschedule Pengambilan' }
    if (rescheduleTargetBatchId.value) {
      payload.batch_id = Number(rescheduleTargetBatchId.value)
    }
    const res = await api.orders.updateStatus(order.orderId, payload)
    if (!res.ok) throw new Error(res.error || 'Gagal menjadwalkan ulang batch pesanan.')
    const updated = res.data || {}
    order.orderStatus = updated.orderStatus || 'Reschedule Pengambilan'
    if (updated.batch !== undefined) order.batch = updated.batch
    if (updated.channel !== undefined) order.channel = updated.channel
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = order.orderStatus
      if (updated.batch !== undefined) selectedOrder.value.batch = updated.batch
      if (updated.channel !== undefined) selectedOrder.value.channel = updated.channel
    }
    if (store.broadcastOrderStatusUpdate) {
      store.broadcastOrderStatusUpdate(order.orderId, { orderStatus: order.orderStatus, batch: order.batch })
    }
    showToast(
      order.batch?.name
        ? `#${order.orderId} di-reschedule ke ${order.batch.name}.`
        : `Status #${order.orderId} diubah ke "Reschedule Pengambilan".`
    )
    closeRescheduleModal()
  } catch (err) {
    showToast(err.message || 'Gagal menjadwalkan ulang pesanan.', 'error')
  } finally {
    rescheduleSaving.value = false
  }
}

async function handleUpdatePrepStatus(order, newStatus) {
  if (!order) return
  if (newStatus === 'Reschedule Pengambilan') {
    await openRescheduleModal(order)
    return
  }
  const prevStatus = order.orderStatus
  try {
    order.orderStatus = newStatus
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = newStatus
    }
    const res = await api.orders.updateStatus(order.orderId, { order_status: newStatus })
    if (!res.ok) throw new Error(res.error || 'Gagal memperbarui status penyiapan.')
    
    if (store.broadcastOrderStatusUpdate) {
      store.broadcastOrderStatusUpdate(order.orderId, { orderStatus: newStatus })
    }
    showToast(`Status penyiapan #${order.orderId} diubah ke "${newStatus}".`)
  } catch (err) {
    order.orderStatus = prevStatus
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = prevStatus
    }
    showToast(err.message || 'Gagal memperbarui status.', 'error')
  }
}

// 1. Batalkan pesanan (Ubah status ke "Batal", data tetap tersimpan di riwayat & database)
async function handleCancelOrder(order) {
  if (!order) return
  if (!confirm(`Batalkan pesanan #${order.orderId} (${order.customer?.name || 'Pelanggan'})? Status akan diubah menjadi 'Batal' dan data tetap tersimpan di riwayat pesanan.`)) return
  const prevStatus = order.orderStatus
  try {
    order.orderStatus = 'Batal'
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = 'Batal'
    }
    const res = await api.orders.updateStatus(order.orderId, { order_status: 'Batal' })
    if (!res.ok) throw new Error(res.error || 'Gagal membatalkan pesanan.')
    
    if (store.broadcastOrderStatusUpdate) {
      store.broadcastOrderStatusUpdate(order.orderId, { orderStatus: 'Batal' })
    }
    if (salesStats.value) fetchSalesStats()
    showToast(`Pesanan #${order.orderId} dibatalkan. Omset & stok otomatis disesuaikan.`)
  } catch (err) {
    order.orderStatus = prevStatus
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = prevStatus
    }
    showToast(err.message || 'Gagal membatalkan pesanan.', 'error')
  }
}

// 2. Aktifkan kembali pesanan yang sebelumnya dibatalkan
async function handleRestoreOrder(order) {
  if (!order) return
  const prevStatus = order.orderStatus
  try {
    order.orderStatus = 'Sedang Disiapkan'
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = 'Sedang Disiapkan'
    }
    const res = await api.orders.updateStatus(order.orderId, { order_status: 'Sedang Disiapkan' })
    if (!res.ok) throw new Error(res.error || 'Gagal mengaktifkan kembali pesanan.')
    
    if (store.broadcastOrderStatusUpdate) {
      store.broadcastOrderStatusUpdate(order.orderId, { orderStatus: 'Sedang Disiapkan' })
    }
    if (salesStats.value) fetchSalesStats()
    showToast(`Pesanan #${order.orderId} diaktifkan kembali.`)
  } catch (err) {
    order.orderStatus = prevStatus
    if (selectedOrder.value?.orderId === order.orderId) {
      selectedOrder.value.orderStatus = prevStatus
    }
    showToast(err.message || 'Gagal mengaktifkan pesanan.', 'error')
  }
}

// 3. Hapus permanen pesanan dari database (Khusus Admin untuk pesanan testing / sampah)
async function handleDeleteOrder(order) {
  if (!order) return
  if (!confirm(`Hapus permanen pesanan #${order.orderId} (${order.customer?.name || 'Pelanggan'}) dari database? Tindakan ini tidak dapat dibatalkan.`)) return
  try {
    const res = await api.orders.remove(order.orderId)
    if (!res.ok) throw new Error(res.error || 'Gagal menghapus pesanan.')
    store.orderHistory = store.orderHistory.filter(o => o.orderId !== order.orderId)
    if (selectedOrder.value?.orderId === order.orderId) selectedOrder.value = null
    showToast(`Pesanan #${order.orderId} dihapus permanen.`, 'success')
  } catch (err) {
    showToast(err.message || 'Gagal menghapus pesanan.', 'error')
  }
}

// Bluetooth Thermal Printing
function handleChangePrinter() {
  forgetBluetoothPrinter()
  savedPrinterName.value = ''
  showToast('Memori printer Bluetooth direset. Silakan pilih printer baru saat mencetak.')
}

function confirmTearAndContinue() {
  if (tearResolveFn) {
    tearResolveFn()
    tearResolveFn = null
  }
  isWaitingTear.value = false
}

async function handlePrintReceipt(order, mode = 'both') {
  if (!isBluetoothSupported()) {
    // Fallback to browser print
    window.print()
    return
  }

  isPrinting.value = true
  const rememberedName = getSavedPrinterName()
  printMessage.value = rememberedName 
    ? `Menyambungkan ke ${rememberedName}...` 
    : 'Mencari printer thermal Bluetooth...'
  isWaitingTear.value = false
  tearResolveFn = null

  try {
    const result = await printReceiptViaBluetooth(order, {
      width: paperWidth.value,
      mode: mode,
      brandName: store.brandName || 'SIKopi',
      tearDelaySeconds: tearDelaySeconds.value,
      onProgress: (p) => {
        printMessage.value = p.message
      },
      onWaitTear: ({ delaySeconds }) => {
        return new Promise((resolve) => {
          isWaitingTear.value = true
          tearCountdown.value = delaySeconds
          tearResolveFn = resolve

          if (delaySeconds <= 0) return

          const timer = setInterval(() => {
            tearCountdown.value--
            if (tearCountdown.value <= 0) {
              clearInterval(timer)
              if (isWaitingTear.value) {
                isWaitingTear.value = false
                tearResolveFn = null
                resolve()
              }
            }
          }, 1000)
        })
      }
    })
    savedPrinterName.value = getSavedPrinterName() || result.deviceName
    showToast(result.message || 'Struk pesanan berhasil dicetak!')
  } catch (err) {
    const isCancelled = err.message?.includes('dibatalkan') || err.name === 'NotFoundError'
    if (isCancelled) {
      showToast('Pencetakan dibatalkan.')
    } else {
      showToast(err.message || 'Gagal cetak Bluetooth. Membuka dialog printer browser...', 'error')
      setTimeout(() => {
        window.print()
      }, 1000)
    }
  } finally {
    isPrinting.value = false
    printMessage.value = ''
    isWaitingTear.value = false
    tearResolveFn = null
  }
}

function printViaBrowser() {
  window.print()
}

function formatDate(isoString) {
  if (!isoString) return '-'
  const d = new Date(isoString)
  return d.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  }) + ' WIB'
}

function getOrderQrisUrl(ord) {
  if (!ord) return ''
  const total = ord.breakdown?.total || 1
  try {
    return generateQrisDataUrl(total)
  } catch {
    const payload = generateDynamicQrisPayload(undefined, total)
    return getQrisImageUrl(payload, 340)
  }
}

// ================= BRANDING & DYNAMIC ICON MANAGEMENT =================
const presetFonts = [
  { id: 'default', label: 'Permanent Marker (Default)', fontFamily: "'Permanent Marker', cursive, sans-serif", desc: 'Gaya tulisan tangan / spidol santai (bawaan resmi SIKopi saat ini).', isDefault: true },
  { id: 'bebas-neue', label: 'Bebas Neue', fontFamily: "'Bebas Neue', sans-serif", desc: 'Huruf balok tinggi, tegas, dan modern untuk kedai kekinian.' },
  { id: 'space-mono', label: 'Space Mono', fontFamily: "'Space Mono', monospace", desc: 'Gaya mesin tik retro monospaced berkarakter kuat.' },
  { id: 'jakarta-sans', label: 'Plus Jakarta Sans', fontFamily: "'Plus Jakarta Sans', sans-serif", desc: 'Tipografi modern, bersih, minimalis, dan sangat jelas terbaca.' },
  { id: 'fredoka', label: 'Fredoka Rounded', fontFamily: "'Fredoka', sans-serif", desc: 'Gaya membulat yang ramah, bersahabat, dan ceria.' }
]

const brandingForm = ref({
  icon: store.brandIcon || 'coffee',
  name: store.brandName || 'SIKopi',
  font: store.brandFont || 'default'
})
const isSavingBranding = ref(false)
const isUploadingBrandLogo = ref(false)
const brandLogoFileInputRef = ref(null)
const customIconUrlInput = ref('')

const presetIcons = [
  { id: 'coffee', label: 'Cangkir Kopi (Default)', desc: 'Ikon cangkir kopi hangat & barista autentik.', isDefault: true },
  { id: 'leaf', label: 'Daun Organik', desc: 'Ikon ramah lingkungan dan alami.' },
  { id: 'sparkles', label: 'Kilau / Spesial', desc: 'Memberikan sentuhan modern, premium, dan inovatif.' },
  { id: 'heart', label: 'Cinta & Peduli', desc: 'Nuansa ramah, penuh perhatian terhadap kesehatan.' },
  { id: 'shield-check', label: 'Kualitas Teruji', desc: 'Menjamin standar higienis dan kebersihan tertinggi.' }
]

const previewFontFamily = computed(() => {
  const found = presetFonts.find(f => f.id === brandingForm.value.font)
  return found ? found.fontFamily : "var(--font-display, 'Permanent Marker', cursive, sans-serif)"
})

watch([() => store.brandIcon, () => store.brandName, () => store.brandFont], ([newIcon, newName, newFont]) => {
  brandingForm.value.icon = newIcon || 'coffee'
  brandingForm.value.name = newName || 'SIKopi'
  brandingForm.value.font = newFont || 'default'
}, { immediate: true })

function selectPresetIcon(iconId) {
  brandingForm.value.icon = iconId
  customIconUrlInput.value = ''
}

function applyCustomIconUrl() {
  const url = customIconUrlInput.value.trim()
  if (!url) return
  brandingForm.value.icon = url
  showToast('URL gambar ikon berhasil disetel!')
}

function triggerBrandLogoFileInput() {
  if (brandLogoFileInputRef.value) {
    brandLogoFileInputRef.value.click()
  }
}

async function handleBrandLogoUpload(event) {
  const file = event.target.files?.[0]
  if (!file) return

  if (!file.type.startsWith('image/')) {
    showToast('Silakan pilih file gambar (PNG, JPG, SVG, WebP).', 'error')
    return
  }

  if (file.size > 5 * 1024 * 1024) {
    showToast('Ukuran file maksimal 5MB.', 'error')
    return
  }

  isUploadingBrandLogo.value = true
  try {
    const uploadedUrl = await store.uploadMenuImage(file)
    brandingForm.value.icon = uploadedUrl
    customIconUrlInput.value = ''
    showToast('File logo berhasil diunggah ke backend!')
  } catch (err) {
    showToast(err.message || 'Gagal mengunggah gambar logo.', 'error')
  } finally {
    isUploadingBrandLogo.value = false
    if (event.target) event.target.value = ''
  }
}

function removeCustomIcon() {
  brandingForm.value.icon = 'coffee'
  customIconUrlInput.value = ''
  showToast('Logo kustom dihapus, kembali ke default Cangkir Kopi.')
}

async function handleSaveBranding() {
  isSavingBranding.value = true
  try {
    const res = await store.updateBrandingSettings({
      icon: brandingForm.value.icon || 'coffee',
      name: (brandingForm.value.name || 'SIKopi').trim(),
      font: brandingForm.value.font || 'default'
    })
    if (res && res.ok !== false) {
      showToast('Ikon, Logo, Font & Branding berhasil disimpan dan aktif di seluruh tab!')
    } else {
      showToast(res?.error || 'Gagal menyimpan konfigurasi branding ke server.', 'error')
    }
  } catch (err) {
    showToast(err.message || 'Gagal menyimpan branding.', 'error')
  } finally {
    isSavingBranding.value = false
  }
}

async function handleResetBranding() {
  if (!confirm('Kembalikan ikon ke Cangkir Kopi (Default), font ke Permanent Marker, dan nama brand ke SIKopi?')) return

  isSavingBranding.value = true
  try {
    const res = await store.resetBrandingToDefault()
    if (res && res.ok !== false) {
      brandingForm.value.icon = 'coffee'
      brandingForm.value.name = 'SIKopi'
      brandingForm.value.font = 'default'
      customIconUrlInput.value = ''
      showToast('Ikon, font, dan brand berhasil dikembalikan ke default!')
    } else {
      showToast(res?.error || 'Gagal mengembalikan ke default.', 'error')
    }
  } catch (err) {
    showToast(err.message || 'Gagal mengembalikan default.', 'error')
  } finally {
    isSavingBranding.value = false
  }
}
</script>

<template>
  <div class="admin-page-view">
    <!-- ================= LOGIN STATE ================= -->
    <div v-if="!adminStore.isAuthenticated" class="admin-login-wrapper">
      <div class="login-card">
        <div class="login-brand text-center">
          <div class="brand-shield-box">
            <img v-if="isCustomImage(store.brandIcon)" :src="api.fileUrl(store.brandIcon)" alt="Logo" class="brand-icon-img" />
            <AppIcon v-else :name="store.brandIcon || 'leaf'" :size="28" />
          </div>
          <h1 class="brand-heading">{{ store.brandName || 'SIKopi' }} Admin & Kasir</h1>
          <p class="brand-sub">Masuk untuk mengelola pesanan, daftar menu, dan pencetakan struk.</p>
        </div>

        <div v-if="adminStore.sessionExpired" class="session-notice-banner" role="alert">
          <div class="session-notice-icon">
            <AppIcon name="clock" :size="18" />
          </div>
          <div class="session-notice-body">
            <strong class="session-notice-title">Sesi Admin Berakhir — Perlu Login Ulang</strong>
            <p class="session-notice-text">
              {{ adminStore.sessionExpiredMessage || 'Sesi login Anda sudah habis atau server/database baru saja diperbarui. Masukkan kembali email dan password admin di bawah untuk melanjutkan.' }}
            </p>
          </div>
          <button
            type="button"
            class="session-notice-close"
            @click="adminStore.dismissSessionNotice()"
            aria-label="Tutup pemberitahuan"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>
        
        <form @submit.prevent="handleLogin" class="login-form">
          <div class="form-group">
            <label class="form-label" for="login-email">Email Kasir / Admin</label>
            <div class="input-wrap">
              <AppIcon name="user" :size="16" class="input-icon" />
              <input 
                id="login-email"
                v-model="inputEmail" 
                type="email" 
                placeholder="user@domain.com"
                class="admin-input"
                required
              />
            </div>
          </div>

          <div class="form-group">
            <label class="form-label" for="login-password">Password Admin</label>
            <div class="input-wrap">
              <AppIcon name="shield-check" :size="16" class="input-icon" />
              <input 
                id="login-password"
                v-model="inputPassword" 
                type="password" 
                placeholder="password"
                class="admin-input"
                required
              />
            </div>
          </div>

          <div v-if="loginError" class="login-error-alert" role="alert">
            <AppIcon name="close" :size="15" />
            <span>{{ loginError }}</span>
          </div>

          <button 
            type="submit" 
            class="btn-login-submit"
            :disabled="isLoggingIn"
          >
            <span>{{ isLoggingIn ? 'Memverifikasi...' : 'Masuk ke Panel Kasir' }}</span>
            <AppIcon name="arrow-right" :size="18" />
          </button>

          <div class="login-alt-actions text-center">
            <button type="button" class="btn-link-menu" @click="goToCustomerMenu">
              <AppIcon name="bag" :size="14" />
              <span>Buka Tampilan Pelanggan (/menu)</span>
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- ================= DASHBOARD STATE ================= -->
    <div v-else class="admin-dashboard-container">
      <!-- Admin Top Navigation -->
      <header class="admin-navbar">
        <div class="admin-nav-inner container">
          <div class="nav-brand-group">
            <div class="brand-icon-box">
              <img v-if="isCustomImage(store.brandIcon)" :src="api.fileUrl(store.brandIcon)" alt="Logo" class="brand-icon-img" />
              <AppIcon v-else :name="store.brandIcon || 'leaf'" :size="20" stroke-width="2" />
            </div>
            <span class="nav-brand-title">{{ store.brandName || 'SIKopi' }} Kasir</span>
          </div>

          <!-- Navigation Tabs (tanpa ikon, hanya teks) -->
          <nav class="admin-nav-tabs">
            <button 
              type="button" 
              class="nav-tab-btn" 
              :class="{ active: activeTab === 'orders' }"
              @click="activeTab = 'orders'"
            >
              <span>Pesanan Masuk</span>
              <span class="tab-badge" v-if="orderHistory.length > 0">{{ orderHistory.length }}</span>
            </button>
            <button 
              type="button" 
              class="nav-tab-btn" 
              :class="{ active: activeTab === 'menus' }"
              @click="activeTab = 'menus'"
            >
              <span>Kelola Menu</span>
              <span class="tab-badge">{{ menuItems.length }}</span>
            </button>
            <button
              type="button"
              class="nav-tab-btn"
              :class="{ active: activeTab === 'pos' }"
              @click="activeTab = 'pos'"
            >
              <span>POS Kasir</span>
            </button>
            <button
              type="button"
              class="nav-tab-btn"
              :class="{ active: activeTab === 'mode' }"
              @click="activeTab = 'mode'"
            >
              <span>Mode & Batch</span>
              <span class="tab-badge" v-if="!store.waConnected">!</span>
            </button>
            <button
              type="button"
              class="nav-tab-btn"
              :class="{ active: activeTab === 'analisis' }"
              @click="openAnalyticsTab"
            >
              <span>Analisis</span>
            </button>
            <button 
              type="button" 
              class="nav-tab-btn" 
              :class="{ active: activeTab === 'branding' }"
              @click="activeTab = 'branding'"
            >
              <span>Ikon & Brand</span>
            </button>
          </nav>

          <div class="nav-user-actions">
            <button type="button" class="btn-nav-logout" @click="handleLogout" title="Keluar dari Panel Admin">
              <AppIcon name="close" :size="14" />
              <span>Keluar</span>
            </button>
          </div>
        </div>
      </header>

      <main class="container admin-main-content">
        <!-- Pemberitahuan Gangguan Koneksi Server / WebSocket -->
        <div
          v-if="connectionIssue"
          class="connection-alert-banner"
          :class="`is-${connectionIssue.type}`"
          role="alert"
        >
          <div class="connection-alert-content">
            <div class="connection-alert-icon">
              <AppIcon :name="connectionIssue.type === 'error' ? 'close' : 'clock'" :size="18" />
            </div>
            <div class="connection-alert-text">
              <strong class="connection-alert-title">{{ connectionIssue.title }}</strong>
              <p class="connection-alert-desc">{{ connectionIssue.message }}</p>
            </div>
          </div>
          <div class="connection-alert-actions">
            <button
              type="button"
              class="btn-connection-retry"
              :disabled="isRetryingConnection"
              @click="retryBackendConnection"
            >
              <AppIcon name="rotate-ccw" :size="14" />
              <span>{{ isRetryingConnection ? 'Menyambungkan...' : 'Sambungkan Ulang' }}</span>
            </button>
          </div>
        </div>

        <!-- 1. MODE OPERASIONAL (saling eksklusif) + GATEWAY WHATSAPP -->
        <section class="token-hero-card mode-card">
          <div class="token-hero-header">
            <div class="pill-live">
              <span class="dot-pulse"></span>
              <span>MODE PEMESANAN AKTIF</span>
            </div>
            <span class="token-notice">Hanya satu mode yang aktif — customer tidak memilih</span>
          </div>

          <div class="mode-segmented" role="tablist" aria-label="Mode pemesanan">
            <button
              type="button"
              role="tab"
              class="mode-seg-btn"
              :class="{ active: store.activeMode === 'pos' }"
              :disabled="modeSaving"
              @click="switchMode('pos')"
            >
              <AppIcon name="coffee" :size="16" />
              <span>On-site / Hari Jualan</span>
            </button>
            <button
              type="button"
              role="tab"
              class="mode-seg-btn"
              :class="{ active: store.activeMode === 'preorder' }"
              :disabled="modeSaving"
              @click="switchMode('preorder')"
            >
              <AppIcon name="clock" :size="16" />
              <span>Open PO {{ store.activeBatch?.name ? `— ${store.activeBatch.name}` : '' }}</span>
            </button>
          </div>

          <!-- Jeda Pemesanan Web (Browse-Only Mode) -->
          <div class="pause-control-box" :class="{ paused: store.orderingPaused }">
            <div class="pause-control-head">
              <div class="pause-control-info">
                <strong>{{ store.orderingPaused ? 'Pemesanan Web Sedang Dijeda' : 'Pemesanan Web Aktif (Bisa Checkout)' }}</strong>
                <span>Pelanggan tetap bisa melihat menu, harga, dan varian meski pemesanan dijeda.</span>
              </div>
              <button
                type="button"
                class="btn-pause-toggle"
                :class="{ 'is-paused': store.orderingPaused }"
                :disabled="pauseSaving"
                @click="toggleOrderingPause"
              >
                <AppIcon :name="store.orderingPaused ? 'check' : 'clock'" :size="14" />
                <span>{{ pauseSaving ? 'Menyimpan...' : (store.orderingPaused ? 'Buka Pemesanan Lagi' : 'Jeda Pemesanan') }}</span>
              </button>
            </div>
            <div class="pause-msg-row">
              <input
                v-model="pauseMsgInput"
                type="text"
                class="pause-msg-input"
                placeholder="Pesan jeda opsional (mis. Pemesanan dibuka lagi jam 13.00 WIB)"
              />
              <button
                v-if="store.orderingPaused"
                type="button"
                class="btn-act btn-detail"
                :disabled="pauseSaving"
                @click="store.setOrderingPause(true, pauseMsgInput.trim() || null); showToast('Pesan jeda diperbarui.')"
              >
                <span>Simpan Pesan</span>
              </button>
            </div>
          </div>

          <!-- Lokasi Pengambilan (dipakai otomatis di pesan WhatsApp pelanggan) -->
          <div class="pause-control-box">
            <div class="pause-control-head">
              <div class="pause-control-info">
                <strong>Lokasi Pengambilan Pesanan</strong>
                <span>Jika diisi, pesan WhatsApp ke pelanggan akan menampilkan lokasi ini (bukan teks template).</span>
              </div>
            </div>
            <div class="pause-msg-row">
              <input
                v-model="pickupLocationInput"
                type="text"
                class="pause-msg-input"
                placeholder="Contoh: Lobby Gedung A Telkom University Jakarta Kampus Minangkabau"
              />
              <button
                type="button"
                class="btn-act btn-detail"
                :disabled="pickupLocationSaving"
                @click="savePickupLocation"
              >
                <span>{{ pickupLocationSaving ? 'Menyimpan...' : 'Simpan Lokasi' }}</span>
              </button>
            </div>
          </div>

          <p class="token-hero-hint">
            <strong>Alur Kerja:</strong> Pelanggan melihat menu tanpa login, lalu di halaman
            pembayaran memasukkan nama + nomor WhatsApp.
            <template v-if="store.activeMode === 'preorder'">
              Pada mode <strong>Open PO</strong> pesanan hanya tercatat setelah bukti pembayaran
              diunggah, dan masuk otomatis ke batch <strong>{{ store.activeBatch?.name || '—' }}</strong>.
            </template>
            <template v-else>
              Pada mode <strong>On-site</strong> pesanan langsung tercatat; bayar di kasir atau
              transfer + bukti.
            </template>
            Setiap pesanan dibuat & setiap status berubah, WhatsApp customer dikirimi kabar otomatis.
          </p>

          <!-- Status gateway WhatsApp -->
          <div class="wa-gateway-box" :class="{ connected: store.waConnected }">
            <div class="wa-gateway-head">
              <AppIcon name="phone" :size="18" />
              <div class="wa-gateway-text">
                <strong>WhatsApp Otomatis {{ store.waConnected ? 'Terhubung' : 'Belum Terhubung' }}</strong>
                <span>
                  <template v-if="store.waConnected">
                    Pesanan & perubahan status terkirim otomatis ke nomor customer.
                  </template>
                  <template v-else-if="store.waQr">
                    Scan QR dengan nomor WA khusus pengirim (Perangkat Tertaut).
                  </template>
                  <template v-else>
                    Menunggu gateway wa-gateway… pastikan service berjalan.
                  </template>
                </span>
              </div>
              <span class="wa-status-pill" :class="{ on: store.waConnected }">
                {{ store.waConnected ? 'ON' : 'OFF' }}
              </span>
            </div>
            <div v-if="!store.waConnected && store.waQr" class="wa-qr-row">
              <img :src="store.waQr" alt="QR pairing WhatsApp" class="wa-qr-img" />
              <div class="wa-qr-actions">
                <button type="button" class="btn-act btn-print" @click="refreshWaStatus">
                  <AppIcon name="rotate-ccw" :size="14" />
                  <span>Muat Ulang QR</span>
                </button>
              </div>
            </div>
            <div v-if="store.waConnected" class="wa-release-row">
              <button
                type="button"
                class="btn-act btn-cancel-order"
                :disabled="isReleasingWa"
                title="Putuskan nomor WA yang terpairing — perlu scan QR ulang, tanpa buka WhatsApp di HP"
                @click="releaseWaSession"
              >
                <AppIcon name="close" :size="14" />
                <span>{{ isReleasingWa ? 'Melepas…' : 'Lepas Sesi WA' }}</span>
              </button>
              <span class="wa-release-hint">Melepas nomor yang terpairing. QR baru muncul otomatis untuk scan ulang.</span>
            </div>
          </div>
        </section>

        <!-- 2. QUICK STATS ROW -->
        <section class="admin-stats-grid">
          <div class="stat-card">
            <div class="stat-icon-wrap bg-sage">
              <AppIcon name="receipt" :size="20" />
            </div>
            <div class="stat-info">
              <span class="stat-label">Pesanan Aktif</span>
              <strong class="stat-val font-mono">{{ activeOrderHistory.length }}</strong>
              <span v-if="cancelledOrdersCount > 0" class="stat-sub">
                dari {{ orderHistory.length }} total masuk
              </span>
            </div>
          </div>

          <div class="stat-card">
            <div class="stat-icon-wrap bg-peach">
              <AppIcon name="cash" :size="20" />
            </div>
            <div class="stat-info">
              <span class="stat-label">Total Omset Bersih</span>
              <strong class="stat-val font-mono">{{ formatRupiah(totalRevenue) }}</strong>
              <span v-if="cancelledRevenue > 0" class="stat-sub stat-sub-danger font-mono">
                -{{ formatRupiah(cancelledRevenue) }} batal
              </span>
            </div>
          </div>

          <div class="stat-card">
            <div class="stat-icon-wrap bg-charcoal">
              <AppIcon name="bag" :size="20" />
            </div>
            <div class="stat-info">
              <span class="stat-label">Total Porsi Terjual</span>
              <strong class="stat-val font-mono">{{ totalPortionsSold }} Porsi</strong>
            </div>
          </div>

          <div class="stat-card">
            <div class="stat-icon-wrap bg-sage">
              <AppIcon name="shield-check" :size="20" />
            </div>
            <div class="stat-info">
              <span class="stat-label">Belum Lunas</span>
              <strong class="stat-val font-mono">{{ unpaidActiveOrdersCount }}</strong>
            </div>
          </div>

          <div class="stat-card stat-card-cancelled">
            <div class="stat-icon-wrap bg-danger-soft">
              <AppIcon name="close" :size="20" />
            </div>
            <div class="stat-info">
              <span class="stat-label">Pesanan Dibatalkan</span>
              <strong class="stat-val stat-val-danger font-mono">{{ cancelledOrdersCount }} Pesanan</strong>
              <span class="stat-sub stat-sub-danger font-mono">{{ formatRupiah(cancelledRevenue) }}</span>
            </div>
          </div>
        </section>

        <!-- ================= TAB 1: ORDERS LIST ================= -->
        <section v-if="activeTab === 'orders'" class="content-section-card">
          <div class="section-top-bar">
            <div class="section-title-wrap">
              <h2 class="section-title">Daftar Pesanan Masuk Pelanggan</h2>
              <span class="section-subtitle">Pantau pesanan, tampilkan QRIS pembayaran, dan cetak struk</span>
            </div>

            <div class="header-actions">
              <button
                type="button"
                class="btn-export"
                @click="openOnsiteRecap"
                title="Lihat rekap pesanan On-site yang statusnya belum selesai"
              >
                <AppIcon name="coffee" :size="14" />
                <span>Rekap On-site</span>
              </button>

              <button
                type="button"
                class="btn-export"
                :disabled="isExporting || filteredOrders.length === 0"
                @click="handleExport('csv')"
                title="Unduh data penjualan sebagai CSV (dibuka di Excel)"
              >
                <AppIcon name="receipt" :size="14" />
                <span>{{ isExporting ? 'Mengunduh...' : 'Export CSV' }}</span>
              </button>

              <button
                type="button"
                class="btn-export btn-export-primary"
                :disabled="isExporting || filteredOrders.length === 0"
                @click="handleExport('xlsx')"
                title="Unduh data penjualan sebagai Excel (.xlsx)"
              >
                <AppIcon name="receipt" :size="14" />
                <span>{{ isExporting ? 'Mengunduh...' : 'Export Excel' }}</span>
              </button>

              <button 
                type="button" 
                class="btn-refresh" 
                @click="store.refreshOrdersFromDB(); fetchModeSettings(); showToast('Data pesanan & batch diperbarui dari database.')"
                title="Refresh Data dari Database"
              >
                <AppIcon name="sparkles" :size="14" />
                <span>Refresh Data</span>
              </button>
            </div>
          </div>

          <div class="table-search-row">
            <div class="table-filters-group">
              <div class="search-wrap">
                <AppIcon name="search" :size="16" class="search-icon" />
                <input 
                  v-model="searchQuery" 
                  type="text" 
                  placeholder="Cari kode pesanan, nama, nomor WhatsApp, batch..."
                  class="search-input"
                />
              </div>

              <select
                v-model="selectedBatchFilter"
                class="batch-filter-select"
                aria-label="Filter pesanan berdasarkan batch"
                title="Filter daftar pesanan berdasarkan batch Open PO atau On-site"
              >
                <option value="all">Semua Batch &amp; Mode ({{ orderHistory.length }})</option>
                <option value="onsite">On-site / Tanpa Batch ({{ onsiteOrdersCount }})</option>
                <option
                  v-for="b in batchFilterOptions"
                  :key="b.id"
                  :value="`batch:${b.id}`"
                >
                  {{ b.name }}{{ b.status === 'open' ? ' (Aktif)' : '' }} ({{ b.count }})
                </option>
              </select>

              <button
                v-if="searchQuery.trim() || selectedBatchFilter !== 'all'"
                type="button"
                class="btn-reset-filter"
                @click="searchQuery = ''; selectedBatchFilter = 'all'"
                title="Reset pencarian & filter batch"
              >
                Reset
              </button>
            </div>

            <span class="search-meta">
              <template v-if="filteredOrders.length > 0">
                Menampilkan {{ orderPageStart }}–{{ orderPageEnd }} dari {{ filteredOrders.length }} pesanan
              </template>
              <template v-else>
                Menampilkan 0 pesanan
              </template>
            </span>
          </div>

          <div v-if="filteredOrders.length === 0" class="empty-state text-center">
            <AppIcon name="bag" :size="36" class="empty-icon" />
            <p v-if="searchQuery.trim() || selectedBatchFilter !== 'all'">
              Tidak ada pesanan yang cocok dengan filter yang dipilih.
            </p>
            <p v-else>Belum ada data pesanan yang masuk.</p>
          </div>

          <template v-else>
            <div class="table-responsive">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>No. Pesanan</th>
                    <th>Waktu</th>
                    <th>Mode / Batch</th>
                    <th>Pelanggan</th>
                    <th>WhatsApp</th>
                    <th>Menu Pesanan</th>
                    <th>Total Biaya</th>
                    <th>Metode Bayar</th>
                    <th>Status Bayar</th>
                    <th>Penyiapan</th>
                    <th>Aksi Kasir</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="ord in paginatedOrders" :key="ord.orderId">
                  <td class="col-id font-mono">
                    <strong>{{ ord.orderId }}</strong>
                  </td>
                  <td class="col-time">{{ formatDate(ord.createdAt) }}</td>
                  <td class="col-channel">
                    <span class="badge-channel" :class="ord.channel === 'preorder' ? 'preorder' : 'pos'">
                      {{ ord.channel === 'preorder' ? 'Open PO' : 'On-site' }}
                    </span>
                    <span v-if="ord.batch?.name" class="batch-tag">{{ ord.batch.name }}</span>
                  </td>
                  <td class="col-name">
                    <strong>{{ ord.customer?.name || '-' }}</strong>
                  </td>
                  <td class="col-token">
                    <span class="badge-token font-mono">{{ ord.customer?.phone || '-' }}</span>
                  </td>
                  <td class="col-items">
                    <div class="items-summary" :title="ord.items?.map(i => `${i.name} (x${i.quantity})`).join(', ')">
                      {{ ord.items?.length || 0 }} Menu ({{ ord.items?.reduce((s, i) => s + (i.quantity || 1), 0) }} Porsi)
                    </div>
                  </td>
                  <td class="col-total font-mono font-bold">{{ formatRupiah(ord.breakdown?.total) }}</td>
                  <td class="col-payment">
                    <span class="badge-payment" :class="ord.payment?.method">
                      {{ ord.payment?.label || (ord.payment?.method === 'cash' ? 'Tunai di Kasir' : 'QRIS') }}
                    </span>
                  </td>
                  <td class="col-status">
                    <span 
                      class="badge-pay-status"
                      :class="{ 'paid': ord.payment?.paid }"
                    >
                      {{ ord.payment?.paid ? 'Lunas' : 'Menunggu Pembayaran' }}
                    </span>
                  </td>
                  <td class="col-prep-status">
                    <select 
                      class="select-prep-status"
                      :class="getPrepClass(ord.orderStatus)"
                      :value="normalizePrepStatus(ord.orderStatus)"
                      @change="handleUpdatePrepStatus(ord, $event.target.value)"
                      title="Ubah status penyiapan (mengirim notifikasi ke pelanggan jika Siap Diambil)"
                    >
                      <option value="Sedang Disiapkan">Sedang Disiapkan</option>
                      <option value="Siap Diambil">Siap Diambil</option>
                      <option value="Reschedule Pengambilan">Reschedule Pengambilan</option>
                      <option value="Selesai">Selesai</option>
                      <option value="Batal">Batal</option>
                    </select>
                  </td>
                  <td class="col-actions">
                    <div class="actions-row">
                      <button 
                        type="button" 
                        class="btn-act btn-detail" 
                        @click="openOrderDetail(ord)"
                        title="Buka QRIS & Detail Pembayaran"
                      >
                        <AppIcon name="qr-code" :size="14" />
                        <span>Detail</span>
                      </button>

                      <button 
                        type="button" 
                        class="btn-act btn-print" 
                        @click="handlePrintReceipt(ord, 'both')"
                        :disabled="isPrinting || !ord.payment?.paid || ord.orderStatus === 'Batal' || ord.orderStatus === 'Dibatalkan'"
                        :title="ord.orderStatus === 'Batal' || ord.orderStatus === 'Dibatalkan' ? 'Pesanan telah dibatalkan' : ord.payment?.paid ? 'Cetak 2 Struk Thermal (Dapur & Pelanggan)' : 'Aktif setelah pembayaran lunas'"
                      >
                        <AppIcon name="printer" :size="14" />
                        <span>Cetak Struk</span>
                      </button>

                      <!-- Tombol Batal: Mengubah status ke Batal, data tetap tersimpan di riwayat -->
                      <button 
                        v-if="ord.orderStatus !== 'Batal' && ord.orderStatus !== 'Dibatalkan'"
                        type="button" 
                        class="btn-act btn-cancel-order" 
                        @click="handleCancelOrder(ord)"
                        title="Batalkan pesanan (data tetap tersimpan di riwayat)"
                      >
                        <AppIcon name="close" :size="14" />
                        <span>Batal</span>
                      </button>

                      <!-- Tombol Aktifkan Lagi: Jika pesanan sudah dibatalkan, bisa dipulihkan -->
                      <button 
                        v-else
                        type="button" 
                        class="btn-act btn-restore-order" 
                        @click="handleRestoreOrder(ord)"
                        title="Pulihkan dan aktifkan kembali pesanan ini"
                      >
                        <AppIcon name="rotate-ccw" :size="14" />
                        <span>Aktifkan</span>
                      </button>

                      <!-- Tombol Hapus: Menghapus permanen dari database -->
                      <button 
                        type="button" 
                        class="btn-act btn-delete-order" 
                        @click="handleDeleteOrder(ord)"
                        title="Hapus permanen pesanan dari database"
                      >
                        <AppIcon name="trash" :size="14" />
                        <span>Hapus</span>
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
            </div>

            <nav v-if="totalOrderPages > 1" class="orders-pagination" aria-label="Navigasi halaman pesanan">
              <span class="pagination-info font-mono">
                Halaman {{ currentOrderPage }} dari {{ totalOrderPages }}
              </span>
              <div class="pagination-controls">
                <button
                  type="button"
                  class="btn-page"
                  :disabled="currentOrderPage <= 1"
                  @click="goToOrderPage(currentOrderPage - 1)"
                >
                  ‹ Sebelumnya
                </button>

                <template v-for="(page, idx) in visibleOrderPages" :key="`${page}-${idx}`">
                  <span v-if="page === '...'" class="page-ellipsis" aria-hidden="true">…</span>
                  <button
                    v-else
                    type="button"
                    class="btn-page btn-page-num font-mono"
                    :class="{ active: page === currentOrderPage }"
                    :aria-current="page === currentOrderPage ? 'page' : undefined"
                    @click="goToOrderPage(page)"
                  >
                    {{ page }}
                  </button>
                </template>

                <button
                  type="button"
                  class="btn-page"
                  :disabled="currentOrderPage >= totalOrderPages"
                  @click="goToOrderPage(currentOrderPage + 1)"
                >
                  Berikutnya ›
                </button>
              </div>
            </nav>
          </template>
        </section>

        <!-- ================= TAB: POS KASIR (pesan langsung, lunas tunai) ================= -->
        <section v-if="activeTab === 'pos'" class="content-section-card">
          <div class="section-top-bar">
            <div>
              <h2 class="section-title">POS Kasir</h2>
              <span class="section-subtitle">Buat pesanan langsung di kasir — tunai & lunas seketika, tanpa lewat web</span>
            </div>
          </div>
          <AdminPosPanel :show-toast="showToast" />
        </section>

        <!-- ================= TAB 2: MENU MANAGEMENT ================= -->
        <section v-if="activeTab === 'menus'" class="content-section-card">
          <div class="section-top-bar">
            <div class="section-title-wrap">
              <h2 class="section-title">Kelola Daftar Menu & Status Stok</h2>
              <span class="section-subtitle">Edit harga, tambah menu baru, atau ubah status Tersedia / Habis</span>
            </div>

            <div class="menu-header-actions">
              <button type="button" class="btn-primary-action" @click="openAddMenuModal">
                <AppIcon name="plus" :size="16" />
                <span>Tambah Menu Baru</span>
              </button>
              <button type="button" class="btn-primary-action btn-bundle-action" @click="openBundleModal">
                <AppIcon name="bag" :size="16" />
                <span>Buat Paket Bundling</span>
              </button>
            </div>
          </div>

          <!-- Kelola kategori menu -->
          <div class="category-manager-card">
            <span class="cat-man-title">Kategori Menu</span>
            <div class="cat-man-add">
              <input
                v-model="newCategoryName"
                type="text"
                placeholder="Nama kategori baru…"
                class="form-input"
                @keyup.enter="handleAddCategory"
              />
              <button type="button" class="btn-primary-action" @click="handleAddCategory">
                <AppIcon name="plus" :size="14" />
                <span>Tambah</span>
              </button>
            </div>
            <div class="cat-man-list">
              <div v-for="cat in store.categories" :key="cat.id" class="cat-man-row">
                <template v-if="editingCategoryId === cat.id">
                  <input
                    v-model="editingCategoryName"
                    type="text"
                    class="form-input"
                    @keyup.enter="handleRenameCategory(cat.id)"
                  />
                  <button type="button" class="btn-act btn-print" @click="handleRenameCategory(cat.id)">
                    <AppIcon name="check" :size="13" />
                    <span>Simpan</span>
                  </button>
                  <button type="button" class="btn-act btn-cancel-order" @click="cancelRenameCategory">
                    <AppIcon name="close" :size="13" />
                    <span>Batal</span>
                  </button>
                </template>
                <template v-else>
                  <span class="cat-man-name">{{ cat.name }}</span>
                  <span class="cat-man-count">{{ categoryMenuCount(cat.name) }} menu</span>
                  <button type="button" class="btn-act btn-print" @click="startRenameCategory(cat)">
                    <AppIcon name="sparkles" :size="13" />
                    <span>Ubah</span>
                  </button>
                  <button type="button" class="btn-act btn-cancel-order" @click="handleDeleteCategory(cat)">
                    <AppIcon name="trash" :size="13" />
                    <span>Hapus</span>
                  </button>
                </template>
              </div>
              <p v-if="store.categories.length === 0" class="cat-man-empty">Belum ada kategori.</p>
            </div>
          </div>

          <div class="menu-admin-grid">
            <div 
              v-for="item in menuItems" 
              :key="item.id" 
              class="menu-admin-card"
              :class="{ 'is-out-of-stock': item.is_available === false }"
            >
              <div class="card-thumb">
                <img :src="api.fileUrl(item.image)" :alt="item.name" class="thumb-img" />
                <span 
                  class="stock-status-pill"
                  :class="item.is_available !== false ? 'available' : 'empty'"
                >
                  {{ item.is_available !== false
                    ? (item.effective_stock !== null && item.effective_stock !== undefined ? `Stok: ${item.effective_stock}` : 'Tersedia')
                    : 'Habis' }}
                </span>
              </div>

              <div class="card-details">
                <div class="menu-cat-tag">{{ item.category }}</div>
                <h3 class="menu-item-name">
                  {{ item.name }}
                  <span v-if="item.is_bundle" class="bundle-tag">PAKET</span>
                </h3>
                <p v-if="item.is_bundle" class="bundle-contents-line">Isi: {{ bundleContentsLabel(item.bundle_items, menuItems) }}</p>
                <p v-if="parseVariants(item.variants).length > 0" class="variants-admin-line">Varian: {{ variantsLabel(item.variants) }}</p>
                <p class="menu-item-desc">{{ item.description }}</p>
                <div class="menu-price-tag font-mono">{{ formatRupiah(item.price) }}</div>
                <div v-if="item.is_bundle && bundleSaveInfo(item).savings > 0" class="bundle-save-row">
                  <span class="bundle-was font-mono">{{ formatRupiah(bundleSaveInfo(item).sum) }}</span>
                  <span class="bundle-save-pill">Hemat {{ formatRupiah(bundleSaveInfo(item).savings) }}</span>
                </div>

                <!-- Availability Toggle Switch (ON / OFF) -->
                <div class="toggle-availability-row">
                  <span class="toggle-label">Status Ketersediaan:</span>
                  <button 
                    type="button" 
                    class="btn-switch-toggle"
                    :class="item.is_available !== false ? 'switch-on' : 'switch-off'"
                    :title="item.is_available !== false ? 'Status ON (Tersedia) — Klik untuk ubah ke OFF' : 'Status OFF (Habis) — Klik untuk ubah ke ON'"
                    @click="handleToggleAvailability(item.id, item.is_available)"
                  >
                    <span class="switch-ball"></span>
                    <span class="switch-label-text">{{ item.is_available !== false ? '' : '' }}</span>
                  </button>
                </div>

                <div class="card-admin-actions">
                  <button type="button" class="btn-edit-item" @click="openEditMenuModal(item)">
                    <AppIcon name="sparkles" :size="13" />
                    <span>Edit Menu</span>
                  </button>
                  <button type="button" class="btn-delete-item" @click="handleDeleteMenu(item)">
                    <AppIcon name="close" :size="13" />
                    <span>Hapus</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- ================= TAB 3: MODE & BATCH OPEN PO ================= -->
        <section v-if="activeTab === 'mode'" class="content-section-card">
          <div class="section-top-bar">
            <div class="section-title-wrap">
              <h2 class="section-title">Mode Pemesanan & Batch Open PO</h2>
              <span class="section-subtitle">
                Nyalakan/matikan tiap mode, lalu buka batch Open PO baru. Hanya satu batch yang aktif pada satu waktu.
              </span>
            </div>

            <button type="button" class="btn-refresh" @click="fetchModeSettings">
              <AppIcon name="sparkles" :size="14" />
              <span>Muat Ulang</span>
            </button>
          </div>

          <!-- Buat / Edit batch -->
          <div class="batch-form-card">
            <h3 class="batch-form-title">{{ editingBatchId ? 'Edit Batch Open PO' : 'Buat / Buka Batch Open PO Baru' }}</h3>
            <div class="batch-form-grid">
              <div class="input-field-batch">
                <label class="field-label-batch" for="batch-name">Nama Batch *</label>
                <input
                  id="batch-name"
                  v-model="batchForm.name"
                  type="text"
                  placeholder="Contoh: Batch 3 — Jumat 12 Des"
                  class="text-input-batch"
                />
              </div>
              <div class="input-field-batch">
                <label class="field-label-batch" for="batch-deadline">Batas Akhir Pesan</label>
                <input
                  id="batch-deadline"
                  v-model="batchForm.orderDeadline"
                  type="datetime-local"
                  class="text-input-batch"
                />
              </div>
              <div class="input-field-batch">
                <label class="field-label-batch" for="batch-pickup">Siap Diambil</label>
                <input
                  id="batch-pickup"
                  v-model="batchForm.pickupDate"
                  type="datetime-local"
                  class="text-input-batch"
                />
              </div>
              <div class="input-field-batch batch-notes-field">
                <label class="field-label-batch" for="batch-notes">Keterangan / Lokasi Pengambilan</label>
                <input
                  id="batch-notes"
                  v-model="batchForm.notes"
                  type="text"
                  placeholder="Contoh: Ambil di Meja Depan Gedung A / Bawa bukti bayar"
                  class="text-input-batch"
                />
              </div>
              <div v-if="!editingBatchId" class="input-field-batch batch-activate-field">
                <label class="batch-activate-check">
                  <input type="checkbox" v-model="batchForm.activateNow" />
                  <span>Langsung aktifkan sekarang (otomatis menutup batch yang sedang berjalan)</span>
                </label>
                <span class="field-hint">
                  {{ batchForm.activateNow
                    ? 'Batch langsung dibuka untuk pelanggan.'
                    : 'Batch masuk daftar antrean (Terjadwal) tanpa menutup batch yang sedang aktif.' }}
                </span>
              </div>
              <div class="input-field-batch batch-form-action">
                <div class="batch-action-btns">
                  <button type="button" class="btn-primary-action" :disabled="isCreatingBatch" @click="createBatch">
                    <AppIcon :name="editingBatchId ? 'check' : 'plus'" :size="16" />
                    <span>
                      {{ isCreatingBatch
                        ? 'Menyimpan...'
                        : (editingBatchId ? 'Simpan Perubahan' : (batchForm.activateNow ? 'Buka Batch' : 'Simpan ke Daftar')) }}
                    </span>
                  </button>
                  <button v-if="editingBatchId" type="button" class="btn-act btn-cancel-order" @click="cancelEditBatch">
                    <AppIcon name="close" :size="14" />
                    <span>Batal Edit</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- Peringatan: gateway WA putus -->
          <div v-if="!store.waConnected" class="tokens-intro-banner warn">
            <AppIcon name="phone" :size="18" />
            <span><strong>WhatsApp otomatis mati.</strong> Notifikasi pesanan tidak terkirim sampai gateway terhubung (scan QR di kartu atas) — tombol kirim manual tetap bisa dipakai.</span>
          </div>

          <!-- Daftar batch -->
          <div v-if="batchList.length === 0" class="empty-state text-center">
            <AppIcon name="clock" :size="36" class="empty-icon" />
            <p>Belum ada batch Open PO. Buat batch pertama di atas.</p>
          </div>

          <div v-else class="batch-list">
            <div v-for="b in batchList" :key="b.id" class="batch-card" :class="{ open: b.status === 'open', scheduled: b.status === 'scheduled' }">
              <div class="batch-card-head">
                <strong class="batch-card-name">{{ b.name }}</strong>
                <span class="batch-status-tag" :class="b.status">
                  {{ b.status === 'open' ? 'Dibuka' : (b.status === 'scheduled' ? 'Terjadwal' : 'Ditutup') }}
                </span>
              </div>
              <div class="batch-card-meta">
                <span><AppIcon name="clock" :size="13" /> Batas pesan: <strong>{{ formatDateTimeShort(b.orderDeadline) }}</strong></span>
                <span><AppIcon name="map-pin" :size="13" /> Siap ambil: <strong>{{ formatDateTimeShort(b.pickupDate) }}</strong></span>
                <span v-if="b.notes" class="batch-notes-meta"><AppIcon name="receipt" :size="13" /> Ket: <strong>{{ b.notes }}</strong></span>
              </div>
              <div class="batch-card-actions">
                <button type="button" class="btn-act btn-detail" @click="openBatchRecap(b)" title="Lihat rekap pesanan & item pada batch ini">
                  <AppIcon name="receipt" :size="14" />
                  <span>Rekap</span>
                </button>
                <button type="button" class="btn-act btn-detail" @click="startEditBatch(b)" title="Edit nama, waktu, atau keterangan batch">
                  <AppIcon name="sparkles" :size="14" />
                  <span>Edit</span>
                </button>
                <button v-if="b.status === 'open'" type="button" class="btn-act btn-cancel-order" @click="closeBatch(b.id)">
                  <AppIcon name="close" :size="14" />
                  <span>Tutup Batch</span>
                </button>
                <button v-else type="button" class="btn-act btn-print" @click="reopenBatch(b.id)">
                  <AppIcon name="rotate-ccw" :size="14" />
                  <span>{{ b.status === 'scheduled' ? 'Aktifkan' : 'Buka Lagi' }}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- ================= TAB 4: ANALISIS PENJUALAN ================= -->
        <section v-if="activeTab === 'analisis'" class="content-section-card">
          <div class="section-top-bar">
            <div class="section-title-wrap">
              <h2 class="section-title">Analisis Penjualan</h2>
              <span class="section-subtitle">Menu paling laris & metode pembayaran favorit (seluruh data)</span>
            </div>

            <button
              type="button"
              class="btn-refresh"
              :disabled="statsLoading"
              @click="fetchSalesStats"
              title="Muat ulang analisis"
            >
              <AppIcon name="sparkles" :size="14" />
              <span>{{ statsLoading ? 'Memuat...' : 'Muat Ulang' }}</span>
            </button>
          </div>

          <div v-if="analyticsTopMenus.length === 0 && analyticsPayments.length === 0" class="empty-state text-center">
            <AppIcon name="chart" :size="36" class="empty-icon" />
            <p>Belum ada data penjualan untuk dianalisis.</p>
          </div>

          <div v-else class="analytics-grid">
            <!-- Menu paling banyak dibeli -->
            <div class="analytics-card">
              <h3 class="analytics-card-title">
                <AppIcon name="bag" :size="16" />
                <span>Menu Paling Laris</span>
              </h3>
              <ol class="rank-list">
                <li v-for="(m, idx) in analyticsTopMenus.slice(0, 5)" :key="m.name" class="rank-row">
                  <span class="rank-num font-mono">{{ idx + 1 }}</span>
                  <div class="rank-info">
                    <div class="rank-name-row">
                      <strong>{{ m.name }}</strong>
                      <span class="font-mono">{{ m.qty }} porsi</span>
                    </div>
                    <div class="rank-bar">
                      <div class="rank-bar-fill" :style="{ width: ((m.qty / topMenuMaxQty) * 100).toFixed(1) + '%' }"></div>
                    </div>
                    <div class="rank-sub font-mono">{{ formatRupiah(m.revenue) }} · {{ m.orders }} pesanan</div>
                  </div>
                </li>
              </ol>
            </div>

            <!-- Metode pembayaran paling dipilih -->
            <div class="analytics-card">
              <h3 class="analytics-card-title">
                <AppIcon name="cash" :size="16" />
                <span>Metode Pembayaran Favorit</span>
              </h3>
              <ul class="pay-list">
                <li v-for="p in analyticsPayments" :key="p.method" class="pay-row">
                  <strong>{{ p.label }}</strong>
                  <span class="font-mono">{{ p.count }}x ({{ p.pct }}%)</span>
                </li>
              </ul>
              <p v-if="analyticsPayments.length" class="pay-winner">
                Paling dipilih: <strong>{{ analyticsPayments[0].label }}</strong>
                ({{ analyticsPayments[0].count }} transaksi, {{ analyticsPayments[0].pct }}%)
              </p>
            </div>
          </div>

          <!-- Pendapatan per item (paket bundel diuraikan ke item penyusunnya) -->
          <div class="analytics-card" style="margin-top: 1.25rem;">
            <div class="item-revenue-head">
              <h3 class="analytics-card-title" style="margin-bottom: 0;">
                <AppIcon name="wallet" :size="16" />
                <span>Pendapatan per Item</span>
              </h3>
              <select
                v-model="analisisBatchFilter"
                class="batch-filter-select"
                aria-label="Filter pendapatan per item berdasarkan batch"
                title="Filter pendapatan per item berdasarkan batch Open PO atau On-site"
              >
                <option value="all">Semua Batch &amp; Mode</option>
                <option value="onsite">On-site / Tanpa Batch ({{ onsiteOrdersCount }})</option>
                <option
                  v-for="b in batchFilterOptions"
                  :key="b.id"
                  :value="`batch:${b.id}`"
                >
                  {{ b.name }}{{ b.status === 'open' ? ' (Aktif)' : '' }} ({{ b.count }})
                </option>
              </select>
            </div>
            <p class="rank-sub" style="margin: 0 0 1rem;">
              Dihitung per item/menu individu — paket bundel diuraikan ke isi itemnya (bukan per paket),
              pesanan batal dikecualikan. Total semua item = omset pada filter terpilih.
            </p>
            <div v-if="itemRevenueRows.length === 0" class="variant-empty">
              Tidak ada penjualan pada filter batch ini.
            </div>
            <ol v-else class="rank-list">
              <li v-for="(r, idx) in itemRevenueRows" :key="r.name" class="rank-row">
                <span class="rank-num font-mono">{{ idx + 1 }}</span>
                <div class="rank-info">
                  <div class="rank-name-row">
                    <strong>{{ r.name }}</strong>
                    <span class="font-mono">{{ formatRupiah(r.revenue) }}</span>
                  </div>
                  <div class="rank-bar">
                    <div class="rank-bar-fill" :style="{ width: ((r.revenue / itemRevenueMax) * 100).toFixed(1) + '%' }"></div>
                  </div>
                  <div class="rank-sub font-mono">
                    {{ r.qty }} porsi · {{ r.orders }} pesanan ·
                    {{ itemRevenueTotal > 0 ? ((r.revenue / itemRevenueTotal) * 100).toFixed(1).replace('.', ',') : '0,0' }}% dari total
                  </div>
                </div>
              </li>
            </ol>
            <p v-if="itemRevenueRows.length > 0" class="pay-winner" style="margin-top: 1rem;">
              Total pendapatan (filter ini): <strong>{{ formatRupiah(itemRevenueTotal) }}</strong>
            </p>
          </div>

          <!-- Ulasan & Rating Pelanggan -->
          <div class="analytics-card" style="margin-top: 1.25rem;">
            <h3 class="analytics-card-title">
              <AppIcon name="sparkles" :size="16" />
              <span>Rating & Ulasan Pelanggan ({{ adminRatings.total }}) — Rata-rata ★ {{ Number(adminRatings.average || 0).toFixed(1) }} / 5</span>
            </h3>
            <div v-if="(adminRatings.ratings || []).length === 0" class="variant-empty">
              Belum ada rating dari pelanggan. Link rating otomatis dikirim ke WhatsApp saat pesanan berstatus "Selesai".
            </div>
            <div v-else class="recap-orders-list">
              <div v-for="r in adminRatings.ratings" :key="r.id" class="recap-order-row">
                <div class="recap-order-main">
                  <strong>{{ r.customerName }}</strong>
                  <span class="font-mono">{{ r.orderId }}</span>
                  <span style="color: #F59E0B; font-weight: 800;">{{ '★'.repeat(r.rating) }}{{ '☆'.repeat(5 - r.rating) }} ({{ r.rating }}/5)</span>
                </div>
                <div v-if="r.comment" class="recap-order-items">"{{ r.comment }}"</div>
              </div>
            </div>
          </div>
        </section>

        <!-- ================= TAB 5: PENGATURAN IKON & BRANDING ================= -->
        <section v-if="activeTab === 'branding'" class="content-section-card branding-section-card">
          <div class="section-top-bar">
            <div class="section-title-wrap">
              <h2 class="section-title">Pengaturan Ikon & Branding</h2>
              <span class="section-subtitle">
                Atur ikon logo navbar, favicon tab browser, dan nama brand secara dinamis. Default resmi adalah <strong>Daun Organik (leaf)</strong>.
              </span>
            </div>

            <div class="branding-top-actions">
              <button
                type="button"
                class="btn-reset-default"
                :disabled="isSavingBranding"
                @click="handleResetBranding"
                title="Kembalikan ikon & brand ke default sistem"
              >
                <AppIcon name="rotate-ccw" :size="14" />
                <span>Kembalikan Default</span>
              </button>
              <button
                type="button"
                class="btn-primary-action"
                :disabled="isSavingBranding"
                @click="handleSaveBranding"
              >
                <AppIcon :name="isSavingBranding ? 'sparkles' : 'shield-check'" :size="16" />
                <span>{{ isSavingBranding ? 'Menyimpan...' : 'Simpan Ikon & Brand' }}</span>
              </button>
            </div>
          </div>

          <!-- Live Visual Simulation Preview -->
          <div class="branding-preview-deck">
            <div class="preview-deck-header">
              <h3 class="preview-deck-title">
                <AppIcon name="sparkles" :size="16" />
                <span>Pratinjau Langsung (Realtime Live Preview)</span>
              </h3>
              <span class="preview-live-indicator">
                <span class="live-dot-pulse"></span>
                <span>Sinkronisasi Otomatis</span>
              </span>
            </div>

            <div class="preview-cards-grid">
              <!-- Preview 1: Browser Tab Favicon Simulation -->
              <div class="preview-card">
                <div class="preview-card-header">
                  <span class="preview-label">Ikon Tab Browser (Favicon)</span>
                  <span class="preview-status-pill">Tab Browser Pelanggan & Admin</span>
                </div>
                <div class="browser-window-mockup">
                  <div class="browser-tab-bar">
                    <div class="browser-tab active-tab-mock">
                      <span class="mock-favicon-wrap">
                        <img v-if="isCustomImage(brandingForm.icon)" :src="api.fileUrl(brandingForm.icon)" alt="Favicon" class="mock-favicon-img" />
                        <AppIcon v-else :name="brandingForm.icon || 'leaf'" :size="14" />
                      </span>
                      <span class="mock-tab-title">{{ (brandingForm.name || 'sikopi').toLowerCase() }} | Kopi Pilihan & Santapan Bernutrisi</span>
                      <span class="mock-tab-close">&times;</span>
                    </div>
                    <div class="mock-new-tab">+</div>
                  </div>
                  <div class="browser-address-bar">
                    <span class="mock-lock">ðŸ”’</span>
                    <span class="mock-url">https://sikopi.local/menu</span>
                  </div>
                </div>
              </div>

              <!-- Preview 2: Navbar Brand Simulation -->
              <div class="preview-card">
                <div class="preview-card-header">
                  <span class="preview-label">Logo Navbar Aplikasi</span>
                  <span class="preview-status-pill">Header Navigasi Mobile & Desktop</span>
                </div>
                <div class="navbar-preview-mockup">
                  <div class="navbar-mock-left">
                    <div class="mock-brand-box">
                      <img v-if="isCustomImage(brandingForm.icon)" :src="api.fileUrl(brandingForm.icon)" alt="Brand Logo" class="mock-brand-img" />
                      <AppIcon v-else :name="brandingForm.icon || 'leaf'" :size="20" stroke-width="2" />
                    </div>
                    <div class="mock-brand-texts">
                      <span class="mock-brand-name" :style="{ fontFamily: previewFontFamily }">{{ brandingForm.name || 'SIKopi' }}</span>
                      <span class="mock-brand-caption">Menu Hidangan Sehat</span>
                    </div>
                  </div>
                  <div class="navbar-mock-right">
                    <span class="mock-nav-pill">Pilihan Menu</span>
                    <span class="mock-nav-pill">Daftar Pesanan</span>
                    <span class="mock-nav-cart">ðŸ›’ 0</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Configuration Form Grid -->
          <div class="branding-config-grid">
            <!-- 1. Preset Icons Section -->
            <div class="config-panel">
              <div class="panel-header">
                <h3 class="panel-title">1. Pilih Ikon Bawaan (Preset)</h3>
                <span class="panel-sub">Pilih salah satu ikon vektor siap pakai tanpa perlu mengunggah berkas</span>
              </div>

              <div class="preset-icons-grid">
                <button
                  v-for="item in presetIcons"
                  :key="item.id"
                  type="button"
                  class="preset-icon-card"
                  :class="{ selected: brandingForm.icon === item.id }"
                  @click="selectPresetIcon(item.id)"
                >
                  <div class="preset-icon-box">
                    <AppIcon :name="item.id" :size="24" />
                  </div>
                  <div class="preset-info">
                    <div class="preset-title-row">
                      <span class="preset-label">{{ item.label }}</span>
                      <span v-if="item.isDefault" class="preset-badge-default">Default</span>
                      <span v-if="brandingForm.icon === item.id" class="preset-badge-active">Dipilih</span>
                    </div>
                    <p class="preset-desc">{{ item.desc }}</p>
                  </div>
                </button>
              </div>
            </div>

            <!-- 2. Custom Logo Upload & External URL -->
            <div class="config-panel">
              <div class="panel-header">
                <h3 class="panel-title">2. Unggah Logo Kustom atau URL Gambar</h3>
                <span class="panel-sub">Gunakan file logo milik sendiri (PNG, SVG, JPG, WebP)</span>
              </div>

              <!-- Upload Dropzone -->
              <div class="custom-logo-zone">
                <input
                  ref="brandLogoFileInputRef"
                  type="file"
                  accept="image/png, image/jpeg, image/svg+xml, image/webp"
                  style="display: none"
                  @change="handleBrandLogoUpload"
                />

                <div 
                  class="upload-dropzone-box" 
                  @click="triggerBrandLogoFileInput"
                  :class="{ 'is-uploading': isUploadingBrandLogo }"
                >
                  <div v-if="isCustomImage(brandingForm.icon)" class="custom-logo-active-preview">
                    <img :src="api.fileUrl(brandingForm.icon)" alt="Logo Kustom" class="active-logo-thumb" />
                    <div class="active-logo-info">
                      <strong>Logo Kustom Sedang Aktif</strong>
                      <span>Klik area ini untuk mengganti dengan gambar lain</span>
                    </div>
                    <button
                      type="button"
                      class="btn-remove-custom"
                      @click.stop="removeCustomIcon"
                      title="Hapus logo kustom dan kembali ke default"
                    >
                      <AppIcon name="close" :size="14" />
                      <span>Hapus</span>
                    </button>
                  </div>

                  <div v-else class="upload-dropzone-content">
                    <div class="upload-icon-circle">
                      <AppIcon :name="isUploadingBrandLogo ? 'sparkles' : 'bag'" :size="22" />
                    </div>
                    <div class="upload-texts">
                      <strong>{{ isUploadingBrandLogo ? 'Sedang Mengunggah...' : 'Klik untuk Unggah Gambar Logo' }}</strong>
                      <span>Format PNG transparan, SVG, atau JPG (Maks. 5MB)</span>
                    </div>
                  </div>
                </div>

                <!-- External Image URL Option -->
                <div class="url-input-block">
                  <label class="config-label" for="brand-url-input">Atau Masukkan URL Gambar Eksternal:</label>
                  <div class="url-input-row">
                    <input
                      id="brand-url-input"
                      v-model="customIconUrlInput"
                      type="url"
                      placeholder="https://contoh.com/logo-sikopi.png"
                      class="admin-input"
                      @keyup.enter="applyCustomIconUrl"
                    />
                    <button
                      type="button"
                      class="btn-apply-url"
                      @click="applyCustomIconUrl"
                      :disabled="!customIconUrlInput.trim()"
                    >
                      Terapkan URL
                    </button>
                  </div>
                </div>

                <!-- Brand Name Configuration -->
                <div class="brand-name-block">
                  <label class="config-label" for="brand-name-input">Nama Brand / Kedai (Tampil di Navbar):</label>
                  <input
                    id="brand-name-input"
                    v-model="brandingForm.name"
                    type="text"
                    placeholder="SIKopi"
                    maxlength="30"
                    class="admin-input"
                  />
                  <span class="field-hint">Default resmi: <strong>SIKopi</strong></span>
                </div>
              </div>
            </div>

            <!-- 3. Font Selection Section -->
            <div class="config-panel font-config-panel">
              <div class="panel-header">
                <h3 class="panel-title">3. Pilih Gaya Font Nama Brand</h3>
                <span class="panel-sub">Atur jenis huruf untuk nama brand di navbar. Default adalah Permanent Marker (bawaan sekarang).</span>
              </div>

              <div class="preset-fonts-grid">
                <button
                  v-for="item in presetFonts"
                  :key="item.id"
                  type="button"
                  class="preset-icon-card preset-font-card"
                  :class="{ selected: brandingForm.font === item.id }"
                  @click="brandingForm.font = item.id"
                >
                  <div class="preset-info">
                    <div class="preset-title-row">
                      <span class="preset-label font-preview-sample" :style="{ fontFamily: item.fontFamily }">
                        {{ brandingForm.name || 'SIKopi' }}
                      </span>
                      <span v-if="item.isDefault" class="preset-badge-default">Default</span>
                      <span v-if="brandingForm.font === item.id" class="preset-badge-active">Dipilih</span>
                    </div>
                    <div class="preset-font-name">Font: <strong>{{ item.label }}</strong></div>
                    <p class="preset-desc">{{ item.desc }}</p>
                  </div>
                </button>
              </div>
            </div>
          </div>

          <!-- Bottom Footer Bar -->
          <div class="branding-footer-bar">
            <div class="footer-status-text">
              <span class="status-indicator-dot"></span>
              <span>
                Status aktif: 
                <strong>{{ isCustomImage(brandingForm.icon) ? 'Logo Gambar Kustom' : brandingForm.icon === 'coffee' ? 'Cangkir Kopi (Default)' : brandingForm.icon }}</strong>
                &bull; Brand: <strong>{{ brandingForm.name || 'SIKopi' }}</strong>
                &bull; Font: <strong>{{ (presetFonts.find(f => f.id === brandingForm.font) || {}).label || brandingForm.font }}</strong>
              </span>
            </div>
            <div class="footer-action-buttons">
              <button
                type="button"
                class="btn-reset-default"
                :disabled="isSavingBranding"
                @click="handleResetBranding"
              >
                <AppIcon name="rotate-ccw" :size="14" />
                <span>Kembalikan Default</span>
              </button>
              <button
                type="button"
                class="btn-primary-action"
                :disabled="isSavingBranding"
                @click="handleSaveBranding"
              >
                <AppIcon :name="isSavingBranding ? 'sparkles' : 'shield-check'" :size="16" />
                <span>{{ isSavingBranding ? 'Menyimpan...' : 'Simpan Ikon & Brand' }}</span>
              </button>
            </div>
          </div>
        </section>
      </main>

      <!-- ================= MODAL: DETAIL & QRIS & CETAK STRUK ================= -->
      <div v-if="selectedOrder" class="modal-backdrop" @click.self="closeOrderDetail">
        <div class="admin-detail-card">
          <div class="detail-header">
            <div>
              <span class="detail-badge font-mono">{{ selectedOrder.orderId }}</span>
              <h3 class="detail-title">Detail Pesanan & Kasir SIKopi</h3>
            </div>
            <button type="button" class="btn-detail-close" @click="closeOrderDetail">
              <AppIcon name="close" :size="18" />
            </button>
          </div>

          <div class="detail-body">
            <!-- Customer & Order Meta -->
            <div class="detail-cust-box">
              <div class="meta-line">
                <span class="lbl">Nama Pelanggan:</span>
                <strong>{{ selectedOrder.customer?.name }}</strong>
              </div>
              <div class="meta-line">
                <span class="lbl">Nomor WhatsApp:</span>
                <strong class="font-mono">{{ selectedOrder.customer?.phone || '-' }}</strong>
              </div>
              <div class="meta-line">
                <span class="lbl">Mode Pesanan:</span>
                <span>
                  <strong>{{ selectedOrder.channel === 'preorder' ? 'Open PO' : 'On-site' }}</strong>
                  <template v-if="selectedOrder.batch?.name"> · Batch {{ selectedOrder.batch.name }}</template>
                </span>
              </div>
              <div class="meta-line">
                <span class="lbl">Waktu Pemesanan:</span>
                <span>{{ formatDate(selectedOrder.createdAt) }}</span>
              </div>
              <div v-if="selectedOrder.customer?.specialRequest && selectedOrder.customer.specialRequest !== '-'" class="meta-line">
                <span class="lbl">Catatan Pelanggan:</span>
                <span class="text-peach font-bold">{{ selectedOrder.customer.specialRequest }}</span>
              </div>
              <div class="meta-line">
                <span class="lbl">Metode Pembayaran:</span>
                <strong class="text-sage">{{ selectedOrder.payment?.label || selectedOrder.payment?.method }}</strong>
              </div>
            </div>

            <!-- Bukti pembayaran terunggah (Open PO / transfer) -->
            <div v-if="selectedOrder.payment?.proof" class="proof-verify-card">
              <div class="proof-verify-head">
                <AppIcon name="shield-check" :size="18" />
                <h4 class="cash-title">Bukti Pembayaran dari Customer</h4>
                <span v-if="selectedOrder.payment?.paid" class="proof-verified-tag">Lunas</span>
                <span v-else class="proof-pending-tag">Belum diverifikasi</span>
              </div>
              <a :href="api.fileUrl(selectedOrder.payment.proof)" target="_blank" rel="noopener">
                <img
                  :src="api.fileUrl(selectedOrder.payment.proof)"
                  alt="Bukti pembayaran"
                  class="proof-verify-img"
                />
              </a>
              <p class="proof-verify-hint">
                Cocokkan nominal di bukti dengan total tagihan
                <strong>{{ formatRupiah(selectedOrder.breakdown?.total) }}</strong>
                sebelum menekan tombol konfirmasi.
              </p>
              <div class="qris-pay-action-row">
                <button
                  v-if="!selectedOrder.payment?.paid"
                  type="button"
                  class="btn-mark-paid"
                  @click="markOrderAsPaid(selectedOrder)"
                >
                  <AppIcon name="check" :size="18" />
                  <span>Bukti Sesuai — Tandai Lunas</span>
                </button>
                <button
                  v-else
                  type="button"
                  class="btn-act btn-cancel-order"
                  @click="revertPaidStatus(selectedOrder)"
                >
                  <AppIcon name="rotate-ccw" :size="14" />
                  <span>Kembalikan ke Belum Bayar</span>
                </button>
                <button
                  type="button"
                  class="btn-act btn-print"
                  :disabled="!selectedOrder.payment?.paid || isSendingReceipt"
                  :title="selectedOrder.payment?.paid ? 'Kirim nota digital langsung via WhatsApp' : 'Tersedia setelah lunas'"
                  @click="sendWaReceipt(selectedOrder)"
                >
                  <AppIcon name="phone" :size="14" />
                  <span>{{ isSendingReceipt ? 'Mengirim…' : 'Kirim Nota Digital' }}</span>
                </button>
              </div>
            </div>

            <!-- Dynamic QRIS Kasir: metode QRIS legacy, atau tab QRIS pada order cash -->
            <div v-else-if="selectedOrder.payment?.method === 'qris' || (selectedOrder.payment?.method === 'cash' && cashPayTab === 'qris' && !selectedOrder.payment?.proof)" class="qris-cashier-card">
              <!-- Tab Tunai/QRIS juga tampil di kartu QRIS agar kasir bisa kembali ke Tunai -->
              <div v-if="selectedOrder.payment?.method === 'cash'" class="mode-segmented" role="tablist" aria-label="Metode bayar di kasir">
                <button
                  type="button"
                  role="tab"
                  class="mode-seg-btn"
                  :class="{ active: cashPayTab === 'tunai' }"
                  @click="cashPayTab = 'tunai'"
                >
                  <AppIcon name="cash" :size="15" />
                  <span>Uang Tunai</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="mode-seg-btn"
                  :class="{ active: cashPayTab === 'qris' }"
                  @click="cashPayTab = 'qris'"
                >
                  <AppIcon name="qr-code" :size="15" />
                  <span>QRIS Dinamis</span>
                </button>
              </div>
              <div class="qris-cashier-header">
                <div class="qris-title-group">
                  <AppIcon name="qr-code" :size="22" class="qris-icon" />
                  <div>
                    <h4 class="qris-title">QRIS — Scan untuk Bayar</h4>
                    <p class="qris-subtitle">BCA, Mandiri, BRI, BNI, GoPay, OVO, ShopeePay, Dana, LinkAja</p>
                  </div>
                </div>
                <div class="qris-merchant-pill">
                  <span class="merchant-name-text">AZRIEL SABIQ GAMING GEAR</span>
                  <span class="nmid-mini-text font-mono">NMID: ID1026528966314 · A01</span>
                </div>
              </div>

              <!-- BIG DYNAMIC QR CODE DISPLAY -->
              <div class="qris-large-scan-wrapper">
                <div class="qris-large-qr-box">
                  <img 
                    :src="getOrderQrisUrl(selectedOrder)" 
                    :alt="`QRIS - ${formatRupiah(selectedOrder.breakdown?.total)}`" 
                    class="qris-large-img" 
                  />
                  <div class="qris-scan-hint">
                    <span class="hint-dot"></span>
                    <span>Arahkan kamera aplikasi bank / e-wallet ke QR code</span>
                  </div>
                </div>

                <div class="qris-nominal-banner">
                  <span class="nom-banner-label">TOTAL TAGIHAN</span>
                  <span class="nom-banner-value font-mono">{{ formatRupiah(selectedOrder.breakdown?.total) }}</span>
                  <span class="nom-banner-desc">Nominal otomatis terkunci di aplikasi pelanggan saat di-scan</span>
                </div>
              </div>

              <!-- Button to mark order as paid / revert to unpaid -->
              <div class="qris-pay-action-row">
                <button
                  v-if="!selectedOrder.payment?.paid"
                  type="button"
                  class="btn-mark-paid"
                  @click="markOrderAsPaid(selectedOrder)"
                >
                  <AppIcon name="check" :size="18" />
                  <span>Konfirmasi Sudah Dibayar</span>
                </button>
                <button
                  v-else
                  type="button"
                  class="btn-act btn-cancel-order"
                  @click="revertPaidStatus(selectedOrder)"
                >
                  <AppIcon name="rotate-ccw" :size="14" />
                  <span>Kembalikan ke Belum Bayar</span>
                </button>
              </div>
            </div>

            <!-- Bayar di Kasir: Tunai (kalkulator) atau QRIS dinamis -->
            <div v-else class="cash-cashier-card">
              <div class="mode-segmented" role="tablist" aria-label="Metode bayar di kasir">
                <button
                  type="button"
                  role="tab"
                  class="mode-seg-btn"
                  :class="{ active: cashPayTab === 'tunai' }"
                  @click="cashPayTab = 'tunai'"
                >
                  <AppIcon name="cash" :size="15" />
                  <span>Uang Tunai</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="mode-seg-btn"
                  :class="{ active: cashPayTab === 'qris' }"
                  @click="cashPayTab = 'qris'"
                >
                  <AppIcon name="qr-code" :size="15" />
                  <span>QRIS Dinamis</span>
                </button>
              </div>

              <template v-if="cashPayTab === 'tunai'">
              <div class="cash-cashier-header">
                <div class="cash-title-group">
                  <AppIcon name="cash" :size="22" class="cash-icon" />
                  <div>
                    <h4 class="cash-title">Pembayaran Tunai di Kasir</h4>
                    <p class="cash-subtitle">Validasi uang yang diterima dari pelanggan & hitung kembalian</p>
                  </div>
                </div>
                <span class="cash-status-pill" :class="selectedOrder.payment?.paid ? 'status-paid' : 'status-unpaid'">
                  <AppIcon :name="selectedOrder.payment?.paid ? 'check' : 'clock'" :size="13" />
                  <span>{{ selectedOrder.payment?.paid ? 'Sudah Lunas' : 'Menunggu Validasi Kasir' }}</span>
                </span>
              </div>

              <div class="cash-calc-body">
                <!-- Tagihan -->
                <div class="cash-summary-row">
                  <div class="cash-field-label">
                    <span class="main-label">Total Tagihan Pesanan:</span>
                    <span class="sub-label">Nominal yang harus dibayarkan pelanggan</span>
                  </div>
                  <div class="cash-tagihan-value font-mono">
                    {{ formatRupiah(selectedOrder.breakdown?.total) }}
                  </div>
                </div>

                <!-- Input Nominal Tunai Diterima (Jika belum bayar) -->
                <div v-if="!selectedOrder.payment?.paid" class="cash-input-section">
                  <label class="cash-input-label" for="cash-received-input">
                    <span>Uang Diterima dari Pelanggan:</span>
                    <span class="required">*</span>
                  </label>
                  
                  <div class="cash-input-wrapper">
                    <span class="cash-currency-prefix">Rp</span>
                    <input 
                      id="cash-received-input"
                      v-model.number="cashAmountReceived" 
                      type="number" 
                      min="0"
                      step="500"
                      placeholder="Masukkan nominal uang"
                      class="cash-input-field font-mono"
                    />
                  </div>

                  <!-- Preset Chips Uang Cepat -->
                  <div class="cash-preset-chips">
                    <span class="preset-label">Nominal Cepat:</span>
                    <button 
                      type="button" 
                      class="btn-preset-chip chip-pas"
                      :class="{ active: cashAmountReceived === (selectedOrder.breakdown?.total || 0) }"
                      @click="setCashReceived(selectedOrder.breakdown?.total)"
                    >
                      Uang Pas ({{ formatRupiah(selectedOrder.breakdown?.total) }})
                    </button>
                    <button 
                      v-for="amt in getCashPresets(selectedOrder.breakdown?.total)" 
                      :key="amt"
                      type="button" 
                      class="btn-preset-chip"
                      :class="{ active: cashAmountReceived === amt }"
                      @click="setCashReceived(amt)"
                    >
                      {{ formatRupiah(amt) }}
                    </button>
                  </div>

                  <!-- Kalkulasi Kembalian -->
                  <div class="cash-change-display" :class="{ 'is-sufficient': isCashSufficient, 'is-insufficient': !isCashSufficient && cashAmountReceived > 0 }">
                    <div class="change-info-col">
                      <span class="change-label">Kembalian Pelanggan:</span>
                      <span v-if="isCashSufficient" class="change-desc">Uang cukup. Serahkan kembalian sesuai nominal di samping.</span>
                      <span v-else-if="cashAmountReceived > 0" class="change-desc text-danger font-bold">
                        Uang tunai kurang {{ formatRupiah((selectedOrder.breakdown?.total || 0) - cashAmountReceived) }}
                      </span>
                      <span v-else class="change-desc">Masukkan nominal uang tunai yang diberikan pelanggan</span>
                    </div>
                    <div class="change-value font-mono" :class="{ 'text-sage': isCashSufficient, 'text-danger': !isCashSufficient && cashAmountReceived > 0 }">
                      {{ isCashSufficient ? formatRupiah(cashChange) : (cashAmountReceived > 0 ? `-${formatRupiah((selectedOrder.breakdown?.total || 0) - cashAmountReceived)}` : 'Rp 0') }}
                    </div>
                  </div>
                </div>

                <!-- Tampilan Rincian Setelah Lunas -->
                <div v-else class="cash-paid-summary">
                  <div class="paid-info-row">
                    <span class="paid-lbl">Uang Diterima:</span>
                    <span class="paid-val font-mono">{{ formatRupiah(selectedOrder.payment?.cashReceived || selectedOrder.breakdown?.total) }}</span>
                  </div>
                  <div class="paid-info-row">
                    <span class="paid-lbl">Kembalian Diberikan:</span>
                    <span class="paid-val font-mono text-sage font-bold">{{ formatRupiah(selectedOrder.payment?.cashChange || 0) }}</span>
                  </div>
                </div>

                <!-- Tombol Validasi Kasir -->
                <div class="cash-pay-action-row">
                  <button 
                    v-if="!selectedOrder.payment?.paid"
                    type="button" 
                    class="btn-validate-cash"
                    :disabled="!isCashSufficient || isValidatingCash"
                    @click="validateCashPayment(selectedOrder)"
                  >
                    <AppIcon name="check-circle" :size="18" />
                    <span>
                      {{ isValidatingCash ? 'Menyimpan Pembayaran...' : 'Validasi Pembayaran Tunai & Lunas' }}
                    </span>
                  </button>
                  <button
                    v-else
                    type="button"
                    class="btn-act btn-cancel-order"
                    @click="revertPaidStatus(selectedOrder)"
                  >
                    <AppIcon name="rotate-ccw" :size="14" />
                    <span>Kembalikan ke Belum Bayar</span>
                  </button>
                </div>
              </div>
              </template>
            </div>

            <!-- Preparation Status Controls (Dapur & Barista) -->
            <div class="detail-prep-control-card">
              <div class="prep-control-head">
                <div class="prep-title-group">
                  <AppIcon name="clock" :size="16" />
                  <span class="prep-control-title">Status Penyiapan Hidangan:</span>
                </div>
                <span class="prep-status-badge" :class="getPrepClass(selectedOrder.orderStatus)">
                  {{ normalizePrepStatus(selectedOrder.orderStatus) }}
                </span>
              </div>
              <p class="prep-control-sub">
                Mengubah status langsung tersinkron ke halaman status pelanggan. Untuk memberi kabar
                lewat WhatsApp, pakai tombol di bawah — WhatsApp terbuka dengan pesan sudah terisi,
                tinggal tekan <strong>Kirim</strong>.
              </p>
              <div class="prep-pill-group">
                <button
                  type="button"
                  class="btn-prep-opt"
                  :class="{ active: normalizePrepStatus(selectedOrder.orderStatus) === 'Sedang Disiapkan' }"
                  @click="handleUpdatePrepStatus(selectedOrder, 'Sedang Disiapkan')"
                >
                  <AppIcon name="clock" :size="14" />
                  <span>Sedang Disiapkan</span>
                </button>

                <button
                  type="button"
                  class="btn-prep-opt opt-ready"
                  :class="{ active: normalizePrepStatus(selectedOrder.orderStatus) === 'Siap Diambil' }"
                  @click="handleUpdatePrepStatus(selectedOrder, 'Siap Diambil')"
                >
                  <AppIcon name="sparkles" :size="14" />
                  <span>Siap Diambil</span>
                </button>

                <button
                  type="button"
                  class="btn-prep-opt opt-reschedule"
                  :class="{ active: normalizePrepStatus(selectedOrder.orderStatus) === 'Reschedule Pengambilan' }"
                  @click="handleUpdatePrepStatus(selectedOrder, 'Reschedule Pengambilan')"
                >
                  <AppIcon name="clock" :size="14" />
                  <span>Reschedule Pengambilan</span>
                </button>

                <button
                  type="button"
                  class="btn-prep-opt opt-done"
                  :class="{ active: normalizePrepStatus(selectedOrder.orderStatus) === 'Selesai' }"
                  @click="handleUpdatePrepStatus(selectedOrder, 'Selesai')"
                >
                  <AppIcon name="check" :size="14" />
                  <span>Selesai</span>
                </button>

                <button
                  type="button"
                  class="btn-prep-opt opt-cancelled"
                  :class="{ active: normalizePrepStatus(selectedOrder.orderStatus) === 'Batal' }"
                  @click="handleCancelOrder(selectedOrder)"
                >
                  <AppIcon name="close" :size="14" />
                  <span>Batal</span>
                </button>
              </div>

              <div v-if="normalizePrepStatus(selectedOrder.orderStatus) === 'Reschedule Pengambilan'" class="reschedule-inline-bar">
                <span>
                  Batch saat ini: <strong>{{ selectedOrder.batch?.name || 'Belum masuk batch' }}</strong>
                </span>
                <button type="button" class="btn-act btn-detail" @click="openRescheduleModal(selectedOrder)">
                  <AppIcon name="clock" :size="13" />
                  <span>Ubah ke Batch Lain</span>
                </button>
              </div>

              <!-- Kabar status via WhatsApp -->
              <div class="wa-status-block">
                <span class="wa-status-title">Kabar status via WhatsApp</span>
                <div class="wa-status-btns">
                  <button
                    v-for="opt in WA_STATUS_OPTIONS"
                    :key="opt"
                    type="button"
                    class="btn-wa-status"
                    :disabled="!selectedOrder.payment?.paid || !selectedOrder.customer?.phone"
                    :title="selectedOrder.payment?.paid ? 'Buka WhatsApp dengan pesan siap kirim' : 'Kirim setelah pembayaran lunas'"
                    @click="sendWaStatus(selectedOrder, opt)"
                  >
                    <AppIcon name="phone" :size="13" />
                    <span>{{ opt }}</span>
                  </button>
                  <button
                    type="button"
                    class="btn-wa-status"
                    :disabled="!selectedOrder.customer?.phone"
                    title="Kirim pengingat pengambilan ke WhatsApp pelanggan"
                    @click="sendOrderPickupReminder(selectedOrder)"
                  >
                    <AppIcon name="clock" :size="13" />
                    <span>Reminder Pengambilan</span>
                  </button>
                </div>
              </div>
            </div>

            <!-- Items list -->
            <div class="detail-items-box">
              <h4 class="items-head">Daftar Menu yang Dipesan:</h4>
              <div v-for="it in selectedOrder.items" :key="it.id || it.name" class="detail-item-row">
                <div class="item-name-col">
                  <strong>{{ it.name }}</strong>
                  <div v-if="parseOrderItemNotes(it.notes).variants.length > 0" class="detail-variant-badges">
                    <span
                      v-for="(v, vIdx) in parseOrderItemNotes(it.notes).variants"
                      :key="vIdx"
                      class="detail-variant-badge font-mono"
                    >
                      {{ v }}
                    </span>
                  </div>
                  <span v-if="parseOrderItemNotes(it.notes).note" class="item-notes">
                    Catatan: {{ parseOrderItemNotes(it.notes).note }}
                  </span>
                </div>
                <div class="item-qty-col font-mono">x{{ it.quantity }}</div>
                <div class="item-price-col font-mono">{{ formatRupiah(it.price * it.quantity) }}</div>
              </div>
              <div class="detail-total-row font-mono">
                <span>Total Biaya:</span>
                <span class="grand-total-text">{{ formatRupiah(selectedOrder.breakdown?.total) }}</span>
              </div>
            </div>

            <!-- Print Actions Section -->
            <div class="detail-print-section">
              <div class="print-head-row">
                <h4 class="print-head">
                  <AppIcon name="printer" :size="16" />
                  <span>Pencetakan Struk Kasir</span>
                </h4>

                <!-- Status Printer Bluetooth Tersimpan -->
                <div v-if="savedPrinterName" class="saved-printer-badge">
                  <span class="printer-dot-live"></span>
                  <span class="printer-name-text">{{ savedPrinterName }}</span>
                  <button type="button" class="btn-change-dev" @click="handleChangePrinter" title="Ganti printer Bluetooth">
                    Ganti
                  </button>
                </div>
              </div>

              <div class="paper-width-switch-row">
                <span class="switch-lbl">Lebar Kertas Printer Thermal:</span>
                <div class="switch-buttons">
                  <button 
                    type="button" 
                    class="btn-paper-opt" 
                    :class="{ active: paperWidth === 32 }"
                    @click="paperWidth = 32"
                  >
                    58mm (Standar)
                  </button>
                  <button 
                    type="button" 
                    class="btn-paper-opt" 
                    :class="{ active: paperWidth === 48 }"
                    @click="paperWidth = 48"
                  >
                    80mm
                  </button>
                </div>
              </div>

              <!-- Tear Countdown Alert -->
              <div v-if="isWaitingTear" class="tear-alert-card" role="dialog">
                <div class="tear-text-wrap">
                  <strong>Struk 1 (Dapur/Internal) Selesai Dicetak!</strong>
                  <p>Silakan sobek kertas struk dapur. Struk 2 (Pelanggan) akan dicetak dalam {{ tearCountdown }}s.</p>
                </div>
                <button type="button" class="btn-tear-now" @click="confirmTearAndContinue">
                  <span>Sudah Disobek · Cetak Struk Pelanggan Sekarang</span>
                </button>
              </div>

              <!-- Print Buttons (aktif hanya setelah lunas) -->
              <div class="print-buttons-row">
                <p v-if="!selectedOrder.payment?.paid" class="print-locked-hint">
                  Tombol cetak aktif setelah pembayaran dikonfirmasi lunas.
                </p>
                <button 
                  type="button" 
                  class="btn-print-action btn-print-both" 
                  @click="handlePrintReceipt(selectedOrder, 'both')"
                  :disabled="isPrinting || !selectedOrder.payment?.paid"
                >
                  <AppIcon name="printer" :size="16" />
                  <span>Cetak 2 Struk (Dapur + Pelanggan)</span>
                </button>

                <button 
                  type="button" 
                  class="btn-print-action btn-print-customer" 
                  @click="handlePrintReceipt(selectedOrder, 'customer')"
                  :disabled="isPrinting || !selectedOrder.payment?.paid"
                >
                  <span>Struk Pelanggan Saja</span>
                </button>

                <button 
                  type="button" 
                  class="btn-print-action btn-print-kitchen" 
                  @click="handlePrintReceipt(selectedOrder, 'kitchen')"
                  :disabled="isPrinting || !selectedOrder.payment?.paid"
                >
                  <span>Struk Dapur Saja</span>
                </button>

                <button 
                  type="button" 
                  class="btn-print-action btn-print-browser" 
                  @click="printViaBrowser"
                  :disabled="!selectedOrder.payment?.paid"
                >
                  <AppIcon name="receipt" :size="16" />
                  <span>Cetak Browser / PDF</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ================= MODAL: TAMBAH / EDIT MENU ================= -->
      <div v-if="showMenuModal" class="modal-backdrop" @click.self="showMenuModal = false">
        <div class="menu-form-card">
          <div class="modal-header">
            <h3 class="modal-title">{{ isEditingMenu ? (menuForm.is_bundle ? 'Edit Paket Bundling' : 'Edit Menu Hidangan') : (menuForm.is_bundle ? 'Buat Paket Bundling' : 'Tambah Menu Baru') }}</h3>
            <button type="button" class="btn-detail-close" @click="showMenuModal = false">
              <AppIcon name="close" :size="18" />
            </button>
          </div>

          <form @submit.prevent="saveMenuForm" class="menu-edit-form">
            <div class="form-row-2">
              <div class="form-group">
                <label class="form-label" for="menu-name">Nama Hidangan *</label>
                <input id="menu-name" v-model="menuForm.name" type="text" class="form-input" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="menu-category">Kategori Menu *</label>
                <select id="menu-category" v-model="menuForm.category" class="form-select">
                  <option v-for="name in store.categoryNames" :key="name" :value="name">{{ name }}</option>
                </select>
              </div>
            </div>

            <div class="form-row-2">
              <div class="form-group">
                <label class="form-label" for="menu-price">Harga (Rp) *</label>
                <input id="menu-price" v-model.number="menuForm.price" type="number" min="0" class="form-input" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="menu-status">Status Stok Menu</label>
                <select id="menu-status" v-model="menuForm.is_available" class="form-select">
                  <option :value="true">Tersedia (Bisa Dipesan)</option>
                  <option :value="false">Habis (Abu-abu / Tidak Bisa Diklik)</option>
                </select>
              </div>
            </div>

            <div class="form-group">
              <label class="form-label" for="menu-stock">Stok (Opsional — kosongkan jika tanpa batas stok)</label>
              <input
                id="menu-stock"
                v-model="menuForm.stock"
                type="number"
                min="0"
                step="1"
                placeholder="Kosong = tanpa batas stok (mis. isi 10 untuk batasi 10 porsi)"
                class="form-input font-mono"
              />
            </div>

            <div class="form-group">
              <label class="form-label" for="menu-desc">Deskripsi Bahan & Rasa</label>
              <textarea id="menu-desc" v-model="menuForm.description" rows="2" class="form-textarea"></textarea>
            </div>

            <!-- Paket bundling: satu nama + satu harga untuk beberapa menu -->
            <div class="form-group">
              <label class="bundle-check-row">
                <input type="checkbox" v-model="menuForm.is_bundle" />
                <span>Jadikan <strong>paket bundling</strong> (satu harga untuk beberapa menu)</span>
              </label>
            </div>

            <div v-if="menuForm.is_bundle" class="bundle-builder-card">
              <span class="form-label">Isi Paket (jumlah &gt; 0 = ikut paket)</span>
              <div v-if="bundleCandidates.length === 0" class="bundle-empty">
                Belum ada menu satuan untuk dijadikan isi paket.
              </div>
              <div v-else class="bundle-lines">
                <div v-for="cand in bundleCandidates" :key="cand.id" class="bundle-line">
                  <span class="bundle-line-name">
                    {{ cand.name }}
                    <em class="font-mono">{{ formatRupiah(cand.price) }}</em>
                  </span>
                  <div class="bundle-qty-ctrl">
                    <button type="button" class="bundle-qty-btn" @click="setBundleLineQty(cand.id, bundleLineQty(cand.id) - 1)">−</button>
                    <span class="bundle-qty-num">{{ bundleLineQty(cand.id) }}</span>
                    <button type="button" class="bundle-qty-btn" @click="setBundleLineQty(cand.id, bundleLineQty(cand.id) + 1)">+</button>
                  </div>
                </div>
              </div>
              <div class="bundle-sum-row">
                <span>Total harga isi: <strong class="font-mono">{{ formatRupiah(bundleContentsSum) }}</strong></span>
                <span v-if="bundleContentsSum - (Number(menuForm.price) || 0) > 0" class="bundle-save-live">
                  Hemat: <strong class="font-mono">{{ formatRupiah(bundleContentsSum - (Number(menuForm.price) || 0)) }}</strong>
                </span>
                <button type="button" class="btn-action-text" @click="useBundleSumAsPrice">
                  <span>Pakai total isi sebagai harga paket</span>
                </button>
              </div>
              <p class="bundle-hint">Harga paket bebas diatur sendiri (boleh lebih murah dari total isi). Isi paket tercatat otomatis di setiap pesanan.</p>
            </div>

            <!-- Varian menu: grup & pilihan (berlaku untuk menu satuan maupun paket bundel; kosongkan jika tanpa varian) -->
            <div class="form-group">
              <div class="variant-header-row">
                <span class="form-label" style="margin-bottom: 0;">Varian & Kustomisasi (Opsional)</span>
                <div class="variant-preset-btns">
                  <button type="button" class="btn-preset-chip" @click="applyCoffeePreset">+ Preset Kopi</button>
                  <button type="button" class="btn-preset-chip" @click="applyPandanPreset">+ Grup Pandan</button>
                </div>
              </div>
              <div v-if="(menuForm.variants || []).length === 0" class="variant-empty">
                Tidak ada varian. Produk tanpa varian bisa langsung ditambahkan pelanggan tanpa memilih opsi. Klik preset atau "+ Tambah Grup Varian" bila perlu.
              </div>
              <div v-for="(grp, gIdx) in (menuForm.variants || [])" :key="gIdx" class="variant-group-editor">
                <div class="variant-group-head">
                  <input
                    v-model="grp.group"
                    type="text"
                    placeholder="Nama Grup (mis. Jenis Biji Kopi, Level Es)"
                    class="form-input"
                  />
                  <label class="variant-flag-check" title="Pelanggan wajib memilih sebelum tambah ke keranjang">
                    <input v-model="grp.required" type="checkbox" />
                    <span>Wajib (*)</span>
                  </label>
                  <label class="variant-flag-check" title="Izinkan pilih lebih dari satu dalam grup ini">
                    <input v-model="grp.multiple" type="checkbox" />
                    <span>Multi</span>
                  </label>
                  <button type="button" class="btn-preview-action btn-remove" @click="removeVariantGroup(gIdx)" title="Hapus grup varian">
                    <AppIcon name="close" :size="13" />
                  </button>
                </div>

                <div class="variant-options-list">
                  <div v-for="(opt, oIdx) in (grp.options || [])" :key="oIdx" class="variant-edit-row">
                    <input v-model="opt.name" type="text" placeholder="Nama pilihan (mis. Arabica)" class="form-input" />
                    <input v-model.number="opt.price" type="number" step="500" placeholder="Biaya (+/-, 0 = gratis)" class="form-input font-mono" />
                    <button type="button" class="btn-preview-action btn-remove" @click="removeGroupOption(gIdx, oIdx)" title="Hapus pilihan">
                      <AppIcon name="close" :size="13" />
                    </button>
                  </div>
                  <button type="button" class="btn-action-text" @click="addGroupOption(gIdx)">
                    <AppIcon name="plus" :size="12" />
                    <span>Tambah Pilihan</span>
                  </button>
                </div>
              </div>
              <button type="button" class="btn-action-text" @click="addVariantGroup">
                <AppIcon name="plus" :size="13" />
                <span>Tambah Grup Varian</span>
              </button>
            </div>

            <!-- Input Gambar: Bisa upload file ke backend & bisa input URL -->
            <div class="form-group image-uploader-container">
              <div class="uploader-label-row">
                <label class="form-label" style="margin-bottom: 0;">Foto / Gambar Menu</label>
                <span v-if="menuForm.image && menuForm.image.startsWith('/uploads')" class="backend-stored-tag">
                  <AppIcon name="check" :size="12" />
                  <span>Tersimpan di Backend</span>
                </span>
              </div>

              <!-- Input File Tersembunyi -->
              <input 
                ref="imageFileInputRef" 
                type="file" 
                accept="image/png,image/jpeg,image/jpg,image/webp,image/gif" 
                class="hidden-file-input" 
                @change="handleFileSelected" 
              />

              <!-- Kotak Dropzone / Preview -->
              <div class="image-uploader-card" :class="{ 'has-preview': !!menuForm.image }">
                <div v-if="menuForm.image" class="preview-wrap">
                  <img :src="api.fileUrl(menuForm.image)" alt="Preview Gambar Menu" class="preview-image" />
                  <div class="preview-actions">
                    <button 
                      type="button" 
                      class="btn-preview-action btn-change" 
                      @click="triggerFileInput"
                      :disabled="isUploadingImage"
                    >
                      <AppIcon name="camera" :size="13" />
                      <span>Ganti File</span>
                    </button>
                    <button 
                      type="button" 
                      class="btn-preview-action btn-remove" 
                      @click="removeMenuImage"
                      title="Hapus gambar"
                    >
                      <AppIcon name="close" :size="13" />
                      <span>Hapus</span>
                    </button>
                  </div>
                </div>

                <div v-else class="upload-dropzone" @click="triggerFileInput">
                  <div class="dropzone-inner">
                    <div class="upload-icon-circle">
                      <AppIcon name="camera" :size="22" />
                    </div>
                    <span class="upload-title">Pilih / Unggah File Gambar</span>
                    <span class="upload-hint">Format JPG, PNG, WEBP (Disimpan di Backend)</span>
                  </div>
                </div>

                <!-- Overlay Loading saat Mengunggah -->
                <div v-if="isUploadingImage" class="uploading-overlay">
                  <div class="spinner-small"></div>
                  <span>Mengunggah gambar ke server...</span>
                </div>
              </div>

              <!-- Bar Aksi Tambahan & Toggle URL Manual -->
              <div class="image-uploader-sub-bar">
                <button 
                  type="button" 
                  class="btn-action-text" 
                  @click="triggerFileInput" 
                  :disabled="isUploadingImage"
                >
                  <AppIcon name="plus" :size="13" />
                  <span>{{ menuForm.image ? 'Unggah File Gambar Lain' : 'Pilih File dari Perangkat' }}</span>
                </button>

                <button 
                  type="button" 
                  class="btn-action-text text-muted" 
                  @click="showUrlInput = !showUrlInput"
                >
                  <span>{{ showUrlInput ? 'Sembunyikan URL' : 'Atau Input URL Manual' }}</span>
                </button>
              </div>

              <!-- Input URL Manual Opsional -->
              <div v-if="showUrlInput" class="manual-url-box">
                <input 
                  id="menu-img" 
                  v-model="menuForm.image" 
                  type="text" 
                  class="form-input" 
                  placeholder="https://... atau /uploads/menu_..." 
                />
              </div>
            </div>

            <div class="modal-footer">
              <button type="button" class="btn-cancel" @click="showMenuModal = false">Batal</button>
              <button type="submit" class="btn-submit-menu">
                <span>{{ isEditingMenu ? 'Simpan Perubahan' : 'Tambahkan Menu' }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>

      <!-- Modal: Rekap Pesanan per Batch -->
      <div v-if="recapBatch" class="modal-backdrop" @click.self="closeBatchRecap">
        <div class="menu-form-card recap-modal-card">
          <div class="detail-header">
            <div>
              <span class="detail-badge">REKAP BATCH</span>
              <h3 class="detail-title">{{ recapBatch.name }}</h3>
            </div>
            <button type="button" class="btn-detail-close" @click="closeBatchRecap">
              <AppIcon name="close" :size="18" />
            </button>
          </div>
          <div class="recap-body">
            <div v-if="recapLoading" class="recap-loading">Memuat rekap pesanan batch...</div>
            <template v-else-if="recapData">
              <div class="recap-kpi-grid">
                <div class="recap-kpi-box">
                  <span class="recap-kpi-label">Pesanan Aktif</span>
                  <strong class="recap-kpi-val">{{ recapData.summary.total_orders }}</strong>
                  <span v-if="recapData.summary.cancelled_orders > 0" class="recap-kpi-sub">
                    ({{ recapData.summary.cancelled_orders }} batal · {{ formatRupiah(recapData.summary.cancelled_revenue || 0) }})
                  </span>
                </div>
                <div class="recap-kpi-box">
                  <span class="recap-kpi-label">Lunas / Belum</span>
                  <strong class="recap-kpi-val">{{ recapData.summary.paid_orders }} / {{ recapData.summary.unpaid_orders }}</strong>
                </div>
                <div class="recap-kpi-box">
                  <span class="recap-kpi-label">Total Item</span>
                  <strong class="recap-kpi-val">{{ recapData.summary.total_items_qty }} pcs</strong>
                </div>
                <div class="recap-kpi-box">
                  <span class="recap-kpi-label">Total Omzet</span>
                  <strong class="recap-kpi-val font-mono">{{ formatRupiah(recapData.summary.total_revenue) }}</strong>
                </div>
              </div>

              <div class="recap-section">
                <div class="recap-section-head">
                  <h4>Rincian Produksi Dapur / Barista</h4>
                  <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                    <button type="button" class="btn-act btn-detail" @click="copyBatchRecapText">
                      <AppIcon name="receipt" :size="13" />
                      <span>Salin Teks Rekap</span>
                    </button>
                    <button type="button" class="btn-act btn-print" @click="sendBatchRecapToWaGroup">
                      <AppIcon name="phone" :size="13" />
                      <span>Kirim ke Grup WA (Chef)</span>
                    </button>
                  </div>
                </div>
                <div v-if="recapData.items_summary.length === 0" class="variant-empty">
                  Belum ada pesanan aktif di batch ini.
                </div>
                <div v-else class="recap-items-list">
                  <div v-for="it in recapData.items_summary" :key="it.name" class="recap-item-card">
                    <div class="recap-item-head">
                      <strong>{{ it.name }}</strong>
                      <span class="recap-qty-badge">{{ it.total_qty }}x</span>
                    </div>
                    <ul class="recap-variants-list">
                      <li v-for="(v, vIdx) in it.variants_breakdown" :key="vIdx">
                        <span class="font-mono"><strong>{{ v.qty }}x</strong></span> — {{ v.label }}
                      </li>
                    </ul>
                  </div>
                </div>
              </div>

              <div class="recap-section">
                <h4>Daftar Pemesan ({{ recapData.orders.length }})</h4>
                <div v-if="recapData.orders.length === 0" class="variant-empty">
                  Belum ada pemesan pada batch ini.
                </div>
                <div v-else class="recap-orders-list">
                  <div v-for="ord in recapData.orders" :key="ord.orderId" class="recap-order-row">
                    <div class="recap-order-main">
                      <strong>{{ ord.customerName }}</strong>
                      <span class="font-mono">{{ ord.orderId }}</span>
                      <span class="recap-status-pill" :class="{ paid: ord.isPaid }">
                        {{ ord.isPaid ? 'Lunas' : 'Belum Lunas' }} · {{ ord.orderStatus }}
                      </span>
                      <button
                        v-if="ord.customerPhone && ord.customerPhone !== '-'"
                        type="button"
                        class="btn-act btn-detail"
                        style="margin-left: auto; padding: 3px 8px; font-size: 0.72rem;"
                        @click="sendOrderPickupReminder(ord)"
                      >
                        <AppIcon name="phone" :size="12" />
                        <span>Reminder Ambil</span>
                      </button>
                    </div>
                    <div class="recap-order-items">
                      <span v-for="(oit, oi) in ord.items" :key="oi">
                        {{ oit.quantity }}x {{ oit.name }}<template v-if="oit.notes"> ({{ oit.notes }})</template>{{ oi < ord.items.length - 1 ? '; ' : '' }}
                      </span>
                    </div>
                    <div class="recap-order-total font-mono">{{ formatRupiah(ord.total) }}</div>
                  </div>
                </div>
              </div>
            </template>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn-cancel" @click="closeBatchRecap">Tutup</button>
          </div>
        </div>
      </div>

      <!-- Modal: Pilih Batch Tujuan untuk Reschedule Pengambilan -->
      <div v-if="rescheduleTargetOrder" class="modal-backdrop" @click.self="closeRescheduleModal">
        <div class="menu-form-card" style="max-width: 460px;">
          <div class="detail-header">
            <div>
              <span class="detail-badge">RESCHEDULE PENGAMBILAN</span>
              <h3 class="detail-title">#{{ rescheduleTargetOrder.orderId }} — {{ rescheduleTargetOrder.customer?.name }}</h3>
            </div>
            <button type="button" class="btn-detail-close" @click="closeRescheduleModal">
              <AppIcon name="close" :size="18" />
            </button>
          </div>
          <div class="form-group">
            <label class="form-label" for="reschedule-batch-select">Pindahkan ke Batch:</label>
            <select id="reschedule-batch-select" v-model="rescheduleTargetBatchId" class="form-select">
              <option value="">(Tetap di batch saat ini / tanpa pindah batch)</option>
              <option v-for="b in batchList" :key="b.id" :value="b.id">
                {{ b.name }} ({{ b.status === 'open' ? 'Dibuka' : (b.status === 'scheduled' ? 'Terjadwal' : 'Ditutup') }})
              </option>
            </select>
            <p class="form-hint">
              Pesanan akan masuk ke rekap batch yang dipilih dan notifikasi WhatsApp otomatis mencantumkan nama & jadwal batch baru.
            </p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn-cancel" @click="closeRescheduleModal">Batal</button>
            <button type="button" class="btn-submit-menu" :disabled="rescheduleSaving" @click="confirmRescheduleBatch">
              <span>{{ rescheduleSaving ? 'Menyimpan...' : 'Simpan & Reschedule' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Toast Notification (aktif di layar Login maupun Dashboard) -->
    <div v-if="toastMessage" class="toast-popup" :class="toastType" role="status" aria-live="polite">
      <AppIcon :name="toastType === 'success' ? 'check' : 'close'" :size="16" />
      <span>{{ toastMessage }}</span>
    </div>
  </div>
</template>

<style scoped>
.admin-page-view {
  min-height: 100vh;
  background-color: var(--bg-primary);
  color: var(--color-text-main);
  font-family: inherit;
}

/* ================= LOGIN STYLES ================= */
.admin-login-wrapper {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem 1rem;
}

.login-card {
  width: 100%;
  max-width: 440px;
  background: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  padding: 2.5rem 2rem;
  box-shadow: var(--shadow-card);
}

.brand-shield-box {
  width: 56px;
  height: 56px;
  border-radius: var(--radius-full);
  background: var(--color-primary-soft);
  color: var(--color-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 1rem;
}

.brand-heading {
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 0.4rem;
}

.brand-sub {
  font-size: 0.85rem;
  color: var(--color-text-muted);
  line-height: 1.5;
  margin-bottom: 1.5rem;
}

.demo-credentials-banner {
  background: var(--bg-subtle);
  border: 1px dashed var(--border-medium);
  border-radius: var(--radius-md);
  padding: 10px 14px;
  margin-bottom: 1.5rem;
  font-size: 0.8rem;
}

.cred-title {
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 4px;
}

.cred-row {
  display: flex;
  justify-content: space-between;
  margin-bottom: 4px;
}
.cred-row:last-child { margin-bottom: 0; }
.cred-label { color: var(--color-text-muted); }
.cred-code {
  color: var(--color-primary);
  background: #FFFFFF;
  padding: 2px 6px;
  border-radius: 4px;
  font-weight: 600;
  border: 1px solid var(--border-light);
}

.form-group {
  margin-bottom: 1.25rem;
}

.form-label {
  display: block;
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--color-text-main);
  margin-bottom: 6px;
}

.input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.input-icon {
  position: absolute;
  left: 12px;
  color: var(--color-text-subtle);
}

.admin-input {
  width: 100%;
  background: var(--bg-primary);
  border: 1px solid var(--border-medium);
  color: var(--color-text-main);
  padding: 10px 14px 10px 38px;
  border-radius: var(--radius-md);
  font-size: 0.9rem;
  transition: all 0.2s;
}

.admin-input:focus {
  outline: none;
  background-color: #FFFFFF;
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

.login-error-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #FFF5F5;
  color: #C53030;
  border: 1px solid #FEB2B2;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  font-size: 0.82rem;
  margin-bottom: 1.25rem;
}

.session-notice-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  background: #FFFBEB;
  color: #92400E;
  border: 1px solid #FCD34D;
  border-radius: var(--radius-md);
  padding: 12px 14px;
  margin-bottom: 1.25rem;
}

.session-notice-icon {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #FEF3C7;
  color: #B45309;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
}

.session-notice-body {
  flex: 1;
  min-width: 0;
}

.session-notice-title {
  display: block;
  font-size: 0.86rem;
  font-weight: 700;
  color: #78350F;
  margin-bottom: 3px;
}

.session-notice-text {
  margin: 0;
  font-size: 0.8rem;
  line-height: 1.45;
  color: #92400E;
}

.session-notice-close {
  flex-shrink: 0;
  background: transparent;
  border: none;
  color: #B45309;
  cursor: pointer;
  padding: 4px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.15s;
}

.session-notice-close:hover {
  background: #FEF3C7;
}

.connection-alert-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: var(--radius-md);
  margin-bottom: 1.25rem;
  box-shadow: var(--shadow-card);
}

.connection-alert-banner.is-error {
  background: #FEF2F2;
  border: 1px solid #FCA5A5;
  color: #991B1B;
}

.connection-alert-banner.is-warning {
  background: #FFFBEB;
  border: 1px solid #FCD34D;
  color: #92400E;
}

.connection-alert-content {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  flex: 1;
  min-width: 220px;
}

.connection-alert-icon {
  flex-shrink: 0;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
}

.connection-alert-banner.is-error .connection-alert-icon {
  background: #FEE2E2;
  color: #DC2626;
}

.connection-alert-banner.is-warning .connection-alert-icon {
  background: #FEF3C7;
  color: #D97706;
}

.connection-alert-text {
  flex: 1;
  min-width: 0;
}

.connection-alert-title {
  display: block;
  font-size: 0.9rem;
  font-weight: 700;
  margin-bottom: 2px;
}

.connection-alert-desc {
  margin: 0;
  font-size: 0.82rem;
  line-height: 1.45;
  opacity: 0.95;
}

.connection-alert-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.btn-connection-retry {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-radius: var(--radius-md);
  font-size: 0.82rem;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid currentColor;
  background: #FFFFFF;
  color: inherit;
  transition: opacity 0.15s, background-color 0.15s;
}

.btn-connection-retry:hover:not(:disabled) {
  opacity: 0.88;
}

.btn-connection-retry:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.btn-login-submit {
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--color-primary);
  color: #fff;
  border: none;
  padding: 11px 18px;
  border-radius: var(--radius-md);
  font-size: 0.95rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s;
}

.btn-login-submit:hover:not(:disabled) {
  background: var(--color-primary-hover);
}

.login-alt-actions {
  margin-top: 1.5rem;
}

.btn-link-menu {
  background: transparent;
  border: none;
  color: var(--color-primary);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.btn-link-menu:hover {
  text-decoration: underline;
}

/* ================= DASHBOARD NAVBAR ================= */
.admin-navbar {
  background-color: var(--bg-surface);
  border-bottom: 1px solid var(--border-light);
  position: sticky;
  top: 0;
  z-index: 40;
}

.admin-nav-inner {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  padding: 8px 0;
}

.nav-brand-group {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-self: start;
}

.brand-icon-box {
  width: 36px;
  height: 36px;
  border-radius: var(--radius-md);
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  display: flex;
  align-items: center;
  justify-content: center;
}

.nav-brand-title {
  font-size: 1.15rem;
  font-weight: 700;
  color: var(--color-primary);
  display: block;
  line-height: 1.1;
}

.nav-brand-tag {
  font-size: 0.72rem;
  font-weight: 500;
  color: var(--color-text-subtle);
  text-transform: uppercase;
}

.admin-nav-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: nowrap;
  overflow-x: auto;
  min-width: 0;
  justify-self: center;
  scrollbar-width: none;
  -ms-overflow-style: none;
  padding-bottom: 2px;
}

.admin-nav-tabs::-webkit-scrollbar {
  display: none;
}

.nav-tab-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 12px;
  border-radius: var(--radius-full);
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--color-text-muted);
  transition: all 0.2s;
  white-space: nowrap;
  flex-shrink: 0;
}

.nav-tab-btn:hover {
  background-color: var(--bg-primary);
  color: var(--color-primary);
}

.nav-tab-btn.active {
  background-color: var(--color-primary);
  color: #FFFFFF;
}

.tab-badge {
  font-size: 0.72rem;
  background-color: rgba(255, 255, 255, 0.25);
  padding: 1px 6px;
  border-radius: var(--radius-full);
}

.nav-tab-btn:not(.active) .tab-badge {
  background-color: var(--bg-subtle);
  color: var(--color-text-muted);
}

.nav-user-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-self: end;
}


.realtime-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: var(--radius-full);
  font-size: 0.76rem;
  font-weight: 600;
  background-color: rgba(224, 122, 95, 0.12);
  color: var(--color-peach);
  border: 1px solid rgba(224, 122, 95, 0.3);
  transition: all 0.25s ease;
}

.realtime-status-pill.is-live {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  border-color: rgba(61, 90, 76, 0.25);
}

.pulse-indicator {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--color-peach);
  display: inline-block;
  transition: background-color 0.25s ease;
}

.realtime-status-pill.is-live .pulse-indicator {
  background-color: var(--color-primary);
  box-shadow: 0 0 0 2px rgba(61, 90, 76, 0.2);
  animation: pulseLive 2s infinite;
}

@keyframes pulseLive {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.3); opacity: 0.7; }
}

.btn-nav-customer {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--color-primary);
}

.btn-nav-customer:hover {
  background-color: var(--color-primary-soft);
}

.btn-nav-logout {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 12px;
  background-color: var(--color-peach-soft);
  color: var(--color-peach);
  border-radius: var(--radius-full);
  font-size: 0.8rem;
  font-weight: 600;
}

.btn-nav-logout:hover {
  background-color: #F8D9CE;
}

/* ================= MAIN CONTENT ================= */
.admin-main-content {
  padding: 2rem 1.5rem 5rem;
}

/* Token Hero Card */
.token-hero-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  padding: 1.75rem 2rem;
  margin-bottom: 2rem;
  box-shadow: var(--shadow-subtle);
}

.token-hero-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 1.25rem;
}

.pill-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--color-primary);
  background-color: var(--color-primary-soft);
  padding: 4px 10px;
  border-radius: var(--radius-full);
}

.dot-pulse {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--color-primary);
}

.token-notice {
  font-size: 0.82rem;
  color: var(--color-text-muted);
}

.token-hero-body {
  display: flex;
  align-items: center;
  gap: 2rem;
  margin-bottom: 1rem;
}

.token-number-box {
  background-color: var(--bg-primary);
  border: 2px dashed var(--color-primary);
  border-radius: var(--radius-md);
  padding: 0.75rem 2rem;
}

.token-main-digits {
  font-size: 2.75rem;
  font-weight: 800;
  color: var(--color-charcoal);
  letter-spacing: 0.15em;
}

.token-hero-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.btn-token-copy, .btn-token-regen {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 10px 18px;
  border-radius: var(--radius-full);
  font-size: 0.88rem;
  font-weight: 600;
  transition: all 0.2s;
}

.btn-token-copy {
  background-color: var(--color-primary);
  color: #FFFFFF;
}

.btn-token-copy:hover {
  background-color: var(--color-primary-hover);
}

.btn-token-regen {
  background-color: #FFFFFF;
  border: 1px solid var(--border-medium);
  color: var(--color-charcoal);
}

.btn-token-regen:hover {
  background-color: var(--bg-subtle);
}

.token-hero-hint {
  font-size: 0.82rem;
  color: var(--color-text-muted);
  line-height: 1.5;
}

/* Stats Grid */
.admin-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(195px, 1fr));
  gap: 1rem;
  margin-bottom: 2rem;
}

.stat-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 1.15rem 1.2rem;
  display: flex;
  align-items: center;
  gap: 14px;
}

.stat-card-cancelled {
  border-color: rgba(220, 38, 38, 0.22);
}

.stat-icon-wrap {
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
}

.bg-sage { background-color: var(--color-primary-soft); color: var(--color-primary); }
.bg-peach { background-color: var(--color-peach-soft); color: var(--color-peach); }
.bg-charcoal { background-color: #EAE8E4; color: var(--color-charcoal); }
.bg-danger-soft { background-color: #FEE2E2; color: #DC2626; }

.stat-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.stat-label {
  font-size: 0.76rem;
  color: var(--color-text-subtle);
}

.stat-val {
  font-size: 1.15rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.stat-val-danger {
  color: #B91C1C;
}

.stat-sub {
  font-size: 0.74rem;
  color: var(--color-text-muted);
  margin-top: 2px;
}

.stat-sub-danger {
  color: #DC2626;
  font-weight: 600;
}

/* Content Section Card */
.content-section-card {
  background-color: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  padding: 1.75rem;
  box-shadow: var(--shadow-card);
}

.section-top-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 1.5rem;
  flex-wrap: wrap;
  gap: 1rem;
}

.section-title {
  font-size: 1.35rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 2px;
}

.section-subtitle {
  font-size: 0.85rem;
  color: var(--color-text-muted);
}

.btn-primary-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 16px;
  background-color: var(--color-primary);
  color: #FFFFFF;
  border-radius: var(--radius-full);
  font-size: 0.85rem;
  font-weight: 600;
}

.btn-refresh {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--color-text-muted);
}

.menu-header-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.btn-bundle-action {
  background-color: #C05621;
}

.header-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.btn-export {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--color-text-main);
  background: var(--bg-surface);
  cursor: pointer;
}

.btn-export-primary {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: #fff;
}

.btn-export:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* ================= ANALYTICS ================= */
.analytics-grid {
  display: grid;
  grid-template-columns: 1.2fr 1fr;
  gap: 1.25rem;
}

.analytics-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 1.25rem;
}

.analytics-card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 1rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 1rem;
}

.rank-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.rank-row {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.rank-num {
  min-width: 26px;
  height: 26px;
  border-radius: var(--radius-full);
  background: var(--color-primary-soft);
  color: var(--color-primary);
  font-weight: 700;
  font-size: 0.8rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.rank-info {
  flex: 1;
}

.rank-name-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.85rem;
  margin-bottom: 4px;
}

.rank-bar {
  height: 8px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  overflow: hidden;
}

.rank-bar-fill {
  height: 100%;
  background: var(--color-primary);
  border-radius: var(--radius-full);
}

.rank-sub {
  font-size: 0.75rem;
  color: var(--color-text-muted);
  margin-top: 3px;
}

.pay-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 1rem;
}

.pay-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.85rem;
  padding: 8px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
}

.pay-winner {
  font-size: 0.85rem;
  color: var(--color-text-muted);
  background: var(--color-primary-soft);
  border-radius: var(--radius-md);
  padding: 10px 12px;
}

.item-revenue-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem 1rem;
  margin-bottom: 0.5rem;
}

.table-search-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  margin-bottom: 1.25rem;
  gap: 0.75rem 1rem;
}

.table-filters-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.65rem;
  flex: 1;
  min-width: 240px;
}

.search-wrap {
  position: relative;
  flex: 1;
  min-width: 220px;
  max-width: 380px;
}

.batch-filter-select {
  padding: 8px 12px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background-color: var(--bg-surface);
  color: var(--color-charcoal);
  font-size: 0.85rem;
  font-weight: 500;
  min-width: 210px;
  max-width: 280px;
  cursor: pointer;
  outline: none;
  transition: border-color 0.15s ease;
}

.batch-filter-select:focus {
  border-color: var(--color-primary);
}

.btn-reset-filter {
  padding: 7px 12px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background-color: var(--bg-surface);
  color: var(--color-text-muted);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}

.btn-reset-filter:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.search-wrap .search-icon {
  position: absolute;
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--color-text-subtle);
}

.search-wrap .search-input {
  width: 100%;
  padding: 8px 12px 8px 36px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  font-size: 0.85rem;
  outline: none;
}

.search-meta {
  font-size: 0.82rem;
  color: var(--color-text-subtle);
}

/* Data Table */
.table-responsive {
  overflow-x: auto;
}

.orders-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.25rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border-light);
}

.pagination-info {
  font-size: 0.82rem;
  color: var(--color-text-muted);
}

.pagination-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.btn-page {
  padding: 0.42rem 0.78rem;
  border: 1px solid var(--border-medium);
  border-radius: 8px;
  background-color: var(--bg-surface);
  color: var(--color-charcoal);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}

.btn-page:hover:not(:disabled) {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.btn-page:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-page-num {
  min-width: 34px;
  text-align: center;
  padding: 0.42rem 0.55rem;
}

.btn-page.active {
  background-color: var(--color-primary);
  border-color: var(--color-primary);
  color: #FFFFFF;
}

.page-ellipsis {
  padding: 0 0.3rem;
  color: var(--color-text-muted);
  font-size: 0.85rem;
  user-select: none;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
  text-align: left;
}

.data-table th {
  padding: 10px 12px;
  background-color: var(--bg-primary);
  border-bottom: 2px solid var(--border-medium);
  font-weight: 600;
  color: var(--color-text-muted);
  white-space: nowrap;
}

.data-table td {
  padding: 12px;
  border-bottom: 1px solid var(--border-light);
  vertical-align: middle;
}

.badge-token {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 4px;
}

.badge-payment {
  padding: 3px 8px;
  border-radius: var(--radius-full);
  font-size: 0.75rem;
  font-weight: 600;
}

.badge-payment.qris {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
}

.badge-payment.cash {
  background-color: var(--color-peach-soft);
  color: var(--color-peach);
}

.badge-payment.transfer {
  background-color: #E0F2FE;
  color: #075985;
}

.badge-channel {
  display: inline-block;
  padding: 3px 8px;
  border-radius: var(--radius-full);
  font-size: 0.72rem;
  font-weight: 700;
}

.badge-channel.pos {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
}

.badge-channel.preorder {
  background-color: #EDE9FE;
  color: #5B21B6;
}

.batch-tag {
  display: block;
  margin-top: 3px;
  font-size: 0.72rem;
  color: var(--color-text-subtle);
}

.badge-pay-status {
  padding: 3px 8px;
  border-radius: var(--radius-full);
  font-size: 0.75rem;
  font-weight: 600;
  background-color: #FEF3C7;
  color: #92400E;
}

.badge-pay-status.paid {
  background-color: #D1FAE5;
  color: #065F46;
}

.actions-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.btn-act {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  border-radius: var(--radius-full);
  font-size: 0.78rem;
  font-weight: 600;
  border: none;
  cursor: pointer;
  transition: all 0.2s;
}

.btn-act.btn-detail {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
}

.btn-act.btn-detail:hover {
  background-color: #DCE7DF;
}

.btn-act.btn-print {
  background-color: #F5F5F4;
  color: #1C1917;
  border: 1px solid #D6D3D1;
}

.btn-act.btn-print:hover {
  background-color: #1C1917;
  color: #FFFFFF;
  border-color: #1C1917;
}

.btn-act:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-act.btn-cancel-order {
  background-color: #FFF7ED;
  color: #C2410C;
  border: 1px solid #FDBA74;
}

.btn-act.btn-cancel-order:hover {
  background-color: #FFEDD5;
}

.btn-act.btn-restore-order {
  background-color: #EFF6FF;
  color: #1D4ED8;
  border: 1px solid #BFDBFE;
}

.btn-act.btn-restore-order:hover {
  background-color: #DBEAFE;
}

.btn-act.btn-delete-order {
  background-color: transparent;
  color: #DC2626;
  border: 1px solid #FECACA;
}

.btn-act.btn-delete-order:hover {
  background-color: #FEE2E2;
}

/* ================= MENU MANAGEMENT GRID ================= */
.menu-admin-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 1.5rem;
}

/* Kelola kategori menu */
.category-manager-card {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background-color: var(--bg-primary);
  padding: 1rem 1.15rem;
  margin-bottom: 1.5rem;
}

.cat-man-title {
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--color-text-main);
}

.cat-man-add {
  display: flex;
  gap: 8px;
  margin: 0.7rem 0;
}

.cat-man-add .form-input {
  flex: 1;
  min-width: 0;
}

.cat-man-list {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.cat-man-row {
  display: flex;
  align-items: center;
  gap: 8px;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 0.45rem 0.6rem;
}

.cat-man-row .form-input {
  flex: 1;
  min-width: 0;
}

.cat-man-name {
  flex: 1;
  font-size: 0.86rem;
  font-weight: 600;
}

.cat-man-count {
  font-size: 0.75rem;
  color: var(--color-text-muted);
}

.cat-man-empty {
  font-size: 0.82rem;
  color: var(--color-text-muted);
  margin: 0;
}

.menu-admin-card {
  background-color: var(--bg-primary);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transition: all 0.2s;
}

.menu-admin-card.is-out-of-stock {
  opacity: 0.65;
  filter: grayscale(80%);
  background-color: #F1EFEA;
}

.card-thumb {
  position: relative;
  height: 160px;
}

.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.stock-status-pill {
  position: absolute;
  top: 10px;
  right: 10px;
  padding: 3px 10px;
  border-radius: var(--radius-full);
  font-size: 0.74rem;
  font-weight: 700;
  text-transform: uppercase;
}

.stock-status-pill.available {
  background-color: #D1FAE5;
  color: #065F46;
}

.stock-status-pill.empty {
  background-color: #44403C;
  color: #FFFFFF;
}

.card-details {
  padding: 1.25rem;
  display: flex;
  flex-direction: column;
  flex: 1;
}

.menu-cat-tag {
  font-size: 0.72rem;
  font-weight: 600;
  color: var(--color-primary);
  text-transform: uppercase;
  margin-bottom: 2px;
}

.menu-item-name {
  font-size: 1.05rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 4px;
}

.menu-item-desc {
  font-size: 0.8rem;
  color: var(--color-text-muted);
  line-height: 1.4;
  margin-bottom: 0.75rem;
  flex: 1;
}

.menu-price-tag {
  font-size: 1.1rem;
  font-weight: 700;
  color: var(--color-primary);
  margin-bottom: 1rem;
}

.bundle-tag {
  display: inline-block;
  font-size: 0.65rem;
  font-weight: 800;
  letter-spacing: 0.06em;
  color: #FFFFFF;
  background-color: var(--color-primary);
  border-radius: var(--radius-full);
  padding: 2px 8px;
  margin-left: 6px;
  vertical-align: middle;
}

.bundle-contents-line {
  font-size: 0.78rem;
  color: var(--color-text-main);
  background-color: var(--color-primary-soft);
  border-radius: var(--radius-sm);
  padding: 6px 10px;
  margin: 0 0 0.6rem;
  line-height: 1.45;
}

/* Builder paket bundling di modal menu */
.bundle-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.88rem;
  cursor: pointer;
}

.bundle-check-row input {
  width: 17px;
  height: 17px;
  accent-color: var(--color-primary);
}

.bundle-builder-card {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background-color: var(--bg-primary);
  padding: 0.9rem 1rem;
  margin-bottom: 1rem;
}

.bundle-empty {
  font-size: 0.82rem;
  color: var(--color-text-muted);
  padding: 0.6rem 0;
}

.bundle-lines {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-height: 220px;
  overflow-y: auto;
  margin: 0.6rem 0;
}

.bundle-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background-color: #FFFFFF;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 0.45rem 0.6rem;
}

.bundle-line-name {
  font-size: 0.84rem;
  font-weight: 600;
}

.bundle-line-name em {
  font-style: normal;
  font-weight: 400;
  font-size: 0.76rem;
  color: var(--color-text-muted);
  margin-left: 6px;
}

.bundle-qty-ctrl {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bundle-qty-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-medium);
  background-color: #fff;
  cursor: pointer;
  font-size: 1rem;
  line-height: 1;
}

.bundle-qty-num {
  min-width: 20px;
  text-align: center;
  font-weight: 700;
  font-size: 0.88rem;
}

.bundle-sum-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 0.84rem;
  margin-top: 0.5rem;
}

.bundle-save-live {
  color: var(--color-primary);
  font-weight: 700;
}

.bundle-save-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: -0.5rem 0 1rem;
}

.bundle-was {
  font-size: 0.8rem;
  color: var(--color-text-subtle);
  text-decoration: line-through;
}

.bundle-save-pill {
  font-size: 0.68rem;
  font-weight: 800;
  color: #FFFFFF;
  background-color: #C05621;
  border-radius: var(--radius-full);
  padding: 2px 9px;
}

.bundle-hint {
  font-size: 0.75rem;
  color: var(--color-text-subtle);
  margin: 0.5rem 0 0;
}

.variants-admin-line {
  font-size: 0.78rem;
  color: var(--color-text-main);
  margin: 0 0 0.6rem;
}

/* Editor varian di modal menu */
.variant-empty {
  font-size: 0.8rem;
  color: var(--color-text-muted);
  padding: 0.4rem 0 0.6rem;
}

.variant-edit-row {
  display: grid;
  grid-template-columns: 1fr 140px auto;
  gap: 8px;
  align-items: center;
  margin-bottom: 0.5rem;
}

/* Availability Toggle */
.toggle-availability-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  background-color: #FFFFFF;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  margin-bottom: 1rem;
}

.toggle-label {
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--color-text-muted);
}

.btn-switch-toggle {
  display: inline-flex;
  align-items: center;
  position: relative;
  width: 66px;
  height: 28px;
  border-radius: var(--radius-full);
  padding: 3px 6px;
  border: none;
  cursor: pointer;
  transition: all 0.25s ease;
  user-select: none;
}

.btn-switch-toggle.switch-on {
  background-color: var(--color-primary);
  color: #FFFFFF;
  justify-content: flex-start;
}

.btn-switch-toggle.switch-off {
  background-color: #D6D3D1;
  color: #57534E;
  justify-content: flex-end;
}

.switch-ball {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background-color: #FFFFFF;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
  transition: transform 0.25s ease;
}

.btn-switch-toggle.switch-on .switch-ball {
  order: 2;
  margin-left: auto;
}

.btn-switch-toggle.switch-on .switch-label-text {
  order: 1;
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.05em;
  padding-left: 5px;
}

.btn-switch-toggle.switch-off .switch-ball {
  order: 1;
  margin-right: auto;
}

.btn-switch-toggle.switch-off .switch-label-text {
  order: 2;
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.05em;
  padding-right: 5px;
}

.card-admin-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn-edit-item, .btn-delete-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px;
  border-radius: var(--radius-full);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.btn-edit-item {
  background-color: #FFFFFF;
  border: 1px solid var(--border-medium);
  color: var(--color-charcoal);
}

.btn-delete-item {
  background-color: #FEE2E2;
  color: #991B1B;
}

/* ================= MODE & BATCH ================= */
.tokens-intro-banner.warn {
  background-color: #FEF3C7;
  color: #92400E;
}

/* Switch mode eksklusif (segmented) */
.mode-segmented {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.5rem;
  padding: 4px;
  margin: 1rem 0;
  background-color: var(--bg-primary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
}

.mode-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  font-size: 0.88rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.2s ease;
}

.mode-seg-btn:hover:not(:disabled) {
  color: var(--color-primary);
}

.mode-seg-btn.active {
  background-color: var(--color-primary);
  color: #FFFFFF;
  font-weight: 700;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
}

.mode-seg-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

/* Gateway WhatsApp */
.wa-gateway-box {
  margin-top: 1rem;
  padding: 1.1rem 1.25rem;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background-color: var(--bg-primary);
}

.wa-gateway-box.connected {
  border-color: #25D366;
  background-color: #F0FDF4;
}

.wa-gateway-head {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--color-primary);
}

.wa-gateway-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.wa-gateway-text strong {
  font-size: 0.9rem;
}

.wa-gateway-text span {
  font-size: 0.78rem;
  color: var(--color-text-muted);
  line-height: 1.45;
}

.wa-status-pill {
  font-size: 0.7rem;
  font-weight: 800;
  letter-spacing: 0.06em;
  padding: 4px 12px;
  border-radius: var(--radius-full);
  background-color: #E5E7EB;
  color: #4B5563;
  flex-shrink: 0;
}

.wa-status-pill.on {
  background-color: #25D366;
  color: #FFFFFF;
}

.wa-qr-row {
  display: flex;
  align-items: center;
  gap: 1rem;
  margin-top: 1rem;
  flex-wrap: wrap;
}

.wa-qr-img {
  width: 180px;
  height: 180px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-light);
  background-color: #FFFFFF;
}

.wa-qr-actions {
  display: flex;
  gap: 8px;
  margin-top: 1rem;
  flex-wrap: wrap;
}

.wa-release-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-top: 1rem;
  flex-wrap: wrap;
}

.wa-release-hint {
  font-size: 0.78rem;
  color: var(--color-text-muted);
}

/* Form batch */
.batch-form-card {
  padding: 1.25rem 1.5rem;
  margin-bottom: 1.5rem;
  background-color: var(--bg-primary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
}

.batch-form-title {
  font-size: 0.95rem;
  font-weight: 700;
  color: var(--color-primary);
  margin-bottom: 1rem;
}

.batch-form-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 1rem;
  align-items: flex-end;
}

.batch-notes-field {
  grid-column: 1 / -1;
}

.batch-activate-field {
  grid-column: 1 / 3;
}

.batch-activate-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 0.84rem;
  font-weight: 600;
  color: var(--color-text-main);
  cursor: pointer;
}

.batch-activate-check input {
  width: 16px;
  height: 16px;
  accent-color: var(--color-primary);
}

.batch-action-btns {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.input-field-batch {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label-batch {
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--color-text-muted);
}

.text-input-batch {
  height: 40px;
  padding: 0 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background-color: #FFFFFF;
  outline: none;
  font-size: 0.85rem;
}

.text-input-batch:focus {
  border-color: var(--color-primary);
}

.batch-form-action {
  min-width: 150px;
}

/* Daftar batch */
.batch-list {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 1rem;
}

.batch-card {
  padding: 1rem 1.15rem;
  background-color: var(--bg-primary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
}

.batch-card.open {
  border-color: var(--color-primary);
  background-color: var(--color-primary-soft);
}

.batch-card.scheduled {
  border-color: #F59E0B;
  background-color: #FFFBEB;
}

.batch-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 0.75rem;
}

.batch-card-name {
  font-size: 0.9rem;
  color: var(--color-primary);
}

.batch-status-tag {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 3px 9px;
  border-radius: var(--radius-full);
}

.batch-status-tag.open {
  background-color: #D1FAE5;
  color: #065F46;
}

.batch-status-tag.scheduled {
  background-color: #FEF3C7;
  color: #92400E;
}

.batch-status-tag.closed {
  background-color: #E5E7EB;
  color: #4B5563;
}

.batch-card-meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 0.78rem;
  color: var(--color-text-muted);
  margin-bottom: 0.85rem;
}

.batch-card-meta span {
  display: flex;
  align-items: center;
  gap: 6px;
}

.batch-card-meta strong {
  color: var(--color-text-main);
}

.batch-card-actions {
  display: flex;
  gap: 6px;
}

/* ================= MODAL: BUKTI BAYAR ================= */
.proof-verify-card {
  padding: 1.25rem 1.5rem;
  margin-bottom: 1.25rem;
  background-color: var(--bg-primary);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
}

.proof-verify-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 1rem;
  color: var(--color-primary);
}

.proof-verified-tag,
.proof-pending-tag {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 3px 9px;
  border-radius: var(--radius-full);
}

.proof-verified-tag {
  background-color: #D1FAE5;
  color: #065F46;
}

.proof-pending-tag {
  background-color: #FEF3C7;
  color: #92400E;
}

.proof-verify-img {
  display: block;
  max-width: 100%;
  max-height: 340px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-light);
  background-color: #FFFFFF;
  object-fit: contain;
}

.proof-verify-hint {
  font-size: 0.8rem;
  color: var(--color-text-muted);
  margin: 0.75rem 0 1rem;
  line-height: 1.5;
}

/* ================= MODAL: STATUS VIA WHATSAPP ================= */
.wa-status-block {
  margin-top: 1.1rem;
  padding-top: 1rem;
  border-top: 1px dashed var(--border-light);
}

.wa-status-title {
  display: block;
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-text-muted);
  margin-bottom: 0.6rem;
}

.wa-status-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.btn-wa-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid #25D366;
  border-radius: var(--radius-full);
  background-color: #FFFFFF;
  color: #128C4A;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
}

.btn-wa-status:hover:not(:disabled) {
  background-color: #25D366;
  color: #FFFFFF;
}

.btn-wa-status:disabled {
  border-color: var(--border-light);
  color: var(--color-text-subtle);
  cursor: not-allowed;
  opacity: 0.6;
}

/* ================= TOKENS LOG (legacy, tidak dipakai lagi) ================= */
.tokens-intro-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  background-color: var(--color-primary-soft);
  border-radius: var(--radius-md);
  color: var(--color-primary);
  font-size: 0.85rem;
  margin-bottom: 1.5rem;
}

.tokens-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 1rem;
}

.token-history-card {
  background-color: var(--bg-primary);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  padding: 1rem;
}

.history-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.history-token {
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.history-status-tag {
  font-size: 0.7rem;
  font-weight: 700;
  background-color: #E7E5E4;
  color: #78716C;
  padding: 2px 6px;
  border-radius: 4px;
}

.history-meta {
  font-size: 0.78rem;
  color: var(--color-text-muted);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.history-time {
  font-size: 0.72rem;
  color: var(--color-text-subtle);
  margin-top: 4px;
}

/* ================= MODAL DETAIL & QRIS ================= */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background-color: rgba(28, 25, 23, 0.65);
  backdrop-filter: blur(4px);
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  overflow-y: auto;
}

.admin-detail-card, .menu-form-card {
  background-color: var(--bg-surface);
  border-radius: var(--radius-lg);
  width: 100%;
  max-width: 620px;
  max-height: 90vh;
  overflow-y: auto;
  padding: 1.75rem 2rem;
  box-shadow: var(--shadow-card);
}

.detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  border-bottom: 1px solid var(--border-light);
  padding-bottom: 1rem;
  margin-bottom: 1.25rem;
}

.detail-badge {
  display: inline-block;
  font-size: 0.78rem;
  font-weight: 700;
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  padding: 2px 8px;
  border-radius: 4px;
  margin-bottom: 4px;
}

.detail-title {
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.btn-detail-close {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background-color: var(--bg-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-muted);
}

.detail-cust-box {
  background-color: var(--bg-primary);
  border-radius: var(--radius-md);
  padding: 1rem 1.25rem;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px 12px;
  font-size: 0.82rem;
  margin-bottom: 1.25rem;
}

.meta-line {
  display: flex;
  flex-direction: column;
}

.meta-line .lbl {
  font-size: 0.72rem;
  color: var(--color-text-subtle);
}

/* Prominent Cashier QRIS Card */
.qris-cashier-card {
  background-color: var(--color-primary-soft);
  border: 1px solid rgba(61, 90, 76, 0.2);
  border-radius: var(--radius-md);
  padding: 1.25rem;
  margin-bottom: 1.5rem;
}

.qris-cashier-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid rgba(61, 90, 76, 0.15);
  margin-bottom: 1rem;
}

.qris-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.qris-cashier-header .qris-icon {
  color: var(--color-primary);
  flex-shrink: 0;
}

.qris-title {
  font-size: 0.96rem;
  font-weight: 700;
  color: var(--color-primary);
}

.qris-subtitle {
  font-size: 0.75rem;
  color: var(--color-text-muted);
}

.qris-merchant-pill {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  text-align: right;
}

.merchant-name-text {
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.nmid-mini-text {
  font-size: 0.7rem;
  color: var(--color-text-subtle);
}

/* BIG DYNAMIC QR CODE DISPLAY */
.qris-large-scan-wrapper {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 1.25rem 0.5rem;
  background-color: var(--bg-surface);
  border-radius: var(--radius-md);
  border: 1px solid rgba(61, 90, 76, 0.12);
  margin-bottom: 1rem;
}

.qris-large-qr-box {
  background: #FFFFFF;
  padding: 1.25rem;
  border-radius: var(--radius-lg);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border-light);
}

.qris-large-img {
  width: 290px;
  height: 290px;
  max-width: 100%;
  aspect-ratio: 1 / 1;
  object-fit: contain;
  image-rendering: pixelated;
  border-radius: 4px;
}

.qris-scan-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--color-primary);
}

.hint-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: var(--color-peach);
  animation: pulseLive 2s infinite;
}

.qris-nominal-banner {
  width: 100%;
  max-width: 380px;
  text-align: center;
  margin-top: 1rem;
  padding: 0.75rem 1rem;
  background: var(--bg-primary);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-medium);
}

.nom-banner-label {
  display: block;
  font-size: 0.7rem;
  font-weight: 700;
  color: var(--color-text-subtle);
  letter-spacing: 0.06em;
}

.nom-banner-value {
  display: block;
  font-size: 1.65rem;
  font-weight: 800;
  color: var(--color-primary);
  margin: 2px 0;
}

.nom-banner-desc {
  display: block;
  font-size: 0.74rem;
  color: var(--color-peach);
  font-weight: 600;
}

.btn-mark-paid {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  justify-content: center;
  padding: 9px;
  background-color: var(--color-primary);
  color: #FFFFFF;
  border-radius: var(--radius-md);
  font-size: 0.85rem;
  font-weight: 700;
}

.btn-mark-paid:disabled {
  background-color: #A3BFB0;
  cursor: default;
}

/* Cash Cashier Validation Card */
.cash-cashier-card {
  background-color: var(--color-primary-soft);
  border: 1px solid rgba(61, 90, 76, 0.2);
  border-radius: var(--radius-md);
  padding: 1.25rem;
  margin-bottom: 1.5rem;
}

.cash-cashier-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid rgba(61, 90, 76, 0.15);
  margin-bottom: 1rem;
}

.cash-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.cash-icon {
  color: var(--color-primary);
  flex-shrink: 0;
}

.cash-title {
  font-size: 0.96rem;
  font-weight: 700;
  color: var(--color-primary);
}

.cash-subtitle {
  font-size: 0.75rem;
  color: var(--color-text-muted);
}

.cash-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  font-size: 0.74rem;
  font-weight: 700;
}

.cash-status-pill.status-paid {
  background-color: #E6F4EA;
  color: #137333;
  border: 1px solid #CEEAD6;
}

.cash-status-pill.status-unpaid {
  background-color: #FEF7E0;
  color: #B06000;
  border: 1px solid #FEEFC3;
}

.cash-calc-body {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.cash-summary-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.85rem 1rem;
  background-color: var(--bg-surface);
  border-radius: var(--radius-md);
  border: 1px solid rgba(61, 90, 76, 0.15);
}

.cash-field-label .main-label {
  display: block;
  font-size: 0.84rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.cash-field-label .sub-label {
  display: block;
  font-size: 0.72rem;
  color: var(--color-text-subtle);
}

.cash-tagihan-value {
  font-size: 1.4rem;
  font-weight: 800;
  color: var(--color-primary);
}

.cash-input-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cash-input-label {
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--color-charcoal);
  display: flex;
  align-items: center;
  gap: 4px;
}

.cash-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
}

.cash-currency-prefix {
  position: absolute;
  left: 12px;
  font-size: 1rem;
  font-weight: 700;
  color: var(--color-primary);
  pointer-events: none;
}

.cash-input-field {
  width: 100%;
  padding: 10px 12px 10px 42px;
  font-size: 1.25rem;
  font-weight: 700;
  color: var(--color-charcoal);
  background-color: #FFFFFF;
  border: 2px solid var(--border-medium);
  border-radius: var(--radius-md);
  outline: none;
  transition: border-color 0.2s;
}

.cash-input-field:focus {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(44, 74, 62, 0.12);
}

.cash-preset-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.preset-label {
  font-size: 0.73rem;
  font-weight: 600;
  color: var(--color-text-subtle);
  margin-right: 2px;
}

.btn-preset-chip {
  padding: 4px 10px;
  font-size: 0.74rem;
  font-weight: 600;
  background-color: var(--bg-surface);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  color: var(--color-charcoal);
  cursor: pointer;
  transition: all 0.15s ease;
}

.btn-preset-chip:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.btn-preset-chip.chip-pas {
  background-color: rgba(44, 74, 62, 0.08);
  border-color: var(--color-primary);
  color: var(--color-primary);
  font-weight: 700;
}

.btn-preset-chip.active {
  background-color: var(--color-primary);
  border-color: var(--color-primary);
  color: #FFFFFF;
}

.cash-change-display {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.85rem 1rem;
  border-radius: var(--radius-md);
  background-color: var(--bg-surface);
  border: 1px solid var(--border-light);
  margin-top: 4px;
}

.cash-change-display.is-sufficient {
  background-color: #F6FAF7;
  border-color: rgba(30, 142, 62, 0.35);
}

.cash-change-display.is-insufficient {
  background-color: #FDF7F7;
  border-color: rgba(217, 48, 37, 0.3);
}

.change-info-col .change-label {
  display: block;
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.change-info-col .change-desc {
  display: block;
  font-size: 0.72rem;
  color: var(--color-text-subtle);
  margin-top: 2px;
}

.change-value {
  font-size: 1.35rem;
  font-weight: 800;
}

.cash-paid-summary {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0.85rem 1rem;
  background-color: #F6FAF7;
  border: 1px solid rgba(30, 142, 62, 0.25);
  border-radius: var(--radius-md);
}

.paid-info-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.85rem;
}

.paid-info-row .paid-lbl {
  color: var(--color-charcoal);
  font-weight: 600;
}

.paid-info-row .paid-val {
  font-size: 1.05rem;
  font-weight: 700;
}

.cash-pay-action-row {
  margin-top: 4px;
}

.btn-validate-cash {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  padding: 10px 16px;
  background-color: var(--color-primary);
  color: #FFFFFF;
  border: none;
  border-radius: var(--radius-md);
  font-size: 0.88rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s ease;
}

.btn-validate-cash:hover:not(:disabled) {
  background-color: var(--color-primary-dark, #1F362D);
  box-shadow: 0 4px 12px rgba(44, 74, 62, 0.25);
}

.btn-validate-cash:disabled {
  background-color: #A3BFB0;
  cursor: not-allowed;
}

/* Preparation Status Controls in Modal */
.detail-prep-control-card {
  background-color: var(--bg-primary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 1rem 1.15rem;
  margin-bottom: 1.5rem;
}

.prep-control-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}

.prep-title-group {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-primary);
}

.prep-control-title {
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.prep-control-sub {
  font-size: 0.76rem;
  color: var(--color-text-subtle);
  margin-bottom: 0.85rem;
  line-height: 1.35;
}

.prep-status-badge {
  font-size: 0.75rem;
  font-weight: 700;
  padding: 3px 10px;
  border-radius: var(--radius-full);
}

.prep-status-badge.prep-cooking {
  background-color: var(--color-peach-soft);
  color: var(--color-peach);
  border: 1px solid #F5D3C4;
}

.prep-status-badge.prep-ready {
  background-color: #DCFCE7;
  color: #15803D;
  border: 1px solid #86EFAC;
}

.prep-status-badge.prep-done {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  border: 1px solid var(--border-medium);
}

.prep-status-badge.prep-cancelled {
  background-color: #FEE2E2;
  color: #991B1B;
  border: 1px solid #FCA5A5;
}

.prep-pill-group {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}

@media (max-width: 640px) {
  .prep-pill-group {
    grid-template-columns: repeat(2, 1fr);
  }
}

.btn-prep-opt {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 10px;
  background-color: #FFFFFF;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: all 0.2s ease;
}

.btn-prep-opt:hover {
  background-color: var(--bg-subtle);
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.btn-prep-opt.active {
  background-color: var(--color-primary);
  color: #FFFFFF;
  border-color: var(--color-primary);
  box-shadow: 0 2px 6px rgba(45, 90, 61, 0.2);
}

.btn-prep-opt.opt-ready.active {
  background-color: #16A34A;
  border-color: #16A34A;
  box-shadow: 0 2px 8px rgba(22, 163, 74, 0.3);
}

.btn-prep-opt.opt-done.active {
  background-color: #475569;
  border-color: #475569;
}

.btn-prep-opt.opt-cancelled:hover:not(.active) {
  border-color: #FCA5A5;
  color: #991B1B;
}

.btn-prep-opt.opt-cancelled.active {
  background-color: #DC2626;
  border-color: #DC2626;
  color: #FFFFFF;
  box-shadow: 0 2px 8px rgba(220, 38, 38, 0.3);
}

/* Preparation Select in Orders Table */
.col-prep-status {
  text-align: center;
}

.select-prep-status {
  padding: 5px 8px;
  border-radius: var(--radius-sm);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  outline: none;
  transition: all 0.2s;
  border: 1px solid transparent;
}

.select-prep-status.prep-cooking {
  background-color: var(--color-peach-soft);
  color: var(--color-peach);
  border-color: #F5D3C4;
}

.select-prep-status.prep-ready {
  background-color: #DCFCE7;
  color: #15803D;
  border-color: #86EFAC;
  font-weight: 700;
}

.select-prep-status.prep-done {
  background-color: var(--color-primary-soft);
  color: var(--color-primary);
  border-color: var(--border-medium);
}

.select-prep-status.prep-cancelled {
  background-color: #FEE2E2;
  color: #991B1B;
  border-color: #FCA5A5;
  font-weight: 700;
}

/* Detail Items Box */
.detail-items-box {
  margin-bottom: 1.5rem;
}

.items-head {
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 0.75rem;
}

.detail-item-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 0;
  border-bottom: 1px dashed var(--border-light);
  font-size: 0.85rem;
}

.item-name-col {
  flex: 1;
}

.item-notes {
  display: block;
  font-size: 0.75rem;
  color: var(--color-peach);
}

.detail-total-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 10px;
  font-size: 0.95rem;
  font-weight: 700;
}

.grand-total-text {
  font-size: 1.2rem;
  color: var(--color-primary);
}

/* Detail Print Section */
.detail-print-section {
  border-top: 1px solid var(--border-light);
  padding-top: 1.25rem;
}

.print-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 0.75rem;
}

.paper-width-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.8rem;
  color: var(--color-text-muted);
  margin-bottom: 1rem;
}

.switch-buttons {
  display: flex;
  gap: 6px;
}

.btn-paper-opt {
  padding: 4px 10px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  font-size: 0.76rem;
  font-weight: 600;
}

.btn-paper-opt.active {
  background-color: var(--color-primary);
  color: #FFFFFF;
  border-color: var(--color-primary);
}

.tear-alert-card {
  background-color: #FEF3C7;
  border: 1px solid #FCD34D;
  border-radius: var(--radius-md);
  padding: 10px 14px;
  margin-bottom: 1rem;
  font-size: 0.8rem;
}

.btn-tear-now {
  margin-top: 6px;
  padding: 6px 12px;
  background-color: #B45309;
  color: #FFFFFF;
  border-radius: var(--radius-full);
  font-size: 0.76rem;
  font-weight: 700;
}

.print-buttons-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.print-locked-hint {
  grid-column: 1 / -1;
  font-size: 0.8rem;
  color: var(--color-text-muted);
  background: var(--bg-subtle);
  border: 1px dashed var(--border-medium);
  border-radius: var(--radius-md);
  padding: 8px 12px;
  text-align: center;
}

.btn-print-action:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-print-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.btn-print-both {
  grid-column: span 2;
  background-color: var(--color-primary);
  color: #FFFFFF;
}

.btn-print-both:hover {
  background-color: var(--color-primary-hover);
}

.btn-print-customer, .btn-print-kitchen {
  background-color: var(--bg-primary);
  border: 1px solid var(--border-medium);
  color: var(--color-charcoal);
}

.btn-print-browser {
  grid-column: span 2;
  background-color: #FFFFFF;
  border: 1px dashed var(--border-medium);
  color: var(--color-text-muted);
}

/* Print Head Row & Saved Printer Badge */
.print-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 0.75rem;
}

.saved-printer-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background-color: rgba(67, 104, 81, 0.1);
  border: 1px solid rgba(67, 104, 81, 0.25);
  padding: 3px 10px;
  border-radius: var(--radius-full);
  font-size: 0.74rem;
  color: var(--color-primary);
}

.printer-dot-live {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: #10B981;
  box-shadow: 0 0 6px #10B981;
}

.printer-name-text {
  font-weight: 600;
  max-width: 140px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.btn-change-dev {
  background: none;
  border: none;
  color: var(--color-primary);
  font-size: 0.7rem;
  font-weight: 700;
  text-decoration: underline;
  cursor: pointer;
  padding: 0 2px;
}

.btn-change-dev:hover {
  color: var(--color-primary-hover);
}

/* Menu Modal Form */
.menu-edit-form {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

/* Image Uploader & Backend Storage */
.hidden-file-input {
  display: none;
}

.image-uploader-container {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.uploader-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.backend-stored-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.7rem;
  font-weight: 600;
  color: #059669;
  background-color: #ECFDF5;
  border: 1px solid #A7F3D0;
  padding: 2px 8px;
  border-radius: var(--radius-full);
}

.image-uploader-card {
  position: relative;
  width: 100%;
  min-height: 120px;
  border: 2px dashed var(--border-medium);
  border-radius: var(--radius-md);
  background-color: var(--bg-primary);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s;
}

.image-uploader-card:hover {
  border-color: var(--color-primary);
}

.image-uploader-card.has-preview {
  border-style: solid;
  border-color: var(--border-medium);
  background-color: #1a1a1a;
  height: 180px;
}

.upload-dropzone {
  width: 100%;
  height: 100%;
  padding: 1.5rem 1rem;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dropzone-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
}

.upload-icon-circle {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background-color: rgba(67, 104, 81, 0.08);
  color: var(--color-primary);
  display: flex;
  align-items: center;
  justify-content: center;
}

.upload-title {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--color-charcoal);
}

.upload-hint {
  font-size: 0.72rem;
  color: var(--color-text-muted);
}

.preview-wrap {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.preview-actions {
  position: absolute;
  bottom: 8px;
  right: 8px;
  display: flex;
  gap: 6px;
  z-index: 2;
}

.btn-preview-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: var(--radius-full);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  backdrop-filter: blur(4px);
  border: none;
  box-shadow: 0 2px 6px rgba(0,0,0,0.25);
}

.btn-preview-action.btn-change {
  background-color: rgba(255, 255, 255, 0.92);
  color: #1F2937;
}

.btn-preview-action.btn-change:hover {
  background-color: #FFFFFF;
}

.btn-preview-action.btn-remove {
  background-color: rgba(239, 68, 68, 0.9);
  color: #FFFFFF;
}

.btn-preview-action.btn-remove:hover {
  background-color: #DC2626;
}

.uploading-overlay {
  position: absolute;
  inset: 0;
  background-color: rgba(255, 255, 255, 0.88);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--color-primary);
  z-index: 5;
}

.image-uploader-sub-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 4px;
}

.btn-action-text {
  background: none;
  border: none;
  padding: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--color-primary);
  cursor: pointer;
}

.btn-action-text.text-muted {
  color: var(--color-text-muted);
  font-weight: 500;
  text-decoration: underline;
}

.manual-url-box {
  margin-top: 4px;
}

.form-row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1rem;
}

.form-row-3 {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 0.75rem;
}

.form-input, .form-select, .form-textarea {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  font-size: 0.85rem;
  outline: none;
}

.form-input:focus, .form-select:focus, .form-textarea:focus {
  border-color: var(--color-primary);
}

.modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 1rem;
}

.btn-cancel {
  padding: 8px 16px;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-full);
  font-size: 0.85rem;
}

.btn-submit-menu {
  padding: 8px 20px;
  background-color: var(--color-primary);
  color: #FFFFFF;
  border-radius: var(--radius-full);
  font-size: 0.85rem;
  font-weight: 600;
}

/* Toast */
.toast-popup {
  position: fixed;
  bottom: 24px;
  right: 24px;
  padding: 10px 18px;
  border-radius: var(--radius-md);
  font-size: 0.85rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  box-shadow: var(--shadow-card);
  z-index: 200;
}

.toast-popup.success {
  background-color: var(--color-primary);
  color: #FFFFFF;
}

.toast-popup.error {
  background-color: #B91C1C;
  color: #FFFFFF;
}

/* ================= TAB 5: PENGATURAN IKON & BRANDING STYLES ================= */
.branding-section-card {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

.branding-top-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.btn-reset-default {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background-color: transparent;
  color: var(--color-text-muted);
  border: 1px solid var(--border-medium);
  padding: 8px 14px;
  border-radius: var(--radius-full);
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.2s ease;
}

.btn-reset-default:hover:not(:disabled) {
  background-color: rgba(0, 0, 0, 0.04);
  color: var(--color-charcoal);
  border-color: var(--color-charcoal);
}

.btn-reset-default:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Pratinjau Deck */
.branding-preview-deck {
  background: linear-gradient(135deg, #FAF8F5 0%, #F3EFEA 100%);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  padding: 1.25rem 1.5rem;
}

.preview-deck-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 1rem;
}

.preview-deck-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.95rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.preview-live-indicator {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--color-primary);
  background: rgba(44, 74, 62, 0.08);
  padding: 3px 10px;
  border-radius: var(--radius-full);
}

.live-dot-pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: #22C55E;
  box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.3);
}

.preview-cards-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 1.25rem;
}

.preview-card {
  background: #FFFFFF;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 1rem;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.03);
}

.preview-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.75rem;
}

.preview-label {
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.preview-status-pill {
  font-size: 0.7rem;
  color: var(--color-text-muted);
  background: #F4F1EC;
  padding: 2px 8px;
  border-radius: 4px;
}

/* Browser Window Simulation */
.browser-window-mockup {
  border: 1px solid #D1D5DB;
  border-radius: 8px;
  overflow: hidden;
  background-color: #F9FAFB;
}

.browser-tab-bar {
  display: flex;
  align-items: center;
  background-color: #E5E7EB;
  padding: 6px 8px 0;
  gap: 4px;
}

.browser-tab {
  display: flex;
  align-items: center;
  gap: 7px;
  background: #FFFFFF;
  padding: 6px 12px;
  border-radius: 6px 6px 0 0;
  font-size: 0.75rem;
  font-weight: 500;
  color: #1F2937;
  max-width: 240px;
}

.mock-favicon-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}

.mock-favicon-img {
  width: 14px;
  height: 14px;
  object-fit: contain;
}

.mock-tab-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

.mock-tab-close {
  color: #9CA3AF;
  font-size: 0.85rem;
  cursor: pointer;
}

.mock-new-tab {
  font-size: 0.9rem;
  color: #6B7280;
  padding: 0 6px;
}

.browser-address-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  background: #FFFFFF;
  border-top: 1px solid #E5E7EB;
  padding: 5px 10px;
  font-size: 0.72rem;
  color: #4B5563;
}

.mock-lock {
  font-size: 0.7rem;
}

.mock-url {
  font-family: monospace;
}

/* Navbar Preview Simulation */
.navbar-preview-mockup {
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: #FAF8F5;
  border: 1px solid var(--border-medium);
  border-radius: 8px;
  padding: 8px 14px;
}

.navbar-mock-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mock-brand-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 6px;
  background-color: rgba(44, 74, 62, 0.1);
  color: var(--color-primary);
  overflow: hidden;
}

.mock-brand-img {
  width: 20px;
  height: 20px;
  object-fit: contain;
}

.mock-brand-texts {
  display: flex;
  flex-direction: column;
}

.mock-brand-name {
  font-size: 0.95rem;
  font-weight: 700;
  color: var(--color-primary);
  line-height: 1.1;
}

.mock-brand-caption {
  font-size: 0.68rem;
  color: var(--color-text-muted);
}

.navbar-mock-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mock-nav-pill {
  font-size: 0.72rem;
  font-weight: 500;
  color: var(--color-text-muted);
  background: rgba(0, 0, 0, 0.04);
  padding: 4px 8px;
  border-radius: 4px;
}

.mock-nav-cart {
  font-size: 0.72rem;
  font-weight: 600;
  background: var(--color-primary);
  color: #FFFFFF;
  padding: 4px 8px;
  border-radius: var(--radius-full);
}

/* Configuration Panels */
.branding-config-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 1.5rem;
}

.config-panel {
  background: #FFFFFF;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 1.25rem 1.5rem;
  display: flex;
  flex-direction: column;
}

.panel-header {
  margin-bottom: 1.25rem;
}

.panel-title {
  font-size: 0.95rem;
  font-weight: 700;
  color: var(--color-charcoal);
  margin-bottom: 3px;
}

.panel-sub {
  font-size: 0.78rem;
  color: var(--color-text-muted);
}

/* Preset Icons Grid */
.preset-icons-grid {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.preset-icon-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border: 1.5px solid var(--border-light);
  border-radius: var(--radius-md);
  background: #FFFFFF;
  text-align: left;
  cursor: pointer;
  transition: all 0.18s ease;
}

.preset-icon-card:hover {
  border-color: var(--border-medium);
  background: #FAF8F5;
}

.preset-icon-card.selected {
  border-color: var(--color-primary);
  background: rgba(44, 74, 62, 0.04);
  box-shadow: 0 0 0 2px rgba(44, 74, 62, 0.15);
}

.preset-icon-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 8px;
  background-color: rgba(44, 74, 62, 0.08);
  color: var(--color-primary);
  flex-shrink: 0;
}

.preset-info {
  flex: 1;
}

.preset-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 2px;
}

.preset-label {
  font-size: 0.85rem;
  font-weight: 700;
  color: var(--color-charcoal);
}

.font-config-panel {
  grid-column: span 2;
}

.preset-fonts-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 0.75rem;
}

.preset-font-card {
  padding: 12px 14px;
}

.font-preview-sample {
  font-size: 1.25rem !important;
  line-height: 1.2;
}

.preset-font-name {
  font-size: 0.74rem;
  color: var(--color-primary);
  margin-top: 4px;
  margin-bottom: 2px;
}

.preset-badge-default {
  font-size: 0.65rem;
  font-weight: 600;
  background: rgba(44, 74, 62, 0.1);
  color: var(--color-primary);
  padding: 1px 6px;
  border-radius: 4px;
}

.preset-badge-active {
  font-size: 0.65rem;
  font-weight: 600;
  background: var(--color-primary);
  color: #FFFFFF;
  padding: 1px 6px;
  border-radius: 4px;
}

.preset-desc {
  font-size: 0.74rem;
  color: var(--color-text-muted);
  line-height: 1.35;
  margin: 0;
}

/* Custom Upload Zone */
.custom-logo-zone {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.upload-dropzone-box {
  border: 2px dashed var(--border-medium);
  border-radius: var(--radius-md);
  padding: 1.5rem 1rem;
  text-align: center;
  cursor: pointer;
  background: #FAF8F5;
  transition: all 0.2s ease;
}

.upload-dropzone-box:hover {
  border-color: var(--color-primary);
  background: #F4EFEB;
}

.upload-dropzone-box.is-uploading {
  opacity: 0.7;
  pointer-events: none;
}

.custom-logo-active-preview {
  display: flex;
  align-items: center;
  gap: 12px;
  text-align: left;
}

.active-logo-thumb {
  width: 52px;
  height: 52px;
  object-fit: contain;
  background: #FFFFFF;
  border: 1px solid var(--border-light);
  border-radius: 8px;
  padding: 4px;
}

.active-logo-info {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.active-logo-info strong {
  font-size: 0.85rem;
  color: var(--color-primary);
}

.active-logo-info span {
  font-size: 0.74rem;
  color: var(--color-text-muted);
}

.btn-remove-custom {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: #FEE2E2;
  color: #DC2626;
  border: none;
  padding: 6px 10px;
  border-radius: 6px;
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.btn-remove-custom:hover {
  background: #FECACA;
}

.upload-dropzone-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.upload-icon-circle {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: rgba(44, 74, 62, 0.08);
  color: var(--color-primary);
  display: flex;
  align-items: center;
  justify-content: center;
}

.upload-texts strong {
  display: block;
  font-size: 0.85rem;
  color: var(--color-charcoal);
  margin-bottom: 2px;
}

.upload-texts span {
  font-size: 0.74rem;
  color: var(--color-text-muted);
}

.url-input-block, .brand-name-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.config-label {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--color-charcoal);
}

.url-input-row {
  display: flex;
  gap: 8px;
}

.btn-apply-url {
  background: var(--color-charcoal);
  color: #FFFFFF;
  border: none;
  padding: 0 14px;
  border-radius: var(--radius-md);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.btn-apply-url:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.field-hint {
  font-size: 0.72rem;
  color: var(--color-text-muted);
}

/* Bottom Bar */
.branding-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-top: 1px solid var(--border-light);
  padding-top: 1.25rem;
  margin-top: 0.5rem;
}

.footer-status-text {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.82rem;
  color: var(--color-text-muted);
}

.status-indicator-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--color-primary);
}

.footer-action-buttons {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand-icon-img {
  width: 22px;
  height: 22px;
  object-fit: contain;
  border-radius: 4px;
}

/* ================= RESPONSIVE: TABLET & MOBILE ADMIN ================= */

@media (max-width: 1024px) {
  .admin-stats-grid {
    grid-template-columns: repeat(2, 1fr);
    gap: 1rem;
  }
  .admin-main {
    padding: 1.25rem 1rem;
  }
  .menu-admin-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 768px) {
  .admin-header-inner {
    flex-direction: column;
    align-items: stretch;
    gap: 0.85rem;
    height: auto;
    padding: 0.85rem 1rem;
  }
  .admin-nav-inner {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    padding: 6px 0;
    min-height: auto;
    gap: 6px;
  }
  .admin-nav-tabs {
    justify-self: unset;
  }
  .nav-user-actions {
    justify-self: unset;
  }
  .header-actions,
  .nav-user-actions {
    justify-content: space-between;
    width: 100%;
    flex-wrap: wrap;
    gap: 6px;
  }
  .admin-tabs,
  .admin-nav-tabs {
    overflow-x: auto;
    padding-bottom: 4px;
    -webkit-overflow-scrolling: touch;
    justify-content: flex-start;
    gap: 4px;
  }
  .tab-btn,
  .nav-tab-btn {
    white-space: nowrap;
    padding: 6px 10px;
    font-size: 0.78rem;
    flex-shrink: 0;
  }
  .nav-brand-title {
    font-size: 0.95rem;
  }
  .menu-admin-grid {
    grid-template-columns: 1fr;
  }
  .tokens-grid {
    grid-template-columns: 1fr;
  }
  .analytics-grid {
    grid-template-columns: 1fr;
  }

  /* Modal QRIS Vertikal & Responsif */
  .qris-large-img {
    width: min(260px, 68vw);
    height: auto;
  }
  .qris-merchant-pill {
    align-items: flex-start;
    text-align: left;
    margin-top: 4px;
  }
  .qris-cashier-header {
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
  }
  .admin-detail-card {
    padding: 1.25rem 1rem;
    max-height: 90vh;
    overflow-y: auto;
    width: 95%;
    max-width: 520px;
  }
  .print-actions-grid {
    grid-template-columns: 1fr;
  }
  .btn-print-both, .btn-print-browser {
    grid-column: span 1;
  }
}

@media (max-width: 640px) {
  .admin-stats-grid {
    grid-template-columns: 1fr;
  }
  .section-top-bar {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.75rem;
  }
  .btn-primary-action {
    width: 100%;
    justify-content: center;
  }
  .form-row-2 {
    grid-template-columns: 1fr;
  }
  .table-responsive {
    -webkit-overflow-scrolling: touch;
  }
  .data-table {
    min-width: 760px;
  }
  .data-table th, .data-table td {
    padding: 8px 10px;
    font-size: 0.8rem;
  }
}


/* --- SIKopi Tuku Visual Style Overrides for Admin --- */
.admin-view, .admin-container {
  background-color: var(--color-cream);
  color: var(--color-primary);
}

.admin-header-bar {
  background-color: var(--color-primary) !important;
  border-bottom: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
}

.admin-card, 
.admin-stat-card, 
.order-card, 
.wa-gateway-box, 
.admin-detail-card,
.modal-content,
.filter-bar,
.tab-panel {
  border: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  box-shadow: none !important;
  background-color: var(--color-white);
}

/* Mode Switcher Segmented Style (active peach) */
.mode-segmented {
  display: flex !important;
  border: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  background-color: var(--color-sand) !important;
  padding: 0 !important;
  gap: 0 !important;
}

.mode-seg-btn {
  flex: 1;
  border: none !important;
  border-right: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-weight: 700 !important;
  letter-spacing: 0.08em !important;
  text-transform: uppercase !important;
  padding: 10px 14px !important;
  color: var(--color-primary) !important;
  background: transparent !important;
  transition: all 120ms ease;
}

.mode-seg-btn:last-child {
  border-right: none !important;
}

.mode-seg-btn.active {
  background-color: var(--color-peach) !important;
  color: var(--color-primary) !important;
  font-weight: 800 !important;
  box-shadow: none !important;
}

/* Payment tabs inside modal (Uang Tunai | QRIS Dinamis) */
.payment-method-tabs {
  display: flex !important;
  border: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  gap: 0 !important;
  background-color: var(--color-sand) !important;
  padding: 0 !important;
}

.payment-tab-btn {
  flex: 1;
  border: none !important;
  border-right: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-weight: 700 !important;
  letter-spacing: 0.08em !important;
  text-transform: uppercase !important;
  padding: 10px 12px !important;
  color: var(--color-primary) !important;
  background: transparent !important;
}

.payment-tab-btn:last-child {
  border-right: none !important;
}

.payment-tab-btn.active {
  background-color: var(--color-peach) !important;
  color: var(--color-primary) !important;
  font-weight: 800 !important;
}

/* Form inputs & buttons in admin */
.admin-view input, 
.admin-view select, 
.admin-view textarea {
  border: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
  box-shadow: none !important;
}

.admin-view button {
  border-radius: 0 !important;
  box-shadow: none !important;
}

/* Quick nominal buttons */
.quick-cash-btn {
  border: 1.5px solid var(--color-primary) !important;
  border-radius: 0 !important;
  font-family: var(--font-mono) !important;
  font-weight: 700 !important;
}

.quick-cash-btn:hover {
  background-color: var(--color-peach) !important;
  color: var(--color-primary) !important;
}

/* Table styling */
.data-table {
  border: 2px solid var(--color-primary) !important;
  border-radius: 0 !important;
}

.data-table th {
  background-color: var(--color-sand) !important;
  color: var(--color-primary) !important;
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  letter-spacing: 0.08em !important;
  text-transform: uppercase !important;
  border-bottom: 2px solid var(--color-primary) !important;
}

.data-table td {
  border-bottom: 1px solid var(--border-medium) !important;
}

/* Pause Ordering Control */
.pause-control-box {
  margin-top: 1rem;
  padding: 0.9rem 1rem;
  border-radius: 10px;
  border: 1.5px solid var(--border-medium);
  background: #FAF8F5;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.pause-control-box.paused {
  border-color: #EA580C;
  background: #FFF7ED;
}

.pause-control-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.pause-control-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 0.85rem;
}

.pause-control-info span {
  color: var(--color-text-muted);
  font-size: 0.78rem;
}

.btn-pause-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 8px;
  border: 1.5px solid #C2410C;
  background: #FFFFFF;
  color: #C2410C;
  font-weight: 700;
  font-size: 0.82rem;
  cursor: pointer;
}

.btn-pause-toggle.is-paused {
  background: #15803D;
  border-color: #15803D;
  color: #FFFFFF;
}

.pause-msg-row {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.pause-msg-input {
  flex: 1;
  padding: 7px 10px;
  border: 1px solid var(--border-medium);
  border-radius: 6px;
  font-size: 0.82rem;
  background: #FFFFFF;
}

/* Grouped Variant Editor */
.variant-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
  margin-bottom: 0.5rem;
}

.variant-preset-btns {
  display: flex;
  gap: 0.4rem;
  flex-wrap: wrap;
}

.btn-preset-chip {
  padding: 4px 10px;
  font-size: 0.75rem;
  font-weight: 700;
  border-radius: 999px;
  border: 1px solid var(--color-primary);
  background: var(--color-primary-soft, #EEF2F0);
  color: var(--color-primary);
  cursor: pointer;
}

.variant-group-editor {
  border: 1px solid var(--border-medium);
  border-radius: 8px;
  padding: 0.65rem;
  margin-bottom: 0.6rem;
  background: #FAF9F6;
}

.variant-group-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  flex-wrap: wrap;
}

.variant-group-head .form-input {
  flex: 1;
  min-width: 160px;
}

.variant-flag-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.variant-options-list {
  padding-left: 0.65rem;
  border-left: 2px solid var(--border-medium);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

/* Batch Recap Modal */
.recap-modal-card {
  max-width: 720px !important;
}

.recap-body {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.recap-loading {
  padding: 2rem;
  text-align: center;
  color: var(--color-text-muted);
}

.recap-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 0.65rem;
  margin-bottom: 1.15rem;
}

.recap-kpi-box {
  padding: 0.7rem 0.85rem;
  border: 1px solid var(--border-medium);
  border-radius: 8px;
  background: #FAF8F5;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.recap-kpi-label {
  font-size: 0.74rem;
  color: var(--color-text-muted);
}

.recap-kpi-val {
  font-size: 1.05rem;
  color: var(--color-primary);
}

.recap-kpi-sub {
  font-size: 0.72rem;
  color: #B91C1C;
}

.recap-section {
  margin-top: 1rem;
}

.recap-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.55rem;
}

.recap-section h4 {
  margin: 0 0 0.5rem;
  font-size: 0.92rem;
}

.recap-items-list,
.recap-orders-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  max-height: 240px;
  overflow-y: auto;
}

.recap-item-card,
.recap-order-row {
  border: 1px solid var(--border-light);
  border-radius: 8px;
  padding: 0.6rem 0.75rem;
  background: #FFFFFF;
}

.recap-item-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.3rem;
}

.recap-qty-badge {
  background: var(--color-primary);
  color: #FFFFFF;
  font-size: 0.75rem;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
}

.recap-variants-list {
  margin: 0;
  padding-left: 1rem;
  font-size: 0.8rem;
  color: var(--color-text-muted);
}

.recap-order-main {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  font-size: 0.85rem;
}

.recap-status-pill {
  font-size: 0.72rem;
  padding: 2px 7px;
  border-radius: 999px;
  background: #FEF3C7;
  color: #92400E;
  font-weight: 700;
}

.recap-status-pill.paid {
  background: #DCFCE7;
  color: #166534;
}

.recap-order-items {
  font-size: 0.78rem;
  color: var(--color-text-muted);
  margin-top: 0.25rem;
}

.recap-order-total {
  font-size: 0.82rem;
  font-weight: 700;
  margin-top: 0.2rem;
}

.detail-variant-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 4px 0;
}

.detail-variant-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  font-size: 0.64rem;
  line-height: 1.25;
  font-weight: 700;
  color: #FFFFFF;
  background-color: var(--color-peach, #D9886A);
  border: 1px solid var(--color-primary, #2C4A3E);
  border-radius: 0;
}

.prep-select.prep-reschedule {
  background-color: #FEF3C7;
  color: #92400E;
  border-color: #F59E0B;
}

.btn-prep-opt.opt-reschedule.active {
  background-color: #D97706;
  color: #FFFFFF;
  border-color: #D97706;
}

.reschedule-inline-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  margin-top: 0.65rem;
  padding: 0.6rem 0.85rem;
  border-radius: 8px;
  border: 1px solid #F59E0B;
  background-color: #FFFBEB;
  font-size: 0.82rem;
  color: #92400E;
}
</style>
