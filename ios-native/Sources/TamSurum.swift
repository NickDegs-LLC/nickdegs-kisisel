import SwiftUI
import StoreKit

// 23.11.2026 MOVE LOG TAM SÜRÜM (Barış): "Uygulama ücretsiz, ilk video hediye, sonrası tek seferlik 4,99 $."
// Abonelik YOK. Satın alma, doğrulama ve ürün kartı StoreKit 2'de (ProductView + currentEntitlements).
// (10.11'deki "ilk 3 sürüş" denemesinin — dal sunucu-tamsurum — sadeleştirilmiş hâli: sürüşler hep açık,
//  yalnız VİDEO ÜRETİMİ kilitli.)
//
// Kimler tam:
//   · ürünü alan (Transaction.currentEntitlements — StoreKit'in kendi imza doğrulaması)
//   · ESKİ KULLANICI: uygulamayı ücretsize geçişten ÖNCE indiren (ücretli 4,99 $ dönemi + ondan önceki
//     ücretsiz dönem). Ölçüt AppTransaction.originalPurchaseDate < sunucudaki `ucretsiz_kesim`.
//     Kesim henüz yoksa (uygulama hâlâ ücretli) üretimdeki herkes eski sayılır. Yalnız ÜRETİM ortamı —
//     sandbox/TestFlight/App Review satın alma ekranını görür.
//   · admin (sunucu profili) ve DEMO (ekran görüntüsü) modu
// Tam değilse: hediye video hakkı kadar video (30.11.2026, 1.77): sunucu `hediye_hak` = taban (0/1) +
// her ONAYLI arkadaş için 1 hediye video, en fazla 3 (`arkadas_hediye_sinir`). Kullanılan = max(sunucu
// `video_sayac`, cihaz sayacı). Hak bitince video üretim ekranı yerine satın alma ekranı açılır.
// Sürüş kaydı, rotalar, kartlar, videolarım hep açık.
@MainActor
final class TamSurum: ObservableObject {
    static let shared = TamSurum()
    static let urun = "com.nickdegs.kisisel.tamsurum"

    @Published private(set) var satinAlindi = UserDefaults.standard.bool(forKey: "nd_tam")
    @Published private(set) var eskiKullanici = UserDefaults.standard.bool(forKey: "nd_tam_eski")
    @Published private(set) var admin = false
    /// Sunucunun kalıcı sayacı (hesaba bağlı) + cihaz sayacı (bildirim kopsa da hediye fazladan kullanılmasın)
    @Published private(set) var sunucuSayac = 0
    @Published private(set) var yerelSayac: Int = TamSurum.yerelSayacOku()
    /// Toplam hediye video hakkı (sunucu); son bilinen değer cihazda saklanır, yoksa 0
    @Published private(set) var hediyeHak: Int = TamSurum.hediyeHakOku()
    /// Arkadaş başına hediye üst sınırı (sunucu, varsayılan 3)
    @Published private(set) var arkadasSinir = 3
    /// Uygulamanın ücretsize geçtiği an. nil = sunucu henüz bildirmedi / hâlâ ücretli.
    private var kesim: Double? = nil
    private var kesimBilindi = false

    var tam: Bool { satinAlindi || eskiKullanici || admin || AppEnv.demo }
    var kullanilan: Int { max(sunucuSayac, yerelSayac) }
    var kalanHediye: Int { max(0, hediyeHak - kullanilan) }
    var hediyeKullanildi: Bool { kullanilan > 0 }
    /// Yeni video üretebilir mi (tek kapı: GenerateSheet)
    var uretebilir: Bool { tam || kalanHediye > 0 }

    /// Cihaz sayacı; 1.76'daki "nd_ilk_video" bayrağı varsa en az 1 (göç)
    nonisolated private static func yerelSayacOku() -> Int {
        let d = UserDefaults.standard
        var n = d.integer(forKey: "nd_video_sayac")
        if d.bool(forKey: "nd_ilk_video") && n < 1 {
            n = 1
            d.set(n, forKey: "nd_video_sayac")
        }
        return n
    }
    nonisolated private static func hediyeHakOku() -> Int {
        let d = UserDefaults.standard
        return d.object(forKey: "nd_hediye_hak") != nil ? d.integer(forKey: "nd_hediye_hak") : 0   // profil gelmeden hak verme (ödeme ekranı profili tazeler)
    }

    private var basladi = false

    /// Açılışta bir kez: StoreKit güncellemelerini dinle (eski bağış işlemleri dahil bitir) + hakları yenile.
    func baslat() {
        guard !basladi else { return }
        basladi = true
        Task.detached {
            for await sonuc in Transaction.updates {
                if case .verified(let t) = sonuc { await t.finish() }
                await TamSurum.shared.yenile()
            }
        }
        Task { await yenile() }
    }

    /// Sunucu profilinden gelen alanlar (Store.profile() her çağrıldığında)
    func profil(_ p: Profile) {
        admin = p.admin ?? false
        sunucuSayac = p.video_sayac ?? p.video_uretilen ?? 0
        let hak = p.hediye_hak ?? 1
        hediyeHak = hak
        UserDefaults.standard.set(hak, forKey: "nd_hediye_hak")
        arkadasSinir = p.arkadas_hediye_sinir ?? 3
        kesim = p.ucretsiz_kesim
        kesimBilindi = true
        Task { await yenile() }
    }

    /// Bir video başarıyla üretildi (hediye hakkından biri kullanıldı)
    func videoUretildi() {
        yerelSayac += 1
        UserDefaults.standard.set(yerelSayac, forKey: "nd_video_sayac")
        sunucuSayac += 1
    }

    /// Hak durumunu StoreKit'ten yeniden oku.
    func yenile() async {
        var var_ = false
        for await sonuc in Transaction.currentEntitlements {
            if case .verified(let t) = sonuc, t.productID == Self.urun, t.revocationDate == nil { var_ = true }
        }
        satinAlindi = var_
        UserDefaults.standard.set(var_, forKey: "nd_tam")
        guard !eskiKullanici, kesimBilindi,
              let sonuc = try? await AppTransaction.shared, case .verified(let a) = sonuc,
              a.environment == .production else { return }
        if let k = kesim {
            if a.originalPurchaseDate.timeIntervalSince1970 < k {
                eskiKullanici = true                                   // bir kez eski, hep eski
                UserDefaults.standard.set(true, forKey: "nd_tam_eski")
            }
        } else {
            eskiKullanici = true   // kesim yok = uygulama hâlâ ücretli → indiren herkes ödemiş; kalıcı yazılmaz
        }
    }
}

/// Satın alma ekranı — ürün kartı ve satın alma akışı StoreKit'in kendi görünümü (ProductView).
struct TamSurumSheet: View {
    var hediyeBitti = false   // video üretmeye çalışırken açıldıysa üstte "hediye videon kullanıldı"
    @ObservedObject private var tam = TamSurum.shared
    @Environment(\.dismiss) var dismiss
    @State private var geriYukleniyor = false
    @State private var bulunamadi = false

    var body: some View {
        ZStack {
            AuroraBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 10) {
                        Text("🏍️").font(.system(size: 34))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L("Move Log Tam Sürüm","Move Log Full Version")).font(.title.bold())
                            Text(L("Tek seferlik · abonelik yok","One-time · no subscription"))
                                .font(.subheadline).foregroundStyle(Brand.accent)
                        }
                    }.padding(.top, 8)

                    // 30.11.2026 (1.77): "kullandın" yalnız gerçekten video yapmış ve hakkı bitmiş kullanıcıya
                    if !tam.tam && tam.kullanilan > 0 && tam.kalanHediye == 0 {
                        Label(L("Hediye videolarını kullandın 🎁","You've used your free videos 🎁"), systemImage: "gift.fill")
                            .font(.headline).foregroundStyle(Brand.accent)
                    }
                    if !tam.tam && tam.kalanHediye > 0 {
                        HStack(spacing: 10) {
                            Label(L("Hediye videon var 🎁","You have free videos 🎁"), systemImage: "gift.fill")
                                .font(.headline).foregroundStyle(Brand.accent)
                            Spacer()
                            Text("\(tam.kalanHediye)").font(.headline.monospacedDigit()).foregroundStyle(.white)
                                .padding(.horizontal, 12).padding(.vertical, 4).background(Brand.gradient, in: Capsule())
                        }
                    }
                    Text(L("Arkadaşını ekle: her arkadaşın 1 video hediye (en fazla 3). Ya da bir kez al, sınırsız video hep senin.",
                           "Add friends: each friend gives you 1 free video (up to 3). Or buy once and make unlimited videos forever."))
                        .font(.footnote).foregroundStyle(.secondary)

                    if !tam.tam {
                        // 30.11.2026 (1.77): arkadaş ekle → hediye video (onaylı arkadaş başına 1, en fazla 3)
                        VStack(alignment: .leading, spacing: 8) {
                            Button {
                                dismiss()
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                    NotificationCenter.default.post(name: .ndDeepLink, object: "friends")
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "person.badge.plus").foregroundStyle(Brand.accent).frame(width: 26)
                                    Text(L("Arkadaş ekle, video kazan","Add friends, earn videos"))
                                        .font(.system(size: 15, weight: .semibold))
                                    Spacer()
                                    Image(systemName: "chevron.right").foregroundStyle(.secondary)
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                            Text(L("Arkadaşın isteği kabul edince hediye videon tanımlanır.",
                                   "Your free video is added when your friend accepts the request."))
                                .font(.caption).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).glassPanel(18)
                    }

                    VStack(alignment: .leading, spacing: 12) {
                        ozellik("infinity", L("Sınırsız rota videosu","Unlimited route videos"))
                        ozellik("person.2.fill", L("Arkadaş ve kulüple ortak sürüş videoları","Joint ride videos with friends and clubs"))
                        ozellik("iphone", L("Hepsi telefonunda üretilir","Everything is made on your phone"))
                        ozellik("checkmark.seal.fill", L("Bir kez al, hep senin","Buy once, yours forever"))
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(16).glassPanel(18)

                    if tam.tam && !AppEnv.demo {
                        Label(tam.satinAlindi ? L("Tam sürüm aktif — teşekkürler! 🧡","Full version is active — thank you! 🧡")
                                              : L("Erken kullanıcısın — her şey sana ücretsiz 🧡","You're an early rider — everything is free for you 🧡"),
                              systemImage: "checkmark.seal.fill")
                            .font(.headline).foregroundStyle(Brand.accent)
                            .frame(maxWidth: .infinity).padding(.vertical, 14).glassPanel(18)
                    }
                    if !tam.satinAlindi {
                        if AppEnv.demo {
                            // Yalnız DEMO/ekran görüntüsü (simülatörde mağaza yok): StoreKit kartının görünümü
                            HStack(spacing: 12) {
                                Text("🏍️").font(.system(size: 30))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(L("Tam Sürüm","Full Version")).font(.headline)
                                    Text(L("Sınırsız video, tek seferlik","Unlimited videos, one-time"))
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                // 13.12.2026: fiyat 14,99 $ — yalnız DEMO/ekran görüntüsü kartı; gerçek kart (ProductView) fiyatı mağazadan canlı alır.
                                Text("$14.99").font(.headline).foregroundStyle(.white)
                                    .padding(.horizontal, 16).padding(.vertical, 8).background(Brand.gradient, in: Capsule())
                            }.padding(16).glassPanel(18)
                        } else {
                            // StoreKit'in hazır ürün kartı: fiyat, satın alma, onay sayfası, Ask to Buy — hepsi Apple'da.
                            ProductView(id: TamSurum.urun) {
                                Text("🏍️").font(.system(size: 30))
                            }
                            .productViewStyle(.compact)
                            .padding(16).glassPanel(18)
                            .onInAppPurchaseCompletion { _, sonuc in
                                if case .success(.success(let dogrulama)) = sonuc, case .verified(let t) = dogrulama { await t.finish() }
                                await TamSurum.shared.yenile()
                            }
                        }

                        Button {
                            Task {
                                geriYukleniyor = true; bulunamadi = false
                                try? await AppStore.sync()
                                await TamSurum.shared.yenile()
                                geriYukleniyor = false
                                bulunamadi = !TamSurum.shared.satinAlindi
                            }
                        } label: {
                            HStack { if geriYukleniyor { ProgressView() }; Text(L("Satın alımları geri yükle","Restore purchases")) }
                        }
                        .font(.footnote.weight(.semibold)).frame(maxWidth: .infinity).disabled(geriYukleniyor)
                        if bulunamadi {
                            Text(L("Bu Apple hesabında satın alım bulunamadı.","No purchase found on this Apple account."))
                                .font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
                        }
                    }
                    HStack(spacing: 18) {
                        Link(L("Gizlilik Politikası","Privacy Policy"), destination: URL(string: "https://realvirtuality.app/movelog/privacy.html")!)
                        Link(L("Kullanım Şartları","Terms of Use"), destination: URL(string: "https://realvirtuality.app/movelog/terms.html")!)
                    }.font(.footnote).frame(maxWidth: .infinity)
                    Button(L("Kapat","Close")) { dismiss() }
                        .font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 4)
                }.padding(20)
            }
        }
        .presentationDetents([.large])
    }

    private func ozellik(_ ikon: String, _ metin: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: ikon).foregroundStyle(Brand.accent).frame(width: 26)
            Text(metin).font(.system(size: 15, weight: .medium))
        }
    }
}
