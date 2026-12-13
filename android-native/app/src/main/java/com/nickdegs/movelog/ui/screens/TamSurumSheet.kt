package com.nickdegs.movelog.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AllInclusive
import androidx.compose.material.icons.filled.CardGiftcard
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.Verified
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.nickdegs.movelog.AppNav
import com.nickdegs.movelog.data.Store
import com.nickdegs.movelog.ui.L
import com.nickdegs.movelog.ui.theme.Brand
import kotlinx.coroutines.launch

private val Ikincil = Color(0xFF9AA4B2)
private val Panel = Color(0xFF1A2130)

/**
 * 13.12.2026 — Move Log Tam Sürüm satın alma ekranı (iOS TamSurum.swift → TamSurumSheet eşi).
 * Ürün kartının fiyatı Play'den gelir (ProductDetails.oneTimePurchaseOfferDetails.formattedPrice) — sabit fiyat YOK.
 * hediyeBitti: video üretmeye çalışırken açıldı (GenerateSheet kapısı).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TamSurumSheet(store: Store, hediyeBitti: Boolean = false, onClose: () -> Unit) {
    val tam = store.tam
    val ctx = LocalContext.current
    val uri = LocalUriHandler.current
    val scope = rememberCoroutineScope()
    var geriYukleniyor by remember { mutableStateOf(false) }
    var bulunamadi by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        tam.hata = null
        if (tam.urun == null) tam.urunGetir()
        if (!hediyeBitti) store.loadProfile()   // GenerateSheet kapısı profili zaten tazeledi
    }

    ModalBottomSheet(onDismissRequest = onClose, containerColor = Brand.card,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.padding(horizontal = 20.dp).padding(bottom = 28.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("🏍️", fontSize = 34.sp)
                Spacer(Modifier.width(10.dp))
                Column {
                    Text(L("Move Log Tam Sürüm", "Move Log Full Version"), color = Color.White,
                        fontSize = 24.sp, fontWeight = FontWeight.Bold)
                    Text(L("Tek seferlik · abonelik yok", "One-time · no subscription"), color = Brand.accent, fontSize = 14.sp)
                }
            }

            // "Kullandın" yalnız gerçekten video yapmış ve hakkı bitmiş kullanıcıya (iOS 1.77 ile aynı)
            if (!tam.tam && tam.kullanilan > 0 && tam.kalanHediye == 0) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.CardGiftcard, null, tint = Brand.accent, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(L("Hediye videolarını kullandın", "You've used your free videos"),
                        color = Brand.accent, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                }
            }
            if (!tam.tam && tam.kalanHediye > 0) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.CardGiftcard, null, tint = Brand.accent, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(L("Hediye videon var", "You have free videos"), color = Brand.accent,
                        fontWeight = FontWeight.SemiBold, fontSize = 16.sp, modifier = Modifier.weight(1f))
                    Text("${tam.kalanHediye}", color = Color.White, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.clip(RoundedCornerShape(50)).background(Brand.gradient)
                            .padding(horizontal = 12.dp, vertical = 4.dp))
                }
            }
            Text(L("Arkadaşını ekle: her arkadaşın 1 video hediye (en fazla 3). Ya da bir kez al, sınırsız video hep senin.",
                   "Add friends: each friend gives you 1 free video (up to 3). Or buy once and make unlimited videos forever."),
                color = Ikincil, fontSize = 13.sp)

            if (!tam.tam) {
                // Arkadaş ekle → hediye video (onaylı arkadaş başına 1, en fazla 3). Sosyal sekmesine götürür.
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Panel)
                    .clickable { onClose(); AppNav.route = "friends" }.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.PersonAdd, null, tint = Brand.accent, modifier = Modifier.width(26.dp))
                        Spacer(Modifier.width(12.dp))
                        Text(L("Arkadaş ekle, video kazan", "Add friends, earn videos"), color = Color.White,
                            fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                        Icon(Icons.Filled.ChevronRight, null, tint = Ikincil)
                    }
                    Text(L("Arkadaşın isteği kabul edince hediye videon tanımlanır.",
                           "Your free video is added when your friend accepts the request."),
                        color = Ikincil, fontSize = 12.sp)
                }
            }

            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Panel).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Ozellik(Icons.Filled.AllInclusive, L("Sınırsız rota videosu", "Unlimited route videos"))
                Ozellik(Icons.Filled.Groups, L("Arkadaş ve kulüple ortak sürüş videoları", "Joint ride videos with friends and clubs"))
                Ozellik(Icons.Filled.PhoneAndroid, L("Hepsi telefonunda üretilir", "Everything is made on your phone"))
                Ozellik(Icons.Filled.Verified, L("Bir kez al, hep senin", "Buy once, yours forever"))
            }

            if (tam.tam) {
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Panel).padding(vertical = 14.dp, horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                    Icon(Icons.Filled.Verified, null, tint = Brand.accent, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(if (tam.satinAlmaVar) L("Tam sürüm aktif — teşekkürler! 🧡", "Full version is active — thank you! 🧡")
                         else L("Erken kullanıcısın — her şey sana ücretsiz 🧡", "You're an early rider — everything is free for you 🧡"),
                        color = Brand.accent, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, textAlign = TextAlign.Center)
                }
            }

            if (!tam.satinAlmaVar) {
                if (tam.baskaHesap) {
                    Text(L("Bu satın alma başka bir Move Log hesabına bağlı.", "This purchase is linked to another Move Log account."),
                        color = Color(0xFFFF6B6B), fontSize = 13.sp)
                }
                if (tam.odemeBekliyor) {
                    Text(L("Ödeme bekleniyor. Tamamlanınca tam sürüm açılır.", "Payment pending. The full version unlocks once it completes."),
                        color = Ikincil, fontSize = 13.sp)
                }
                val u = tam.urun
                when {
                    u != null -> {
                        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Panel).padding(16.dp),
                            verticalAlignment = Alignment.CenterVertically) {
                            Text("🏍️", fontSize = 30.sp)
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(L("Tam Sürüm", "Full Version"), color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                                Text(L("Sınırsız video, tek seferlik", "Unlimited videos, one-time"), color = Ikincil, fontSize = 12.sp)
                            }
                            Text(u.oneTimePurchaseOfferDetails?.formattedPrice ?: "", color = Color.White,
                                fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        }
                        Button(
                            onClick = {
                                val act = ctx as? android.app.Activity
                                if (act != null) tam.satinAl(act)
                            },
                            enabled = !tam.odemeBekliyor,
                            colors = ButtonDefaults.buttonColors(containerColor = Brand.accent),
                            modifier = Modifier.fillMaxWidth().height(50.dp)
                        ) { Text(L("Satın al", "Buy"), fontWeight = FontWeight.SemiBold) }
                    }
                    tam.urunYukleniyor -> {
                        Box(Modifier.fillMaxWidth().padding(vertical = 12.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = Brand.accent)
                        }
                    }
                    else -> {
                        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(L("Şu an mağazaya ulaşılamıyor, biraz sonra tekrar dene.", "Can't reach the store right now, try again later."),
                                color = Ikincil, fontSize = 13.sp, textAlign = TextAlign.Center)
                            OutlinedButton(onClick = { tam.urunGetir() }) { Text(L("Yeniden dene", "Retry")) }
                        }
                    }
                }
                tam.hata?.let { Text(it, color = Color(0xFFFF6B6B), fontSize = 13.sp) }

                TextButton(
                    onClick = {
                        geriYukleniyor = true; bulunamadi = false
                        scope.launch {
                            val ok = tam.geriYukle()
                            if (ok) store.loadProfile()
                            geriYukleniyor = false
                            bulunamadi = !ok && !tam.baskaHesap
                        }
                    },
                    enabled = !geriYukleniyor,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (geriYukleniyor) {
                        CircularProgressIndicator(Modifier.size(16.dp), color = Brand.accent, strokeWidth = 2.dp)
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(L("Satın alımları geri yükle", "Restore purchases"), fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                }
                if (bulunamadi) {
                    Text(L("Bu Google hesabında satın alım bulunamadı.", "No purchase found on this Google account."),
                        color = Ikincil, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
                }
            }

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                TextButton(onClick = { runCatching { uri.openUri("https://realvirtuality.app/movelog/privacy.html") } }) {
                    Text(L("Gizlilik Politikası", "Privacy Policy"), fontSize = 13.sp)
                }
                TextButton(onClick = { runCatching { uri.openUri("https://realvirtuality.app/movelog/terms.html") } }) {
                    Text(L("Kullanım Şartları", "Terms of Use"), fontSize = 13.sp)
                }
            }
            TextButton(onClick = onClose, modifier = Modifier.fillMaxWidth()) {
                Text(L("Kapat", "Close"), color = Ikincil, fontSize = 13.sp)
            }
        }
    }
}

@Composable
private fun Ozellik(ikon: ImageVector, metin: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(ikon, null, tint = Brand.accent, modifier = Modifier.width(26.dp))
        Spacer(Modifier.width(12.dp))
        Text(metin, color = Color.White, fontSize = 15.sp, fontWeight = FontWeight.Medium)
    }
}
