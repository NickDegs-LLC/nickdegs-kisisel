package com.nickdegs.movelog.data

import android.app.Activity
import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.android.billingclient.api.*
import com.nickdegs.movelog.ui.L
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import kotlin.coroutines.resume

// 13.12.2026 MOVE LOG TAM SÜRÜM — Android eşi (iOS ios-native/Sources/TamSurum.swift).
// "Uygulama ücretsiz, hediye video hakkı kadar video; sonrası tek seferlik Tam Sürüm." Abonelik YOK.
// Ürün: Google Play INAPP, KALICI (non-consumable) `tam_surum` — TÜKETİLMEZ, yalnız acknowledge edilir.
//
// Kimler tam:
//   · Play'den `tam_surum` almış (queryPurchasesAsync → PURCHASED) — sunucu 409 (başka hesaba bağlı) demediyse
//   · ESKİ KULLANICI: hesap ücretsize geçişten ÖNCE açılmış → /api/profile `created_at` < `ucretsiz_kesim`.
//     Kesim null ise (uygulama hâlâ ücretli) herkes eski sayılır, kalıcı yazılmaz (iOS ile aynı).
//     Bir kez eski = hep eski (nd_tam_eski).
//   · /api/profile `admin: true`
//   · /api/profile `tam_surum: true` (sunucu, Play satın alması doğrulanmış hesap; yedek kaynak)
// Tam değilse: hediye video hakkı kadar video. Kullanılan = max(sunucu `video_sayac`, cihaz sayacı).
// Kilit YALNIZ video üretimini kapsar (tek kapı: GenerateSheet). Sürüş kaydı, rotalar, kartlar hep açık.
const val TAM_URUN = "tam_surum"

class TamSurum(
    context: Context,
    private val scope: CoroutineScope,
    /** POST /api/tamsurum/google {"token"} → (HTTP kodu, gövde). Ağ hatasında kod 0. */
    private val sunucuyaBildir: suspend (String) -> Pair<Int, String>,
    /** Oturumdaki Move Log hesabı (boşsa sunucuya bildirim ertelenir) */
    private val hesap: () -> String,
) {
    private val prefs = context.getSharedPreferences("movelog", Context.MODE_PRIVATE)

    var satinAlindi by mutableStateOf(prefs.getBoolean("nd_tam", false))
        private set
    var eskiKullanici by mutableStateOf(prefs.getBoolean("nd_tam_eski", false))
        private set
    /** Kesim null (uygulama hâlâ ücretli) → herkes eski; kalıcı yazılmaz */
    private var kesimYokEski by mutableStateOf(false)
    var admin by mutableStateOf(false)
        private set
    /** Sunucu bu hesapta doğrulanmış Play satın alması görüyor (/api/profile tam_surum) */
    var sunucuTam by mutableStateOf(false)
        private set
    var sunucuSayac by mutableStateOf(0)
        private set
    var yerelSayac by mutableStateOf(prefs.getInt("nd_video_sayac", 0))
        private set
    /** Toplam hediye video hakkı; profil gelmeden son bilinen değer, o da yoksa 0 (hak VERME) */
    var hediyeHak by mutableStateOf(prefs.getInt("nd_hediye_hak", 0))
        private set
    var arkadasSinir by mutableStateOf(3)
        private set

    // ---- Mağaza durumu (TamSurumSheet) ----
    var urun by mutableStateOf<ProductDetails?>(null)
        private set
    var urunYukleniyor by mutableStateOf(true)
        private set
    /** PENDING satın alma (ör. nakit/erteli ödeme) — tamamlanınca açılır */
    var odemeBekliyor by mutableStateOf(false)
        private set
    /** Play sahipliği var ama sunucu 409: satın alma başka bir Move Log hesabına bağlı */
    var baskaHesap by mutableStateOf(false)
        private set
    var hata by mutableStateOf<String?>(null)

    val tam: Boolean get() = satinAlindi || eskiKullanici || kesimYokEski || admin || sunucuTam
    /** "Tam sürüm aktif" (satın alma) mı, yoksa erken kullanıcı/admin mi */
    val satinAlmaVar: Boolean get() = satinAlindi || sunucuTam
    val kullanilan: Int get() = maxOf(sunucuSayac, yerelSayac)
    val kalanHediye: Int get() = maxOf(0, hediyeHak - kullanilan)
    /** Yeni video üretebilir mi (tek kapı: GenerateSheet) */
    val uretebilir: Boolean get() = tam || kalanHediye > 0

    private val dinleyici = PurchasesUpdatedListener { r, liste ->
        when (r.responseCode) {
            BillingClient.BillingResponseCode.OK -> liste?.forEach { isle(it) }
            BillingClient.BillingResponseCode.USER_CANCELED -> {}
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> yenile()
            else -> hata = L("Satın alma tamamlanamadı.", "The purchase couldn't be completed.")
        }
    }
    private val client = BillingClient.newBuilder(context.applicationContext)
        .setListener(dinleyici)
        .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
        .build()
    @Volatile private var hazir = false
    @Volatile private var baglaniyor = false   // aynı anda ikinci startConnection çağrılmasın
    private val bekleyenIsler = mutableListOf<() -> Unit>()

    init { baglan() }

    private fun baglan(sonra: (() -> Unit)? = null) {
        if (sonra != null) synchronized(bekleyenIsler) { bekleyenIsler.add(sonra) }
        if (hazir) { calistirBekleyenler(); return }
        if (baglaniyor) return
        baglaniyor = true
        try {
            client.startConnection(object : BillingClientStateListener {
                override fun onBillingSetupFinished(r: BillingResult) {
                    baglaniyor = false
                    if (r.responseCode == BillingClient.BillingResponseCode.OK) {
                        hazir = true
                        urunGetir(); yenile()
                        calistirBekleyenler()
                    } else {
                        urunYukleniyor = false
                        synchronized(bekleyenIsler) { bekleyenIsler.clear() }
                    }
                }
                override fun onBillingServiceDisconnected() { hazir = false; baglaniyor = false }
            })
        } catch (e: Exception) { baglaniyor = false; urunYukleniyor = false }
    }

    private fun calistirBekleyenler() {
        val isler = synchronized(bekleyenIsler) { bekleyenIsler.toList().also { bekleyenIsler.clear() } }
        isler.forEach { it() }
    }

    /** Ürün kartı için fiyat bilgisini Play'den çek (fiyat ASLA sabit yazılmaz). */
    fun urunGetir() {
        if (!hazir) { urunYukleniyor = true; baglan(); return }
        urunYukleniyor = true
        val p = QueryProductDetailsParams.newBuilder().setProductList(listOf(
            QueryProductDetailsParams.Product.newBuilder().setProductId(TAM_URUN)
                .setProductType(BillingClient.ProductType.INAPP).build()
        )).build()
        // Billing 8: 2. parametre QueryProductDetailsResult — ürünler productDetailsList içinde
        client.queryProductDetailsAsync(p) { _, res ->
            urun = res.productDetailsList.firstOrNull { it.productId == TAM_URUN }
            urunYukleniyor = false
        }
    }

    /** Sahipliği Play'den yeniden oku (açılış, profil tazelenmesi, satın alma sonrası). */
    fun yenile() {
        if (!hazir) { baglan(); return }
        client.queryPurchasesAsync(QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.INAPP).build()) { r, liste -> sahiplikIsle(r, liste) }
    }

    /** "Satın alımları geri yükle": sorgu bitince true = tam sürüm bulundu. */
    suspend fun geriYukle(): Boolean {
        // Bağlantı kurulamazsa bekleyen iş hiç çalışmaz → sonsuza dek beklememek için zaman aşımı
        val bulundu = withTimeoutOrNull(20_000) {
            suspendCancellableCoroutine<Boolean> { cont ->
                val sor = {
                    client.queryPurchasesAsync(QueryPurchasesParams.newBuilder()
                        .setProductType(BillingClient.ProductType.INAPP).build()) { r, liste ->
                        sahiplikIsle(r, liste)
                        val var_ = r.responseCode == BillingClient.BillingResponseCode.OK && liste.any {
                            TAM_URUN in it.products && it.purchaseState == Purchase.PurchaseState.PURCHASED
                        }
                        if (cont.isActive) cont.resume(var_)
                    }
                }
                if (hazir) sor() else baglan(sor)
            }
        } ?: false
        return bulundu && !baskaHesap
    }

    private fun sahiplikIsle(r: BillingResult, liste: List<Purchase>) {
        if (r.responseCode != BillingClient.BillingResponseCode.OK) return   // sorgu başarısız → durum değişmez
        val bizim = liste.filter { TAM_URUN in it.products }
        if (bizim.none { it.purchaseState == Purchase.PurchaseState.PURCHASED }) {
            // Play'de sahiplik yok (iade/iptal ya da hiç alınmamış) — iOS currentEntitlements ile aynı
            satinAlindi = false; prefs.edit().putBoolean("nd_tam", false).apply()
            baskaHesap = false
        }
        odemeBekliyor = bizim.any { it.purchaseState == Purchase.PurchaseState.PENDING } &&
            bizim.none { it.purchaseState == Purchase.PurchaseState.PURCHASED }
        bizim.forEach { isle(it) }
    }

    private fun isle(p: Purchase) {
        if (TAM_URUN !in p.products) return
        when (p.purchaseState) {
            Purchase.PurchaseState.PURCHASED -> {
                odemeBekliyor = false; hata = null
                // (a) KALICI ürün: consume YOK, yalnız acknowledge (3 gün içinde yapılmazsa Play iade eder)
                if (!p.isAcknowledged) {
                    client.acknowledgePurchase(AcknowledgePurchaseParams.newBuilder()
                        .setPurchaseToken(p.purchaseToken).build()) { _ -> }
                }
                // (b) yerel sahiplik — bu jeton daha önce sunucuda "başka hesap" (409) çıkmadıysa
                val baskaJeton = prefs.getString("nd_tam_baska", "") ?: ""
                if (baskaJeton == anahtar(p.purchaseToken)) {
                    baskaHesap = true   // bu hesapta 409 almıştı; tekrar sorma (başka hesapla girilirse anahtar değişir)
                    return
                }
                satinAlindi = true; prefs.edit().putBoolean("nd_tam", true).apply()
                // (c) sunucuya bildir (bu hesap+jeton için henüz onaylanmadıysa)
                val onayli = prefs.getString("nd_tam_onayli", "") ?: ""
                if (onayli != anahtar(p.purchaseToken)) {
                    prefs.edit().putString("nd_tam_bildir", p.purchaseToken).apply()   // bekleyen bildirim
                    bildir(p.purchaseToken)
                }
            }
            Purchase.PurchaseState.PENDING -> odemeBekliyor = true
            else -> {}
        }
    }

    private fun anahtar(token: String) = hesap() + ":" + token

    @Volatile private var bildiriliyor = false
    private fun bildir(token: String) {
        if (hesap().isEmpty() || bildiriliyor) return   // oturum yok → sonraki profil tazelenmesinde
        bildiriliyor = true
        scope.launch {
            try {
                val (kod, govde) = sunucuyaBildir(token)
                val o = runCatching { JSONObject(govde) }.getOrNull()
                when {
                    kod in 200..299 && (o?.optBoolean("ok", false) == true) -> {
                        sunucuTam = sunucuTam || o.optBoolean("tam_surum", false) || o.optBoolean("already", false)
                        baskaHesap = false
                        satinAlindi = true
                        prefs.edit().putBoolean("nd_tam", true)
                            .putString("nd_tam_onayli", anahtar(token))
                            .remove("nd_tam_bildir").remove("nd_tam_baska").apply()
                    }
                    kod == 409 -> {
                        // Play sahipliği var ama satın alma BAŞKA bir Move Log hesabına bağlı
                        baskaHesap = true
                        satinAlindi = false
                        prefs.edit().putBoolean("nd_tam", false)
                            .putString("nd_tam_baska", anahtar(token))
                            .remove("nd_tam_bildir").apply()
                    }
                    else -> {}   // ağ/sunucu hatası: yerel satın alma geçerli kalır, nd_tam_bildir durur → sonra tekrar
                }
            } finally { bildiriliyor = false }
        }
    }

    fun satinAl(activity: Activity) {
        val u = urun ?: run { urunGetir(); return }
        hata = null; baskaHesap = false
        val params = BillingFlowParams.newBuilder().setProductDetailsParamsList(listOf(
            BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(u).build()
        )).build()
        val r = client.launchBillingFlow(activity, params)
        when (r.responseCode) {
            BillingClient.BillingResponseCode.OK -> {}
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> yenile()
            else -> hata = L("Satın alma tamamlanamadı.", "The purchase couldn't be completed.")
        }
    }

    /** /api/profile alanları (Store.loadProfile / validate) */
    fun profil(o: JSONObject) {
        admin = o.optBoolean("admin", false)
        sunucuTam = o.optBoolean("tam_surum", false)
        sunucuSayac = if (o.has("video_sayac")) o.optInt("video_sayac", 0) else o.optInt("video_uretilen", 0)
        val hak = o.optInt("hediye_hak", 1)   // alan yoksa 1 (iOS: p.hediye_hak ?? 1)
        hediyeHak = hak
        arkadasSinir = o.optInt("arkadas_hediye_sinir", 3)
        val ed = prefs.edit().putInt("nd_hediye_hak", hak)
        // ESKİ KULLANICI: hesap açılışı (created_at) < ücretsize geçiş (ucretsiz_kesim), ikisi de epoch sn
        val kesim = if (o.isNull("ucretsiz_kesim")) null else o.optDouble("ucretsiz_kesim").takeIf { !it.isNaN() }
        if (kesim == null) {
            kesimYokEski = true   // uygulama hâlâ ücretli → herkes eski; kalıcı yazılmaz
        } else {
            kesimYokEski = false
            var acilis = if (o.isNull("created_at")) Double.NaN else o.optDouble("created_at")
            if (!acilis.isNaN() && acilis > 1e12) acilis /= 1000.0   // ms gelirse saniyeye çevir
            if (!eskiKullanici && !acilis.isNaN() && acilis > 0 && acilis < kesim) {
                eskiKullanici = true                                  // bir kez eski, hep eski
                ed.putBoolean("nd_tam_eski", true)
            }
        }
        ed.apply()
        // Bekleyen sunucu bildirimi ya da yeni hesapla giriş → sahipliği yeniden işle
        yenile()
    }

    /** Bir video başarıyla üretildi (hediye hakkından biri kullanıldı) */
    fun videoUretildi() {
        yerelSayac += 1
        prefs.edit().putInt("nd_video_sayac", yerelSayac).apply()
        sunucuSayac += 1
    }

    /** POST /api/video/uretildi cevabındaki kalıcı sayaç */
    fun sunucuSayacAyarla(n: Int) { sunucuSayac = maxOf(0, n) }

    /** Çıkış / hesap silme: hesaba bağlı sunucu durumunu sıfırla (Play sahipliği cihazda kalır) */
    fun hesapDegisti() {
        admin = false; sunucuTam = false; sunucuSayac = 0; baskaHesap = false
        eskiKullanici = false; kesimYokEski = false
        prefs.edit().remove("nd_tam_eski").apply()
    }

    fun kapat() { runCatching { client.endConnection() } }
}
