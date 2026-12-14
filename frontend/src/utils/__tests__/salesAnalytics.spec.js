import { describe, it, expect } from 'vitest'
import { topMenus, paymentBreakdown, ordersToCsv, isOrderPaid, paymentLabel, isOrderCancelled, itemRevenue, matchesBatchFilter } from '@/utils/salesAnalytics'

const orders = [
  {
    orderId: 'HYT-1', createdAt: '2026-01-01',
    customer: { name: 'A', phone: '-', token: '111', orderType: 'Makan di Tempat' },
    payment: { method: 'qris', label: 'QRIS', status: 'Sudah Lunas' },
    items: [
      { name: 'Kopi', price: 1, quantity: 3, subtotal: 3 },
      { name: 'Roti', price: 1, quantity: 1, subtotal: 1 }
    ],
    breakdown: { total: 4 }
  },
  {
    orderId: 'HYT-2', createdAt: '2026-01-02',
    customer: { name: 'B', phone: '-', token: '222', orderType: 'Bawa Pulang' },
    payment: { method: 'cash', label: 'Tunai di Kasir', status: 'Menunggu Pembayaran' },
    items: [{ name: 'Kopi', price: 1, quantity: 2, subtotal: 2 }],
    breakdown: { total: 2 }
  }
]

describe('salesAnalytics', () => {
  it('ranks top menus by qty', () => {
    const top = topMenus(orders)
    expect(top[0]).toMatchObject({ name: 'Kopi', qty: 5, revenue: 5 })
    expect(top[1]).toMatchObject({ name: 'Roti', qty: 1 })
  })

  it('breaks down payment methods with pct', () => {
    const pay = paymentBreakdown(orders)
    expect(pay).toHaveLength(2)
    expect(pay.find((p) => p.method === 'qris')).toMatchObject({ count: 1, pct: 50 })
  })

  it('builds Excel-ready CSV with BOM', () => {
    const csv = ordersToCsv(orders)
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('Kopi')
    expect(csv.split('\r\n')).toHaveLength(4) // header + 3 item rows
  })

  it('handles empty orders', () => {
    expect(topMenus([])).toEqual([])
    expect(paymentBreakdown([])).toEqual([])
  })

  it('excludes cancelled orders from top menus and payment breakdown', () => {
    const withCancelled = [
      ...orders,
      {
        orderId: 'HYT-3',
        createdAt: '2026-01-03',
        orderStatus: 'Batal',
        payment: { method: 'transfer', label: 'Transfer QRIS + Bukti', status: 'Lunas', paid: true },
        items: [{ name: 'Kopi', price: 10, quantity: 5, subtotal: 50 }],
        breakdown: { total: 50 }
      }
    ]
    expect(isOrderCancelled(withCancelled[2])).toBe(true)
    expect(isOrderCancelled(withCancelled[0])).toBe(false)
    expect(topMenus(withCancelled)[0]).toMatchObject({ name: 'Kopi', qty: 5, revenue: 5 })
    const pay = paymentBreakdown(withCancelled)
    expect(pay).toHaveLength(2)
    expect(pay.find((p) => p.method === 'transfer')).toBeUndefined()
  })

  it('reads paid boolean with legacy string fallback', () => {
    expect(isOrderPaid({ payment: { paid: true } })).toBe(true)
    expect(isOrderPaid({ payment: { paid: false } })).toBe(false)
    expect(isOrderPaid({ payment: { status: 'Sudah Lunas' } })).toBe(true)
    expect(isOrderPaid({ payment: { status: 'Menunggu Pembayaran' } })).toBe(false)
    expect(isOrderPaid(null)).toBe(false)
    expect(paymentLabel({ payment: { paid: true } })).toBe('Lunas')
    expect(paymentLabel({ payment: { paid: false } })).toBe('Menunggu Pembayaran')
  })
})

// ---- Pendapatan per item (paket bundel diuraikan) & filter batch ----
const MENUS = [
  { id: 'kopi', name: 'Kopi Susu', price: 10000, is_bundle: false },
  { id: 'roti', name: 'Roti Bakar', price: 20000, is_bundle: false },
  {
    id: 'paket',
    name: 'Paket Hemat',
    price: 24000,
    is_bundle: true,
    bundle_items: JSON.stringify([
      { id: 'kopi', quantity: 1 },
      { id: 'roti', quantity: 1 }
    ])
  }
]

const itemLine = (over) => ({ id: 'kopi', name: 'Kopi Susu', price: 10000, quantity: 1, subtotal: 10000, ...over })
const itemOrder = (items, over = {}) => ({ orderStatus: 'Selesai', items, ...over })

describe('matchesBatchFilter', () => {
  const onsite = { batch: null }
  const batch3 = { batch: { id: 3 } }

  it('semua filter lolos untuk all / kosong / tidak dikenal', () => {
    expect(matchesBatchFilter(onsite, 'all')).toBe(true)
    expect(matchesBatchFilter(batch3, 'all')).toBe(true)
    expect(matchesBatchFilter(batch3, '')).toBe(true)
    expect(matchesBatchFilter(batch3, 'aneh')).toBe(true)
  })

  it('onsite hanya cocok pesanan tanpa batch', () => {
    expect(matchesBatchFilter(onsite, 'onsite')).toBe(true)
    expect(matchesBatchFilter(batch3, 'onsite')).toBe(false)
  })

  it('batch:{id} hanya cocok batch tersebut', () => {
    expect(matchesBatchFilter(batch3, 'batch:3')).toBe(true)
    expect(matchesBatchFilter(batch3, 'batch:4')).toBe(false)
    expect(matchesBatchFilter(onsite, 'batch:3')).toBe(false)
  })
})

describe('itemRevenue', () => {
  it('mengagregasi item biasa per nama, urut pendapatan menurun', () => {
    const rows = itemRevenue([
      itemOrder([itemLine({ quantity: 2, subtotal: 20000 })]),
      itemOrder([itemLine({ id: 'roti', name: 'Roti Bakar', price: 20000, subtotal: 20000 })])
    ], MENUS)
    expect(rows.map((r) => r.name)).toEqual(['Kopi Susu', 'Roti Bakar'])
    expect(rows[0]).toMatchObject({ qty: 2, orders: 1 })
    expect(rows[0].revenue).toBeCloseTo(20000)
    expect(rows).toHaveLength(2)
  })

  it('pesanan batal dikecualikan', () => {
    const rows = itemRevenue([
      itemOrder([itemLine({})], { orderStatus: 'Batal' }),
      itemOrder([itemLine({ subtotal: 10000 })])
    ], MENUS)
    expect(rows).toHaveLength(1)
    expect(rows[0].revenue).toBeCloseTo(10000)
  })

  it('paket bundel diuraikan ke item: pendapatan dialokasikan proporsional harga satuan', () => {
    const rows = itemRevenue([
      itemOrder([itemLine({ id: 'paket', name: 'Paket Hemat', price: 24000, quantity: 1, subtotal: 24000 })])
    ], MENUS)
    expect(rows.map((r) => r.name).sort()).toEqual(['Kopi Susu', 'Roti Bakar'])
    const kopi = rows.find((r) => r.name === 'Kopi Susu')
    const roti = rows.find((r) => r.name === 'Roti Bakar')
    // 24000 dibagi 10000:20000 -> 8000 & 16000; paket sendiri tidak muncul.
    expect(kopi.revenue).toBeCloseTo(8000)
    expect(roti.revenue).toBeCloseTo(16000)
    expect(kopi.qty).toBe(1)
    expect(roti.qty).toBe(1)
    expect(kopi.revenue + roti.revenue).toBeCloseTo(24000)
  })

  it('qty komponen dikalikan jumlah paket yang dibeli', () => {
    const rows = itemRevenue([
      itemOrder([itemLine({ id: 'paket', name: 'Paket Hemat', price: 24000, quantity: 2, subtotal: 48000 })])
    ], MENUS)
    const kopi = rows.find((r) => r.name === 'Kopi Susu')
    expect(kopi.qty).toBe(2)
    expect(kopi.revenue).toBeCloseTo(16000)
  })

  it('paket yang sudah tidak ada di menu dihitung apa adanya (nama snapshot)', () => {
    const rows = itemRevenue([
      itemOrder([itemLine({ id: 'paket-lama', name: 'Paket Lama', price: 15000, quantity: 1, subtotal: 15000 })])
    ], MENUS)
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('Paket Lama')
    expect(rows[0].revenue).toBeCloseTo(15000)
  })
})
