import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { api } from '@/services/api'
import { compressImage } from '@/utils/imageUpload'
import { variantExtras, parseBundleItems } from '@/utils/format'

/**
 * Dinamis memperbarui ikon tab browser (favicon) sesuai konfigurasi admin SIKopi
 */
export function updateBrowserFavicon(icon) {
  if (typeof document === 'undefined') return

  let link = document.querySelector("link[rel*='icon']")
  if (!link) {
    link = document.createElement('link')
    link.rel = 'icon'
    document.head.appendChild(link)
  }

  // 1. Default Leaf Icon (Daun Hijau Organik SIKopi)
  if (!icon || icon === 'leaf') {
    link.type = 'image/svg+xml'
    link.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232C4A3E' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z'/><path d='M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12'/></svg>"
    return
  }

  // 2. Preset Cangkir Kopi
  if (icon === 'coffee') {
    link.type = 'image/svg+xml'
    link.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232C4A3E' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M10 2v2'/><path d='M14 2v2'/><path d='M16 8a1 1 0 0 1 1 1v2a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h12Z'/><path d='M6 2v2'/><path d='M17 9h1a3 3 0 0 1 0 6h-1'/><path d='M6 19h12'/></svg>"
    return
  }

  // 3. Preset Kilau / Sparkles
  if (icon === 'sparkles') {
    link.type = 'image/svg+xml'
    link.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232C4A3E' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='m12 3-1.9 5.8a1 1 0 0 1-1.3 1.3L3 12l5.8 1.9a1 1 0 0 1 1.3 1.3L12 21l1.9-5.8a1 1 0 0 1 1.3-1.3L21 12l-5.8-1.9a1 1 0 0 1-1.3-1.3Z'/></svg>"
    return
  }

  // 4. Preset Heart / Cinta
  if (icon === 'heart') {
    link.type = 'image/svg+xml'
    link.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232C4A3E' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'/></svg>"
    return
  }

  // 5. Preset Shield Check
  if (icon === 'shield-check') {
    link.type = 'image/svg+xml'
    link.href = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%232C4A3E' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/><path d='m9 12 2 2 4-4'/></svg>"
    return
  }

  // 6. Custom Upload Image URL (SVG/PNG/JPG)
  link.type = icon.includes('.svg') ? 'image/svg+xml' : 'image/png'
  link.href = icon
}

// Alfabet kode transaksi: angka + huruf besar tanpa karakter ambigu (I/L/O/U),
// harus sama persis dengan routers/orders.py di backend.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function generateOrderCode() {
  const chars = Array.from({ length: 8 }, () =>
    CODE_ALPHABET.charAt(Math.floor(Math.random() * CODE_ALPHABET.length))
  )
  return `SK-${chars.join('')}`
}

// Isi paket bundling ke JSON string backend ('[{"id": "menu-x", "quantity": 2}]').
function serializeBundleItems(raw) {
  if (typeof raw === 'string') return raw.trim() || null
  if (!Array.isArray(raw)) return null
  const lines = raw
    .filter((l) => l && l.id && Number(l.quantity || l.qty || 0) > 0)
    .map((l) => ({ id: l.id, quantity: Number(l.quantity || l.qty) }))
  return lines.length > 0 ? JSON.stringify(lines) : null
}

// Varian menu ke JSON string backend (mendukung format grup & format flat lama).
function serializeVariants(raw) {
  if (typeof raw === 'string') return raw.trim() || null
  if (!Array.isArray(raw) || raw.length === 0) return null
  const isGrouped = raw.some((r) => r && typeof r === 'object' && ('group' in r || 'options' in r))
  if (isGrouped) {
    const groups = raw
      .filter((g) => g && (g.group || '').trim())
      .map((g) => ({
        group: (g.group || '').trim(),
        required: Boolean(g.required),
        multiple: Boolean(g.multiple),
        options: (Array.isArray(g.options) ? g.options : [])
          .filter((o) => o && (o.name || '').trim())
          .map((o) => ({ name: (o.name || '').trim(), price: Number(o.price || 0) || 0 }))
      }))
      .filter((g) => g.options.length > 0)
    return groups.length > 0 ? JSON.stringify(groups) : null
  }
  const rows = raw
    .filter((v) => v && (v.name || '').trim())
    .map((v) => ({ name: (v.name || '').trim(), price: Number(v.price || 0) || 0 }))
  return rows.length > 0 ? JSON.stringify(rows) : null
}

// Identitas baris keranjang: menu yang sama dengan varian berbeda = baris berbeda.
function cartLineKey(id, variants = []) {
  const names = [...(variants || [])].map((v) => String(v)).sort()
  return `${id}::${names.join('|')}`
}

export const useOrderStore = defineStore('order', () => {
  // Menu selalu dari backend FastAPI (tampilkan skeleton selagi memuat).
  const menuItems = ref([])

  async function fetchMenuFromAPI() {
    const res = await api.menu.getAll()
    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      menuItems.value = res.data.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category || 'Kopi Pilihan',
        description: item.description || '',
        price: Number(item.price) || 1,
        image: item.image || '',
        is_available: item.is_available !== false,
        stock: item.stock !== null && item.stock !== undefined ? Number(item.stock) : null,
        effective_stock: item.effective_stock !== null && item.effective_stock !== undefined
          ? Number(item.effective_stock)
          : (item.stock !== null && item.stock !== undefined ? Number(item.stock) : null),
        is_bundle: item.is_bundle === true,
        bundle_items: typeof item.bundle_items === 'string' ? item.bundle_items : '',
        variants: typeof item.variants === 'string' ? item.variants : '',
        total_sold: Number(item.total_sold) || 0
      }))
    }
  }

  function normalizeStockInput(raw) {
    if (raw === '' || raw === null || raw === undefined) return null
    const n = Number(raw)
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null
  }

  async function toggleMenuAvailability(menuId) {
    const item = menuItems.value.find((m) => m.id === menuId)
    if (item) {
      item.is_available = !item.is_available
    }
    await api.menu.toggle(menuId)
    await fetchMenuFromAPI()
    broadcastChange('MENU_UPDATED', { menuId })
  }

  async function addMenuItem(newItemData) {
    const item = {
      id: newItemData.id || `menu-${Date.now()}`,
      name: newItemData.name,
      category: newItemData.category || 'Kopi Pilihan',
      description: newItemData.description || '',
      price: Number(newItemData.price) || 1,
      image: newItemData.image || '',
      is_available: newItemData.is_available !== false,
      stock: normalizeStockInput(newItemData.stock),
      is_bundle: newItemData.is_bundle === true,
      bundle_items: serializeBundleItems(newItemData.bundle_items),
      variants: serializeVariants(newItemData.variants),
      total_sold: 0
    }
    const res = await api.menu.create(item)
    if (!res.ok) {
      throw new Error(res.error || 'Gagal menyimpan menu ke database.')
    }
    await fetchMenuFromAPI()
    broadcastChange('MENU_UPDATED', { menuId: item.id })
    return item
  }

  async function updateMenuItem(id, updatedData) {
    const idx = menuItems.value.findIndex((m) => m.id === id)
    if (idx !== -1) {
      const bundleStr = 'bundle_items' in updatedData
        ? serializeBundleItems(updatedData.bundle_items)
        : menuItems.value[idx].bundle_items
      const variantsStr = 'variants' in updatedData
        ? serializeVariants(updatedData.variants)
        : menuItems.value[idx].variants
      const stockVal = 'stock' in updatedData
        ? normalizeStockInput(updatedData.stock)
        : menuItems.value[idx].stock
      const res = await api.menu.update(id, {
        ...updatedData,
        stock: stockVal,
        bundle_items: bundleStr,
        variants: variantsStr
      })
      if (!res.ok) {
        throw new Error(res.error || 'Gagal memperbarui menu di database.')
      }
      await fetchMenuFromAPI()
      broadcastChange('MENU_UPDATED', { menuId: id })
    }
  }

  async function deleteMenuItem(id) {
    const res = await api.menu.delete(id)
    if (!res.ok) {
      throw new Error(res.error || 'Gagal menghapus menu dari database.')
    }
    menuItems.value = menuItems.value.filter((m) => m.id !== id)
    broadcastChange('MENU_UPDATED', { menuId: id })
  }

  async function uploadMenuImage(file) {
    const res = await api.menu.uploadImage(file)
    if (!res.ok) {
      throw new Error(res.error || 'Gagal mengunggah file gambar ke server backend.')
    }
    return res.data.url
  }

  // Kategori menu (daftar publik; ubah khusus admin)
  const categories = ref([]) // [{ id, name }]

  const categoryNames = computed(() => {
    if (categories.value.length > 0) return categories.value.map((c) => c.name)
    // Fallback: kategori unik dari menu (bila API belum termuat/gagal).
    const seen = []
    for (const m of menuItems.value) {
      if (m.category && !seen.includes(m.category)) seen.push(m.category)
    }
    return seen
  })

  async function fetchCategories() {
    const res = await api.categories.getAll()
    if (res.ok && Array.isArray(res.data)) {
      categories.value = res.data.map((c) => ({ id: c.id, name: c.name }))
    }
    return res
  }

  async function addCategory(name) {
    const res = await api.categories.create(name)
    if (res.ok && res.data) {
      categories.value.push({ id: res.data.id, name: res.data.name })
      broadcastChange('MENU_UPDATED', {})
    }
    return res
  }

  async function renameCategory(id, name) {
    const res = await api.categories.update(id, name)
    if (res.ok && res.data) {
      const idx = categories.value.findIndex((c) => c.id === id)
      if (idx !== -1) categories.value[idx].name = res.data.name
      // Teks kategori pada menu ikut berubah di server: sinkronkan lokal.
      await fetchMenuFromAPI()
      broadcastChange('MENU_UPDATED', {})
    }
    return res
  }

  async function deleteCategory(id) {
    const res = await api.categories.remove(id)
    if (res.ok) {
      categories.value = categories.value.filter((c) => c.id !== id)
      broadcastChange('MENU_UPDATED', {})
    }
    return res
  }

  // Cart state
  const cart = ref([])

  if (typeof localStorage !== 'undefined') {
    const savedCart = localStorage.getItem('hayati_cart')
    if (savedCart) {
      try {
        cart.value = JSON.parse(savedCart).map((l) => ({
          ...l,
          variants: Array.isArray(l.variants) ? l.variants : [],
          key: l.key || cartLineKey(l.id, l.variants)
        }))
      } catch {
        cart.value = []
      }
    }
  }

  const persistCart = () => {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('hayati_cart', JSON.stringify(cart.value))
    }
  }

  function findCartLine(idOrKey) {
    return cart.value.find((i) => i.key === idOrKey || i.id === idOrKey)
  }

  function menuById(id) {
    return menuItems.value.find((m) => m.id === id)
  }

  // Total satu baris = max(0, harga satuan + ekstra/potongan varian) x jumlah.
  function lineTotal(line) {
    const menu = menuById(line.id)
    const extra = menu ? variantExtras(menu, line.variants, menuItems.value) : 0
    return Math.max(0, Number(line.price || 0) + extra) * Number(line.quantity || 0)
  }

  const cartCount = computed(() => cart.value.reduce((total, item) => total + item.quantity, 0))

  const subtotal = computed(() =>
    cart.value.reduce((total, item) => total + lineTotal(item), 0)
  )

  // Mode Pengujian: Biaya kemasan dan PB1 dibebaskan sehingga harga murni akumulasi item.
  // Verifikasi akhir tetap dihitung server dari harga menu di database.
  const ecoPackagingFee = computed(() => 0)
  const tax = computed(() => 0)
  const grandTotal = computed(() => subtotal.value)

  function cartUsedDemands() {
    const used = new Map()
    for (const line of cart.value) {
      const qty = Number(line.quantity || 0)
      if (qty <= 0) continue
      used.set(line.id, (used.get(line.id) || 0) + qty)
      const m = menuById(line.id)
      if (m?.is_bundle && m.bundle_items) {
        for (const comp of parseBundleItems(m.bundle_items)) {
          used.set(comp.id, (used.get(comp.id) || 0) + comp.quantity * qty)
        }
      }
    }
    return used
  }

  function canAddToCart(item) {
    if (!item || item.is_available === false) return false
    const target = menuById(item.id) || item
    if (target.is_available === false) return false
    const used = cartUsedDemands()
    if (target.stock !== null && target.stock !== undefined) {
      if ((used.get(target.id) || 0) + 1 > Number(target.stock)) return false
    }
    if (target.is_bundle && target.bundle_items) {
      for (const comp of parseBundleItems(target.bundle_items)) {
        const cm = menuById(comp.id)
        if (!cm || cm.is_available === false) return false
        if (cm.stock !== null && cm.stock !== undefined) {
          if ((used.get(cm.id) || 0) + comp.quantity > Number(cm.stock)) return false
        }
      }
    }
    return true
  }

  function addToCart(item, notes = '', variants = []) {
    if (!canAddToCart(item)) {
      return false
    }
    const picked = [...(variants || [])].map((v) => String(v)).sort()
    const key = cartLineKey(item.id, picked)
    const existingIndex = cart.value.findIndex((i) => i.key === key)
    if (existingIndex > -1) {
      cart.value[existingIndex].quantity += 1
      if (notes) {
        cart.value[existingIndex].notes = notes
      }
    } else {
      cart.value.push({
        key,
        id: item.id,
        name: item.name,
        price: item.price,
        image: item.image,
        category: item.category,
        calories: item.calories,
        dietInfo: item.dietInfo,
        quantity: 1,
        notes: notes || '',
        variants: picked
      })
    }
    persistCart()
    return true
  }

  function updateQuantity(idOrKey, change) {
    const item = findCartLine(idOrKey)
    if (!item) return false
    if (change > 0) {
      const menu = menuById(item.id) || item
      if (!canAddToCart(menu)) return false
    }

    const newQty = item.quantity + change
    if (newQty <= 0) {
      removeFromCart(idOrKey)
    } else {
      item.quantity = newQty
      persistCart()
    }
    return true
  }

  function updateItemNotes(idOrKey, notes) {
    const item = findCartLine(idOrKey)
    if (item) {
      item.notes = notes
      persistCart()
    }
  }

  function removeFromCart(idOrKey) {
    if (cart.value.some((i) => i.key === idOrKey)) {
      cart.value = cart.value.filter((i) => i.key !== idOrKey)
    } else {
      // Baris lama tanpa key (localStorage lawas): hapus per id.
      cart.value = cart.value.filter((i) => i.id !== idOrKey)
    }
    persistCart()
  }

  function clearCart() {
    cart.value = []
    persistCart()
  }

  // Order & History — 100% Single Source of Truth langsung dari backend FastAPI
  const currentOrder = ref(null)
  const orderHistory = ref([])

  // Identitas pelanggan: TANPA akun & tanpa token. Hanya nama + nomor WhatsApp,
  // disimpan lokal agar form checkout tidak diisi ulang. Status pesanan dibaca
  // lewat kode transaksi, bukan lewat login.
  const customer = ref({ name: '', phone: '' })

  if (typeof localStorage !== 'undefined') {
    customer.value = {
      name: localStorage.getItem('sikopi_cust_name') || '',
      phone: localStorage.getItem('sikopi_cust_phone') || ''
    }
  }

  function setCustomer({ name, phone }) {
    customer.value = {
      name: (name || '').trim(),
      phone: (phone || '').trim()
    }
    if (typeof localStorage !== 'undefined') {
      if (customer.value.name) localStorage.setItem('sikopi_cust_name', customer.value.name)
      else localStorage.removeItem('sikopi_cust_name')
      if (customer.value.phone) localStorage.setItem('sikopi_cust_phone', customer.value.phone)
      else localStorage.removeItem('sikopi_cust_phone')
    }
  }

  // Kode transaksi dibuat di client agar nama file bukti bayar sudah terikat ke
  // pesanan sejak sebelum order dikirim. Backend memvalidasi format & keunikan.
  const orderCode = ref('')
  function ensureOrderCode() {
    if (!orderCode.value) orderCode.value = generateOrderCode()
    return orderCode.value
  }

  /** Kompres + unggah bukti pembayaran. Return URL dari backend. */
  async function uploadPaymentProof(file) {
    const code = ensureOrderCode()
    const compressed = await compressImage(file)
    const res = await api.uploads.proof(code, compressed)
    if (!res.ok) {
      throw new Error(res.error || 'Gagal mengunggah bukti pembayaran.')
    }
    return res.data.url
  }

  // Dynamic Branding (Icon, Name & Font)
  const defaultBrandIcon = 'coffee'
  const defaultBrandName = 'SIKopi'
  const defaultBrandFont = 'default'

  const brandIcon = ref(defaultBrandIcon)
  const brandName = ref(defaultBrandName)
  const brandFont = ref(defaultBrandFont)
  const adminWhatsapp = ref('')

  const brandFontFamily = computed(() => {
    const f = brandFont.value
    if (!f || f === 'default' || f === 'permanent-marker') {
      return "var(--font-display, 'Permanent Marker', cursive, sans-serif)"
    }
    if (f === 'bebas-neue') return "'Bebas Neue', sans-serif"
    if (f === 'space-mono') return "var(--font-mono, 'Space Mono', monospace)"
    if (f === 'jakarta-sans') return "var(--font-family, 'Plus Jakarta Sans', sans-serif)"
    if (f === 'fredoka') return "'Fredoka', sans-serif"
    return f
  })

  // Satu-satunya mode operasional yang aktif (saling eksklusif).
  // Customer tidak memilih mode — channel pesanan selalu mengikuti ini.
  const activeMode = ref('pos')
  const activeBatch = ref(null)
  const orderingPaused = ref(false)
  const pauseMessage = ref('')
  const pickupLocation = ref('')

  const isPreorder = computed(() => activeMode.value === 'preorder')
  const isPreorderOpen = computed(() => isPreorder.value && !!activeBatch.value)

  // Status gateway WhatsApp (khusus panel admin).
  const waConnected = ref(false)
  const waReachable = ref(false)
  const waQr = ref(null)

  if (typeof localStorage !== 'undefined') {
    const savedIcon = localStorage.getItem('sikopi_brand_icon')
    if (savedIcon) {
      brandIcon.value = savedIcon
      updateBrowserFavicon(savedIcon)
    } else {
      updateBrowserFavicon(defaultBrandIcon)
    }
    const savedName = localStorage.getItem('sikopi_brand_name')
    if (savedName) brandName.value = savedName
    const savedFont = localStorage.getItem('sikopi_brand_font')
    if (savedFont) brandFont.value = savedFont
  } else {
    updateBrowserFavicon(defaultBrandIcon)
  }

  // Cross-Tab BroadcastChannel
  let syncChannel = null
  if (typeof window !== 'undefined' && typeof window.BroadcastChannel !== 'undefined') {
    try {
      syncChannel = new window.BroadcastChannel('sikopi_realtime_sync')
      syncChannel.onmessage = (event) => {
        const { type, payload } = event.data || {}
        if (type === 'ORDER_CREATED') {
          refreshOrdersFromDB()
        }
        if (type === 'MENU_UPDATED') {
          fetchMenuFromAPI()
        }
        if (type === 'BRANDING_UPDATED' && payload) {
          if (payload.brand_icon) {
            brandIcon.value = payload.brand_icon
            updateBrowserFavicon(payload.brand_icon)
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('sikopi_brand_icon', payload.brand_icon)
            }
          }
          if (payload.brand_name) {
            brandName.value = payload.brand_name
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('sikopi_brand_name', payload.brand_name)
            }
          }
          if (payload.brand_font) {
            brandFont.value = payload.brand_font
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem('sikopi_brand_font', payload.brand_font)
            }
          }
        }
        if (type === 'MODE_UPDATED' || type === 'PAUSE_UPDATED') {
          fetchPublicSettings()
        }
        if (type === 'ORDER_STATUS_UPDATED' && payload?.orderId) {
          const patch = (ord) => {
            if (payload.orderStatus) ord.orderStatus = payload.orderStatus
            if (payload.payment) ord.payment = { ...ord.payment, ...payload.payment }
          }
          const listed = orderHistory.value.find((o) => o.orderId === payload.orderId)
          if (listed) patch(listed)
          if (currentOrder.value && currentOrder.value.orderId === payload.orderId) {
            patch(currentOrder.value)
          }
        }
      }
    } catch {
      syncChannel = null
    }
  }

  function broadcastChange(type, payload) {
    if (syncChannel) {
      try {
        syncChannel.postMessage({ type, payload })
      } catch {
        // ignore
      }
    }
  }

  function broadcastOrderStatusUpdate(orderId, patchData = {}) {
    broadcastChange('ORDER_STATUS_UPDATED', { orderId, ...patchData })
  }

  /**
   * Satu panggilan mengambil branding + mode + batch aktif + nomor WA admin.
   * Dipakai halaman pelanggan (baca) dan dipanggil ulang setelah admin mengubah
   * mode lewat tab lain.
   */
  async function fetchPublicSettings() {
    const res = await api.settings.getPublic()
    if (!res.ok || !res.data) return res
    const d = res.data
    if (d.brand_icon) {
      brandIcon.value = d.brand_icon
      updateBrowserFavicon(d.brand_icon)
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('sikopi_brand_icon', d.brand_icon)
      }
    }
    if (d.brand_name) {
      brandName.value = d.brand_name
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('sikopi_brand_name', d.brand_name)
      }
    }
    if (d.brand_font) {
      brandFont.value = d.brand_font
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('sikopi_brand_font', d.brand_font)
      }
    }
    adminWhatsapp.value = d.admin_whatsapp || ''
    pickupLocation.value = d.pickup_location || ''
    if (d.mode === 'preorder' || d.mode === 'pos') {
      activeMode.value = d.mode
    } else {
      // Kompatibilitas respons lama {pos, preorder}: salah satu
      if (d.preorder === true && d.pos !== true) activeMode.value = 'preorder'
      else activeMode.value = 'pos'
    }
    activeBatch.value = d.batch || null
    orderingPaused.value = !!d.paused
    pauseMessage.value = d.pause_message || ''
    return res
  }

  async function switchMode(mode) {
    const res = await api.preorder.switchMode(mode)
    if (res.ok && res.data?.mode) {
      activeMode.value = res.data.mode
      activeBatch.value = res.data.batch || null
      orderingPaused.value = !!res.data.paused
      pauseMessage.value = res.data.pause_message || ''
      broadcastChange('MODE_UPDATED', { mode: activeMode.value })
    }
    return res
  }

  async function setOrderingPause(paused, message = null) {
    const res = await api.preorder.setPause(paused, message)
    if (res.ok && res.data) {
      orderingPaused.value = !!res.data.paused
      pauseMessage.value = res.data.pause_message || ''
      broadcastChange('PAUSE_UPDATED', { paused: orderingPaused.value })
    }
    return res
  }

  async function updatePickupLocation(loc) {
    const res = await api.settings.updatePickupLocation(loc)
    if (res.ok && res.data) {
      pickupLocation.value = res.data.pickup_location || ''
      broadcastChange('MODE_UPDATED', { pickup_location: pickupLocation.value })
    }
    return res
  }

  async function fetchWaStatus() {
    const res = await api.wa.getStatus()
    if (res.ok && res.data) {
      waConnected.value = !!res.data.connected
      waReachable.value = res.data.reachable !== false
      waQr.value = res.data.qr || null
    } else {
      waConnected.value = false
      waReachable.value = false
      waQr.value = null
    }
    return res
  }

  async function updateBrandingSettings({ icon, name, font } = {}) {
    const newIcon = icon !== undefined ? icon : brandIcon.value
    const newName = name !== undefined ? name : brandName.value
    const newFont = font !== undefined ? font : brandFont.value

    brandIcon.value = newIcon
    brandName.value = newName
    brandFont.value = newFont
    updateBrowserFavicon(newIcon)

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('sikopi_brand_icon', newIcon)
      localStorage.setItem('sikopi_brand_name', newName)
      localStorage.setItem('sikopi_brand_font', newFont)
    }

    broadcastChange('BRANDING_UPDATED', { brand_icon: newIcon, brand_name: newName, brand_font: newFont })

    try {
      const res = await api.settings.updateBranding({
        brand_icon: newIcon,
        brand_name: newName,
        brand_font: newFont
      })
      return res
    } catch (err) {
      return { ok: false, error: err.message }
    }
  }

  async function resetBrandingToDefault() {
    return await updateBrandingSettings({ icon: defaultBrandIcon, name: defaultBrandName, font: defaultBrandFont })
  }

  /**
   * Catat pesanan. Channel selalu mengikuti mode aktif global (customer tidak
   * memilih). Server adalah sumber kebenaran: harga, total, kode transaksi,
   * dan penomoran ulang dikirim balik dari backend sehingga struk digital selalu
   * cocok dengan yang tercatat. Setelah tercatat, server otomatis mengirim
   * notifikasi WhatsApp ke nomor customer.
   * @param {object} customerData { name, phone, specialRequest }
   * @param {object} payment { method: 'transfer'|'cash', batchId, paymentProof }
   * @returns {Promise<string>} kode transaksi
   */
  async function placeOrder(customerData, payment) {
    const payload = {
      orderId: ensureOrderCode(),
      channel: activeMode.value,
      batchId: payment.batchId ?? activeBatch.value?.id ?? null,
      paymentProof: payment.paymentProof || null,
      customer: {
        name: (customerData?.name || customer.value.name || '').trim(),
        phone: (customerData?.phone || customer.value.phone || '').trim(),
        specialRequest: customerData?.specialRequest || '-'
      },
      payment: {
        method: payment.method || 'transfer',
        label: payment.method === 'cash' ? 'Bayar di Kasir (Tunai / EDC)' : 'Transfer QRIS + Bukti'
      },
      items: cart.value.map((item) => ({
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
        notes: item.notes || '',
        variants: item.variants || []
      }))
      // breakdown sengaja tidak dikirim: server menghitung total dari harga menu.
    }

    const res = await api.orders.create(payload)
    if (!res.ok || !res.data) throw new Error(res.error || 'Gagal menyimpan pesanan ke server.')

    const saved = res.data
    currentOrder.value = saved
    orderHistory.value = [saved, ...orderHistory.value.filter((o) => o.orderId !== saved.orderId)]

    // Sesi customer langsung hilang setelah pesanan tercatat: nama + nomor WA
    // tidak disimpan (localStorage ikut terhapus via setCustomer).
    setCustomer({ name: '', phone: '' })

    broadcastChange('ORDER_CREATED', { orderId: saved.orderId })
    orderCode.value = ''
    clearCart()

    return saved.orderId
  }

  function getOrderById(id) {
    if (currentOrder.value && currentOrder.value.orderId === id) {
      return currentOrder.value
    }
    return orderHistory.value.find((o) => o.orderId === id) || null
  }

  async function refreshOrdersFromDB() {
    const apiRes = await api.orders.getAll()
    if (apiRes.ok && Array.isArray(apiRes.data)) {
      orderHistory.value = apiRes.data
    }
    return apiRes
  }

  function handleIncomingOrder(newOrder) {
    if (!newOrder || !newOrder.orderId) return false
    const idx = orderHistory.value.findIndex((o) => o.orderId === newOrder.orderId)
    if (idx === -1) {
      orderHistory.value.unshift(newOrder)
      return true
    }
    orderHistory.value[idx] = newOrder
    return false
  }

  // Initial loads on store setup
  fetchMenuFromAPI()
  fetchPublicSettings()

  return {
    brandIcon,
    brandName,
    brandFont,
    brandFontFamily,
    adminWhatsapp,
    updateBrandingSettings,
    resetBrandingToDefault,
    updateBrowserFavicon,
    menuItems,
    handleIncomingOrder,
    cart,
    cartCount,
    subtotal,
    ecoPackagingFee,
    tax,
    grandTotal,
    currentOrder,
    orderHistory,
    customer,
    setCustomer,
    orderCode,
    ensureOrderCode,
    generateOrderCode,
    uploadPaymentProof,
    activeMode,
    isPreorder,
    activeBatch,
    isPreorderOpen,
    orderingPaused,
    pauseMessage,
    pickupLocation,
    fetchPublicSettings,
    switchMode,
    setOrderingPause,
    updatePickupLocation,
    waConnected,
    waReachable,
    waQr,
    fetchWaStatus,
    refreshOrdersFromDB,
    fetchMenuFromAPI,
    toggleMenuAvailability,
    addMenuItem,
    updateMenuItem,
    deleteMenuItem,
    uploadMenuImage,
    categories,
    categoryNames,
    fetchCategories,
    addCategory,
    renameCategory,
    deleteCategory,
    addToCart,
    canAddToCart,
    updateQuantity,
    updateItemNotes,
    removeFromCart,
    clearCart,
    lineTotal,
    placeOrder,
    getOrderById,
    broadcastOrderStatusUpdate
  }
})