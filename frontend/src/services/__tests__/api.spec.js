import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { api } from '@/services/api'

describe('api url helpers', () => {
  it('fileUrl passes through absolute URLs and empty', () => {
    expect(api.fileUrl('')).toBe('')
    expect(api.fileUrl('https://images.unsplash.com/x?w=700')).toBe('https://images.unsplash.com/x?w=700')
    expect(api.fileUrl('http://a/b.png')).toBe('http://a/b.png')
  })

  it('fileUrl prefixes backend origin for /uploads paths', () => {
    const origin = api.baseUrl.replace(/\/api\/?$/, '')
    expect(api.fileUrl('/uploads/menu_abc.png')).toBe(`${origin}/uploads/menu_abc.png`)
  })

  it('wsUrl derives ws scheme from api base', () => {
    const wsBase = api.baseUrl.replace(/^http/, 'ws')
    expect(api.orders.wsUrl('tok 1')).toBe(`${wsBase}/orders/ws?token=tok%201`)
  })
})

describe('api 401 session expiration handling', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('clears stored admin session and dispatches unauthorized event on 401 for protected routes', async () => {
    localStorage.setItem('sikopi_admin_logged_in', 'true')
    localStorage.setItem('sikopi_admin_email', 'admin@sikopi.com')
    localStorage.setItem('sikopi_admin_token', 'sikopi_adm_stale')

    const onUnauthorized = vi.fn()
    window.addEventListener('sikopi:admin-unauthorized', onUnauthorized)

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ detail: 'Butuh login admin.' })
    })

    const res = await api.orders.getAll()
    window.removeEventListener('sikopi:admin-unauthorized', onUnauthorized)

    expect(res.ok).toBe(false)
    expect(res.status).toBe(401)
    expect(localStorage.getItem('sikopi_admin_token')).toBeNull()
    expect(localStorage.getItem('sikopi_admin_logged_in')).toBeNull()
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch unauthorized event when /auth/login returns 401', async () => {
    localStorage.setItem('sikopi_admin_logged_in', 'true')
    localStorage.setItem('sikopi_admin_token', 'sikopi_adm_existing')

    const onUnauthorized = vi.fn()
    window.addEventListener('sikopi:admin-unauthorized', onUnauthorized)

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ detail: 'Email atau password admin salah.' })
    })

    const res = await api.auth.login('admin@sikopi.com', 'wrong')
    window.removeEventListener('sikopi:admin-unauthorized', onUnauthorized)

    expect(res.ok).toBe(false)
    expect(res.status).toBe(401)
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(localStorage.getItem('sikopi_admin_token')).toBe('sikopi_adm_existing')
  })
})
