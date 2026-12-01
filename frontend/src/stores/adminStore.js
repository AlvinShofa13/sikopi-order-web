import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/api'

const ADMIN_UNAUTHORIZED_EVENT = 'sikopi:admin-unauthorized'

let activeUnauthorizedHandler = null
let unauthorizedListenerRegistered = false

function registerUnauthorizedListener(handler) {
  activeUnauthorizedHandler = handler
  if (unauthorizedListenerRegistered || typeof window === 'undefined') return
  unauthorizedListenerRegistered = true
  window.addEventListener(ADMIN_UNAUTHORIZED_EVENT, () => {
    if (typeof activeUnauthorizedHandler === 'function') {
      activeUnauthorizedHandler()
    }
  })
}

const DEFAULT_EXPIRED_MESSAGE =
  'Sesi login Anda sudah habis, token tidak valid, atau server/database baru saja diperbarui. Silakan login ulang untuk melanjutkan.'

export const useAdminStore = defineStore('admin', () => {
  // NOTE: no credentials live here. Login is verified server-side via /api/auth/login.
  const isAuthenticated = ref(false)
  const currentAdmin = ref(null)
  const authToken = ref('')
  const sessionExpired = ref(false)
  const sessionExpiredMessage = ref('')

  function dismissSessionNotice() {
    sessionExpired.value = false
    sessionExpiredMessage.value = ''
  }

  function clearSession({ expired = false, message = '' } = {}) {
    const hadActiveSession = isAuthenticated.value || Boolean(authToken.value)
    isAuthenticated.value = false
    currentAdmin.value = null
    authToken.value = ''
    if (expired && (hadActiveSession || message)) {
      sessionExpired.value = true
      sessionExpiredMessage.value = message || DEFAULT_EXPIRED_MESSAGE
    } else if (!expired) {
      sessionExpired.value = false
      sessionExpiredMessage.value = ''
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('sikopi_admin_logged_in')
      localStorage.removeItem('sikopi_admin_email')
      localStorage.removeItem('sikopi_admin_token')
    }
    return hadActiveSession
  }

  // Cek status autentikasi dari localStorage saat awal load
  if (typeof localStorage !== 'undefined') {
    const savedAuth = localStorage.getItem('sikopi_admin_logged_in') === 'true'
    const savedEmail = localStorage.getItem('sikopi_admin_email')
    const savedToken = (localStorage.getItem('sikopi_admin_token') || '').trim()
    if (savedAuth && savedEmail && savedToken) {
      isAuthenticated.value = true
      authToken.value = savedToken
      currentAdmin.value = {
        name: 'Kasir sikopi',
        email: savedEmail,
        role: 'Admin & Kasir'
      }
    } else if (savedAuth || savedEmail || savedToken) {
      // Sesi lokal tidak lengkap (misal tanpa token): bersihkan agar tidak memicu loop 401
      clearSession({
        expired: true,
        message: 'Sesi admin yang tersimpan di browser tidak lengkap atau sudah tidak valid. Silakan login ulang.'
      })
    }
  }

  registerUnauthorizedListener(() => {
    clearSession({ expired: true })
  })

  async function login(email, password) {
    const cleanEmail = (email || '').trim().toLowerCase()
    const cleanPassword = (password || '').trim()

    if (!cleanEmail) {
      return { success: false, message: 'Silakan masukkan email admin.' }
    }
    if (!cleanPassword) {
      return { success: false, message: 'Silakan masukkan password admin.' }
    }

    const res = await api.auth.login(cleanEmail, cleanPassword)
    if (!res.ok) {
      return { success: false, message: res.error || 'Email atau password tidak sesuai.' }
    }

    dismissSessionNotice()
    isAuthenticated.value = true
    authToken.value = res.data?.token || ''
    currentAdmin.value = {
      name: res.data?.name || 'Kasir sikopi',
      email: res.data?.email || cleanEmail,
      role: res.data?.role || 'Admin & Kasir'
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('sikopi_admin_logged_in', 'true')
      localStorage.setItem('sikopi_admin_email', currentAdmin.value.email)
      localStorage.setItem('sikopi_admin_token', authToken.value)
    }

    return { success: true }
  }

  function logout() {
    api.auth.logout().catch(() => {})
    clearSession({ expired: false })
  }

  return {
    isAuthenticated,
    currentAdmin,
    authToken,
    sessionExpired,
    sessionExpiredMessage,
    login,
    logout,
    clearSession,
    dismissSessionNotice
  }
})
