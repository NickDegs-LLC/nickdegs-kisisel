import SwiftUI
import UIKit

// NABIZ KAYNAKLARI ayar ekranı (06.12.2026, 1.78) — Profil'den açılır.
// Bluetooth bandı tara/bağla/unut + canlı bpm, "Apple Sağlık'a bağlan", Apple Watch notu.
// Ekran açıkken hatırlanan banda bağlanılır (canlı değer görünsün); kapanınca kayıt yoksa bırakılır.
struct NabizAyarView: View {
    @ObservedObject private var nabiz = NabizKaynagi.shared
    @Environment(\.dismiss) var dismiss
    @State private var saglikIsleniyor = false

    var body: some View {
        ZStack {
            AuroraBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        Image(systemName: "heart.fill").font(.system(size: 30)).foregroundStyle(.red)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L("Nabız kaynakları","Heart rate sources")).font(.title2.bold())
                            Text(L("Apple Sağlık verilerin telefonunda kalır","Your Apple Health data stays on your phone"))
                                .font(.subheadline).foregroundStyle(Brand.accent)
                        }
                    }.padding(.top, 8)
                    Text(L("Rota videona ve zirve anlarına nabzını ekler. Bir Bluetooth göğüs bandı bağlayabilir ya da Apple Sağlık'taki nabız kayıtlarını kullanabilirsin.",
                           "Adds your heart rate to route videos and peak moments. Connect a Bluetooth chest strap or use the heart rate records in Apple Health."))
                        .font(.footnote).foregroundStyle(.secondary)

                    baslik(L("Bluetooth nabız bandı","Bluetooth heart rate strap"))
                    bantKarti

                    baslik(L("Apple Sağlık","Apple Health"))
                    saglikKarti

                    baslik("Apple Watch")
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: "applewatch").font(.system(size: 22)).foregroundStyle(Brand.accent).frame(width: 30)
                        Text(L("Apple Watch'un ölçtüğü nabız Apple Sağlık üzerinden eklenir; sürüşü saatle ya da telefonla kaydetmen fark etmez.",
                               "The heart rate your Apple Watch measures is added through Apple Health, whether you record the ride on your watch or your phone."))
                            .font(.caption).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                    }.padding(14).glassPanel(18)

                    Button(L("Kapat","Close")) { dismiss() }
                        .buttonStyle(.glassy).frame(maxWidth: .infinity).padding(.top, 6)
                }.padding(20)
            }
        }
        .onAppear { nabiz.ekranAcik(true) }
        .onDisappear { nabiz.ekranAcik(false) }
        .task { await nabiz.saglikDurumYenile() }
    }

    // MARK: - Bluetooth bandı

    @ViewBuilder private var bantKarti: some View {
        VStack(alignment: .leading, spacing: 12) {
            btUyari

            if let ad = nabiz.kayitliBantAdi {
                HStack(spacing: 12) {
                    Image(systemName: "heart.fill").font(.system(size: 22))
                        .foregroundStyle(nabiz.baglanti == .bagli ? Color.red : Color.secondary).frame(width: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ad).font(.system(size: 16, weight: .semibold)).lineLimit(1)
                        Text(baglantiMetni).font(.caption2).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if let b = nabiz.anlik {
                        HStack(alignment: .firstTextBaseline, spacing: 3) {
                            Text("\(b)").font(.system(size: 28, weight: .bold).monospacedDigit())
                            Text("bpm").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        }
                    } else if nabiz.sorun != nil {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 20)).foregroundStyle(.orange)
                    } else if nabiz.baglanti == .baglaniyor || nabiz.baglanti == .bagli {
                        ProgressView()
                    }
                }
                // 06.12 (Garmin Venu 4): çark sonsuza dek dönmesin — süre dolunca sebep + yapılacak adım
                if let sorun = nabiz.sorun {
                    VStack(alignment: .leading, spacing: 8) {
                        if sorun == .bulunamadi {
                            Text(L("Bulunamadı. Bandı tak ya da saatinde nabız yayınını aç; telefon yakında olsun.",
                                   "Not found. Put the strap on, or turn on heart rate broadcast on your watch, and keep your phone nearby."))
                                .font(.caption).foregroundStyle(.primary)
                        }
                        Text(L("Garmin saatler nabzı yalnız yayın açıkken paylaşır: Ayarlar > Sağlık ve Zindelik > Bilek Nabzı > Nabız Yayınla (Broadcast Heart Rate). Bantta elektrotlar tene değmeli.",
                               "Garmin watches only share heart rate while broadcasting is on: Settings > Health & Wellness > Wrist Heart Rate > Broadcast Heart Rate. A strap's electrodes must touch your skin."))
                            .font(.caption).foregroundStyle(.secondary)
                        Button { nabiz.yenidenDene() } label: {
                            Label(L("Tekrar dene","Try again"), systemImage: "arrow.clockwise").font(.subheadline.weight(.semibold))
                        }.buttonStyle(.borderless).foregroundStyle(Brand.accent)
                    }
                }
                Button(role: .destructive) { nabiz.unut() } label: {
                    Label(L("Unut","Forget"), systemImage: "trash").font(.subheadline)
                }.buttonStyle(.borderless).foregroundStyle(.red)
                Divider()
            }

            Button {
                if nabiz.taraniyor { nabiz.taramaDurdur() } else { nabiz.taramaBaslat() }
            } label: {
                HStack(spacing: 8) {
                    if nabiz.taraniyor { ProgressView() }
                    Text(nabiz.taraniyor ? L("Durdur","Stop") : L("Bant ara","Find strap"))
                }.frame(maxWidth: .infinity)
            }.buttonStyle(.glassyProminent())
            .disabled(nabiz.btDurum == .desteklenmiyor || nabiz.btDurum == .kapali || nabiz.btDurum == .izinYok)

            if nabiz.taraniyor && nabiz.bulunanlar.isEmpty {
                Text(L("Aranıyor…","Searching…")).font(.caption).foregroundStyle(.secondary)
            }

            ForEach(nabiz.bulunanlar) { b in
                Button { nabiz.sec(b) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "dot.radiowaves.left.and.right").foregroundStyle(Brand.accent).frame(width: 30)
                        Text(b.ad).font(.system(size: 15, weight: .medium)).foregroundStyle(.primary).lineLimit(1)
                        Spacer()
                        if b.id == nabiz.kayitliUUID { Image(systemName: "checkmark").foregroundStyle(Brand.accent) }
                    }.padding(.vertical, 6).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }

            if !nabiz.taraniyor && nabiz.bulunanlar.isEmpty && nabiz.kayitliBantAdi == nil {
                Text(L("Polar, Garmin, Wahoo ve standart Bluetooth nabız bantları ile nabız yayını açık Garmin saatler çalışır. Bandı tak (elektrotları hafifçe ıslat) ya da saatinde yayını aç, sonra ara.",
                       "Works with Polar, Garmin, Wahoo and other standard Bluetooth heart rate straps, and with Garmin watches that broadcast heart rate. Put the strap on (moisten the electrodes slightly) or turn on broadcasting on your watch, then search."))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Text(L("Bant ya da saat bağlıyken telefonla kaydettiğin sürüşün nabzı telefonunda saklanır ve videona eklenir.",
                   "While a strap or watch is connected, the heart rate from rides you record with your phone is kept on your phone and added to your videos."))
                .font(.caption2).foregroundStyle(.secondary)
        }.padding(14).glassPanel(18)
    }

    @ViewBuilder private var btUyari: some View {
        switch nabiz.btDurum {
        case .kapali:
            Label(L("Bluetooth kapalı — Denetim Merkezi'nden aç.","Bluetooth is off — turn it on in Control Center."),
                  systemImage: "exclamationmark.triangle.fill")
                .font(.caption).foregroundStyle(.orange)
        case .izinYok:
            Button {
                if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
            } label: {
                Label(L("Bluetooth izni yok — dokun, Ayarlar'dan izin ver.","No Bluetooth permission — tap to allow it in Settings."),
                      systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(.orange)
            }.buttonStyle(.plain)
        case .desteklenmiyor:
            Label(L("Bu cihazda Bluetooth nabız bandı kullanılamıyor.","Bluetooth heart rate straps aren't available on this device."),
                  systemImage: "exclamationmark.triangle.fill")
                .font(.caption).foregroundStyle(.secondary)
        default:
            EmptyView()
        }
    }

    private var baglantiMetni: String {
        if nabiz.sorun == .bulunamadi { return L("Bağlanamadı","Couldn't connect") }
        if nabiz.sorun == .veriYok { return L("Bağlandı, nabız gelmiyor","Connected, but no heart rate yet") }
        switch nabiz.baglanti {
        case .bagli: return L("Bağlı","Connected")
        case .baglaniyor: return L("Bağlanıyor…","Connecting…")
        default: return L("Kayıt başlayınca otomatik bağlanır","Connects automatically when you start recording")
        }
    }

    // MARK: - Apple Sağlık

    @ViewBuilder private var saglikKarti: some View {
        VStack(alignment: .leading, spacing: 10) {
            if nabiz.saglikDurum == .yok {
                Text(L("Apple Sağlık bu cihazda kullanılamıyor.","Apple Health isn't available on this device."))
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Button {
                    saglikIsleniyor = true
                    Task {
                        await nabiz.saglikBaglan()
                        saglikIsleniyor = false
                    }
                } label: {
                    HStack(spacing: 8) {
                        if saglikIsleniyor { ProgressView() }
                        else { Image(systemName: "heart.text.square") }
                        Text(L("Apple Sağlık'a bağlan","Connect to Apple Health"))
                    }.frame(maxWidth: .infinity)
                }.buttonStyle(.glassy).tint(Brand.accent).disabled(saglikIsleniyor)

                if nabiz.saglikDurum == .soruldu {
                    Label(L("Apple Sağlık izni soruldu","Apple Health access requested"), systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(.green)
                    Text(L("İzni değiştirmek için: Sağlık uygulaması → profil → Uygulamalar → Move Log",
                           "To change access: Health app → profile → Apps → Move Log"))
                        .font(.caption2).foregroundStyle(.secondary)
                }
                Text(L("Saatinin ya da diğer uygulamaların Apple Sağlık'a yazdığı nabız, video ve zirve anı hazırlanırken telefonunda okunur; Sağlık verilerin hiçbir yere gönderilmez.",
                       "Heart rate that your watch or other apps save to Apple Health is read on your phone when preparing videos and peak moments; your Health data is never uploaded."))
                    .font(.caption2).foregroundStyle(.secondary)
            }
        }.padding(14).glassPanel(18)
    }

    private func baslik(_ t: String) -> some View {
        Text(t.uppercased()).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 6)
    }
}
