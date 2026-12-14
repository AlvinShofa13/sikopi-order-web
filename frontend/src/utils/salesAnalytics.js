/**
 * salesAnalytics — pure helpers for the admin analytics dashboard.
 * Input: orders in serialized shape (orderId, items[], payment{}, breakdown{}).
 * Used as client-side fallback when GET /orders/stats is unreachable.
 */
import { parseBundleItems } from './format'

export function isOrderCancelled(order) {
  const s = order?.orderStatus || ''
  return s === 'Batal' || s === 'Dibatalkan'
}

export function topMenus(orders = [], limit = 10) {
  const acc = new Map()
  for (const ord of orders || []) {
    if (isOrderCancelled(ord)) continue
    for (const it of ord.items || []) {
      const name = it.name || '-'
      const cur = acc.get(name) || { name, qty: 0, revenue: 0, orders: 0 }
      cur.qty += it.quantity || 1
      cur.revenue += it.subtotal ?? (it.price || 0) * (it.quantity || 1)
      cur.orders += 1
      acc.set(name, cur)
    }
  }
  return [...acc.values()].sort((a, b) => b.qty - a.qty).slice(0, limit)
}

// Cocokkan pesanan dengan filter batch: 'all' | 'onsite' | 'batch:{id}'
// (format sama dengan dropdown filter di daftar pesanan admin).
export function matchesBatchFilter(order, filter) {
  if (!filter || filter === 'all') return true
  if (filter === 'onsite') return order?.batch?.id == null
  if (String(filter).startsWith('batch:')) {
    return String(order?.batch?.id ?? '') === String(filter).slice(6)
  }
  return true
}

// Pendapatan per item (menu individu). Paket bundel TIDAK dihitung sebagai paket:
// baris paket diuraikan ke item penyusunnya dan pendapatan baris dialokasikan
// proporsional menurut harga satuan × jumlah tiap komponen (paket biasanya lebih
// murah dari total satuan, jadi total alokasi tetap = subtotal baris paket).
// shortcut: komposisi & harga diambil dari daftar menu saat ini; paket yang sudah
// dihapus dari menu jatuh ke nama snapshot-nya di baris pesanan.
export function itemRevenue(orders = [], menuItems = []) {
  const byId = new Map((menuItems || []).map((m) => [m.id, m]))
  const acc = new Map()
  const add = (name, qty, revenue) => {
    const cur = acc.get(name) || { name, qty: 0, revenue: 0, orders: 0 }
    cur.qty += qty
    cur.revenue += revenue
    cur.orders += 1
    acc.set(name, cur)
  }
  for (const ord of orders || []) {
    if (isOrderCancelled(ord)) continue
    for (const it of ord.items || []) {
      const qty = it.quantity || 1
      const subtotal = it.subtotal ?? (it.price || 0) * qty
      const menu = byId.get(it.id)
      const comps = menu?.is_bundle ? parseBundleItems(menu.bundle_items) : []
      if (comps.length === 0) {
        add(it.name || '-', qty, subtotal)
        continue
      }
      const parts = comps.map((c) => {
        const comp = byId.get(c.id)
        const compPrice = Number(comp?.price) || 0
        return {
          name: comp?.name || c.id,
          qty: qty * (c.quantity || 1),
          weight: compPrice * (c.quantity || 1)
        }
      })
      const totalWeight = parts.reduce((s, p) => s + p.weight, 0)
      for (const p of parts) {
        add(p.name, p.qty, totalWeight > 0 ? (subtotal * p.weight) / totalWeight : subtotal / parts.length)
      }
    }
  }
  return [...acc.values()].sort((a, b) => b.revenue - a.revenue)
}

export function paymentBreakdown(orders = []) {
  const active = (orders || []).filter((ord) => !isOrderCancelled(ord))
  const total = active.length
  const acc = new Map()
  for (const ord of active) {
    const raw = (ord.payment?.method || 'unknown').toLowerCase()
    const label =
      raw === 'transfer' ? 'Transfer QRIS + Bukti'
        : raw === 'qris' ? 'QRIS'
          : raw === 'cash' || raw === 'tunai' ? 'Tunai di Kasir'
            : raw
    const cur = acc.get(raw) || { method: raw, label, count: 0, pct: 0, revenue: 0 }
    cur.count += 1
    cur.revenue += ord.breakdown?.total || 0
    acc.set(raw, cur)
  }
  for (const v of acc.values()) v.pct = total ? Math.round((v.count / total) * 1000) / 10 : 0
  return [...acc.values()].sort((a, b) => b.count - a.count)
}

export function downloadFromUrl(url, filename) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename || ''
  document.body.appendChild(a)
  a.click()
  a.remove()
  if (url.startsWith('blob:')) {
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`
// Client-side CSV fallback (same columns as GET /orders/export?format=csv).
export function ordersToCsv(orders = []) {
  const header = ['No Pesanan', 'Waktu', 'Channel', 'Batch', 'Pelanggan', 'WhatsApp', 'Menu', 'Qty', 'Total Order', 'Metode Bayar', 'Status Bayar']
  const lines = [header.map(csvCell).join(',')]
  for (const ord of orders || []) {
    const base = [
      ord.orderId,
      ord.createdAt,
      ord.channel === 'preorder' ? 'Open PO' : 'On-site',
      ord.batch?.name || '-',
      ord.customer?.name,
      ord.customer?.phone
    ]
    if (ord.items?.length) {
      for (const it of ord.items) {
        lines.push([...base, it.name, it.quantity, ord.breakdown?.total || 0, ord.payment?.label || ord.payment?.method, ord.payment?.status].map(csvCell).join(','))
      }
    } else {
      lines.push([...base, '-', 0, ord.breakdown?.total || 0, ord.payment?.label || ord.payment?.method, ord.payment?.status].map(csvCell).join(','))
    }
  }
  return '\uFEFF' + lines.join('\r\n')
}

// Single source of truth untuk status bayar di UI: boolean `paid`.
// Fallback string lama ('...Lunas') untuk data cache sebelum migrasi.
export function isOrderPaid(order) {
  if (!order || !order.payment) return false
  if (typeof order.payment.paid === 'boolean') return order.payment.paid
  return /lunas/i.test(order.payment.status || '')
}

export function paymentLabel(order) {
  return isOrderPaid(order) ? 'Lunas' : 'Menunggu Pembayaran'
}
