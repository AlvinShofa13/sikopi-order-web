/**
 * SIKopi Central API Client
 * Seamlessly interfaces with FastAPI backend with local fallback resilience
 */

const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:8005/api'
const GFORM_FALLBACK_URL = (import.meta.env.VITE_GFORM_FALLBACK_URL || '').trim()
const REQUEST_TIMEOUT_MS = 8000

let isRedirectingToFallback = false

function redirectToGformFallback() {
  if (!GFORM_FALLBACK_URL || isRedirectingToFallback) return
  if (typeof window === 'undefined') return
  // Jangan arahkan halaman admin ke GForm pelanggan agar admin tetap bisa cek status
  if (window.location.pathname.startsWith('/admin')) return

  isRedirectingToFallback = true
  window.location.replace(GFORM_FALLBACK_URL)
}

const ADMIN_UNAUTHORIZED_EVENT = 'sikopi:admin-unauthorized'

function clearStoredAdminSession() {
  try {
    if (typeof localStorage === 'undefined') return false
    const hadSession = Boolean(
      localStorage.getItem('sikopi_admin_token') ||
      localStorage.getItem('sikopi_admin_logged_in') === 'true'
    )
    localStorage.removeItem('sikopi_admin_logged_in')
    localStorage.removeItem('sikopi_admin_email')
    localStorage.removeItem('sikopi_admin_token')
    return hadSession
  } catch {
    return false
  }
}

function notifyAdminUnauthorized() {
  const hadSession = clearStoredAdminSession()
  if (!hadSession) return
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ADMIN_UNAUTHORIZED_EVENT))
  }
}

async function request(endpoint, options = {}) {
  const url = `${API_BASE_URL}${endpoint}`
  const headers = { ...options.headers }
  let sentAdminToken = false

  // Attach admin session token when present (backend guards admin routes).
  try {
    const token = localStorage.getItem('sikopi_admin_token')
    if (token && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${token}`
      sentAdminToken = true
    }
  } catch {
    // non-browser / storage unavailable: proceed unauthenticated
  }

  // Set default Content-Type to JSON only if not sending FormData and not explicitly defined
  if (typeof FormData !== 'undefined' && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  } else if (typeof FormData === 'undefined' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  }

  const controller = !options.signal && typeof AbortController !== 'undefined'
    ? new AbortController()
    : null
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    : null

  const config = {
    ...options,
    headers,
    ...(controller ? { signal: controller.signal } : {})
  }

  try {
    const res = await fetch(url, config)
    if (res.status === 204) {
      return { ok: true, data: null }
    }
    if (!res.ok) {
      if (
        res.status === 401 &&
        endpoint !== '/auth/login' &&
        endpoint !== '/auth/logout' &&
        (sentAdminToken || (typeof localStorage !== 'undefined' && localStorage.getItem('sikopi_admin_logged_in') === 'true'))
      ) {
        notifyAdminUnauthorized()
      }
      if (!options.skipFallback && [502, 503, 504].includes(res.status)) {
        redirectToGformFallback()
      }
      let errorMsg = `HTTP Error ${res.status}`
      try {
        const errorData = await res.json()
        errorMsg = errorData.detail || errorData.message || errorMsg
      } catch {
        // use default error message
      }
      return { ok: false, status: res.status, error: errorMsg }
    }
    const data = await res.json()
    return { ok: true, data }
  } catch (err) {
    if (!options.skipFallback) {
      redirectToGformFallback()
    }
    return { ok: false, error: err.message || 'Gagal terhubung ke server backend FastAPI' }
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

export const api = {
  baseUrl: API_BASE_URL,
  // Uploads (/uploads/...) live on the backend host, while the frontend
  // may be served elsewhere (e.g. Vercel). Prefix relative paths so
  // images keep resolving in production. Absolute URLs pass through.
  fileUrl(path) {
    if (!path) return ''
    if (/^https?:\/\//i.test(path)) return path
    const origin = API_BASE_URL.replace(/\/api\/?$/, '')
    return `${origin}${path.startsWith('/') ? path : `/${path}`}`
  },
  // Auth
  auth: {
    async login(email, password) {
      return request('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password })
      })
    },
    async logout() {
      return request('/auth/logout', { method: 'POST' })
    }
  },

  // Menu
  menu: {
    async getAll() {
      return request('/menu')
    },
    async getById(id) {
      return request(`/menu/${id}`)
    },
    async create(menuData) {
      return request('/menu', {
        method: 'POST',
        body: JSON.stringify(menuData)
      })
    },
    async update(id, menuData) {
      return request(`/menu/${id}`, {
        method: 'PUT',
        body: JSON.stringify(menuData)
      })
    },
    async toggle(id) {
      return request(`/menu/${id}/toggle`, {
        method: 'PATCH'
      })
    },
    async delete(id) {
      return request(`/menu/${id}`, {
        method: 'DELETE'
      })
    },
    async uploadImage(file) {
      const formData = new FormData()
      formData.append('file', file)
      return request('/menu/upload', {
        method: 'POST',
        body: formData
      })
    }
  },

  // Kategori menu (daftar publik; ubah khusus admin)
  categories: {
    async getAll() {
      return request('/categories')
    },
    async create(name) {
      return request('/categories', {
        method: 'POST',
        body: JSON.stringify({ name })
      })
    },
    async update(id, name) {
      return request(`/categories/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ name })
      })
    },
    async remove(id) {
      return request(`/categories/${id}`, {
        method: 'DELETE'
      })
    }
  },

  // Preorder & mode operasional (saling eksklusif: 'pos' | 'preorder')
  preorder: {
    async getModes() {
      return request('/preorder/modes')
    },
    async switchMode(mode) {
      return request('/preorder/modes', {
        method: 'PUT',
        body: JSON.stringify({ mode })
      })
    },
    async listBatches() {
      return request('/preorder/batches')
    },
    async createBatch(payload) {
      return request('/preorder/batches', {
        method: 'POST',
        body: JSON.stringify(payload)
      })
    },
    async updateBatch(batchId, payload) {
      return request(`/preorder/batches/${batchId}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      })
    },
    async closeBatch(batchId) {
      return request(`/preorder/batches/${batchId}/close`, {
        method: 'PATCH'
      })
    },
    async reopenBatch(batchId) {
      return request(`/preorder/batches/${batchId}/reopen`, {
        method: 'PATCH'
      })
    },
    async setPause(paused, message = null) {
      return request('/preorder/pause', {
        method: 'PUT',
        body: JSON.stringify({ paused: !!paused, message })
      })
    },
    async getBatchRecap(batchId) {
      return request(`/preorder/batches/${batchId}/recap`)
    },
    async getOnsiteRecap() {
      return request('/preorder/recap/onsite')
    }
  },

  // Upload bukti pembayaran (publik, maks 2MB, nama file memakai kode transaksi)
  uploads: {
    async proof(code, file) {
      const formData = new FormData()
      formData.append('file', file)
      return request(`/uploads/proof?code=${encodeURIComponent(code)}`, {
        method: 'POST',
        body: formData
      })
    }
  },

  // Gateway WhatsApp (Baileys) — status pairing & kirim langsung, khusus admin
  wa: {
    async getStatus() {
      return request('/wa/status')
    },
    async sendTest() {
      return request('/wa/test', { method: 'POST' })
    },
    // Lepas sesi WA yang sudah pairing (paksa scan ulang), tanpa buka WA di HP.
    async release() {
      return request('/wa/logout', { method: 'POST' })
    },
    async sendReceipt(orderId) {
      return request(`/wa/order/${encodeURIComponent(orderId)}/receipt`, { method: 'POST' })
    },
    async sendReminder(orderId) {
      return request(`/wa/order/${encodeURIComponent(orderId)}/reminder`, { method: 'POST' })
    }
  },

  // Orders
  orders: {
    async getAll() {
      return request('/orders')
    },
    async getStats() {
      return request('/orders/stats')
    },
    exportUrl(format = 'xlsx') {
      return `${API_BASE_URL}/orders/export?format=${format}`
    },
    wsUrl(token = '') {
      const wsBase = API_BASE_URL.replace(/^http/, 'ws')
      return `${wsBase}/orders/ws?token=${encodeURIComponent(token || '')}`
    },
    async getById(orderId) {
      return request(`/orders/${orderId}`)
    },
    async create(orderData) {
      return request('/orders', {
        method: 'POST',
        body: JSON.stringify(orderData)
      })
    },
    // Pesanan langsung dari kasir (tab POS admin): selalu lunas tunai.
    async createPos(posData) {
      return request('/orders/pos', {
        method: 'POST',
        body: JSON.stringify(posData)
      })
    },
    async updateStatus(orderId, statusData) {
      return request(`/orders/${orderId}/status`, {
        method: 'PATCH',
        body: JSON.stringify(statusData)
      })
    },
    async getPublicRatings() {
      return request('/orders/ratings/public', { skipFallback: true })
    },
    async getRatings() {
      return request('/orders/ratings')
    },
    async getRatingInfo(orderId, token) {
      return request(`/orders/${encodeURIComponent(orderId)}/rating?token=${encodeURIComponent(token || '')}`, {
        skipFallback: true
      })
    },
    async submitRating(orderId, payload) {
      return request(`/orders/${encodeURIComponent(orderId)}/rating`, {
        method: 'POST',
        body: JSON.stringify(payload),
        skipFallback: true
      })
    },
    async remove(orderId) {
      return request(`/orders/${orderId}`, {
        method: 'DELETE'
      })
    }
  },

  // Settings & Branding
  settings: {
    async getBranding() {
      return request('/settings/branding')
    },
    async updatePickupLocation(pickup_location) {
      return request('/settings/pickup-location', {
        method: 'PUT',
        body: JSON.stringify({ pickup_location })
      })
    },
    async updateBranding(payload) {
      return request('/settings/branding', {
        method: 'PUT',
        body: JSON.stringify(payload)
      })
    },
    // Konfigurasi publik untuk halaman pelanggan: nama kafe, mode, batch aktif,
    // nomor WhatsApp admin.
    async getPublic() {
      return request('/settings/public')
    }
  }
}
