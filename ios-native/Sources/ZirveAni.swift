import SwiftUI
import MapKit
import CoreLocation
import UIKit

// ═══ 1.78 NABIZLI VİDEO + "KALBİNİN EN HIZLI ATTIĞI AN" (06.12.2026 — asıl satış özelliği) ═══
// Akış:
//  1) GenerateSheet açılınca `ZirveVeri.yukle` sürüşün ZAMANLI ham izini çeker (/api/track?detay=1 → lat/lon/spd/t/hr).
//     Noktada hr yoksa ve zaman varsa Apple Sağlık örnekleri (NabizKaynagi) ile doldurulur:
//     iki yandaki örnek ≤30 sn ise doğrusal ara değer, değilse ≤30 sn'deki en yakın örnek, yoksa nabız YOK.
//     (GPX yüklemelerinde nokta zamanı yok → zaman, hız/mesafeden from…to aralığına yayılarak TAHMİN edilir.)
//  2) Nabız varsa: en yüksek / ortalama / 5 bölge (yaş bilinmediği için sürüşün en yüksek nabzına göre %).
//  3) Tam Sürüm: ana videoya köşede canlı nabız + bölge renkli çizgi (LocalRouteVideo.Opts.nabiz) ve
//     "Zirve anını çıkar" → zirvenin etrafında 12 sn'lik ağır çekim klip (AYNI LocalRouteVideo hattı, dar dilim +
//     yakın kamera + sabit süre). Hediye video hakkını TÜKETMEZ (TamSurum.videoUretildi çağrılmaz).
//  4) Tam Sürüm değilse: bulanık önizleme (zirve nabzı + hız görünür) + "Tam Sürüm'le aç" → TamSurumSheet.
//     Ücretsiz kullanıcıya klip ÜRETİLMEZ.
// Metinlerde emoji yok; çeviriler StringsVideo.swift (TRANS_VIDEO).

/// Sürüşün nabız verisi + analizi. `noktalar` zamanlı ham iz (hr dolu ya da boş).
struct ZirveNabizVerisi {
    let noktalar: [LocalRouteVideo.Pt]
    let oranlar: [Double]          // her noktanın rota boyunca mesafe oranı (0…1)
    let enYuksek: Int
    let ortalama: Int
    let bolgeler: [Double]         // 5 bölgenin süre payı (toplam 1)
    let zirveIdx: Int              // en yüksek nabzın noktası
    let zirveHiz: Double           // km/s — zirve çevresi (±2 nokta) ortalaması
    var zirveKoord: CLLocationCoordinate2D { noktalar[zirveIdx].coord }
    var zirveOran: Double { oranlar[zirveIdx] }
    var anahtar: String { String(format: "%.5f,%.5f", zirveKoord.latitude, zirveKoord.longitude) }
}

/// Video sonucu ekranından zirve anına giriş (GenerateSheet doldurur; nabız yoksa nil geçilir).
struct ZirveGiris {
    let from: Double
    let to: Double
    let aspect: String
    let nabiz: ZirveNabizVerisi
}

@MainActor
enum ZirveVeri {
    /// Yalnız OLUMLU sonuç saklanır: izin sonradan verilirse bir sonraki açılışta yeniden denenir.
    private static var onbellek: [String: ZirveNabizVerisi] = [:]
    private static var resimler: [String: UIImage] = [:]

    /// Sürüşün nabız verisini yükler; nabız yoksa nil.
    static func yukle(store: Store, from: Double, to: Double) async -> ZirveNabizVerisi? {
        if AppEnv.demo { return demo() }
        guard from > 0, to > from else { return nil }
        let k = "\(Int(from))-\(Int(to))"
        if let v = onbellek[k] { return v }
        guard let d = try? await store.req("/api/track?frm=\(from)&to=\(to)&detay=1"),
              let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              let arr = o["points"] as? [[String: Any]] else { return nil }
        var pts: [LocalRouteVideo.Pt] = arr.compactMap { p -> LocalRouteVideo.Pt? in
            guard let lat = (p["lat"] as? NSNumber)?.doubleValue,
                  let lon = (p["lon"] as? NSNumber)?.doubleValue else { return nil }
            var hr = (p["hr"] as? NSNumber)?.intValue
            if let h = hr, !(30...240).contains(h) { hr = nil }
            var t = (p["t"] as? NSNumber)?.doubleValue
            if let z = t, z <= 0 { t = nil }                 // sunucu zamansız noktada 0 dönebilir
            return LocalRouteVideo.Pt(coord: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                                      spd: (p["spd"] as? NSNumber)?.doubleValue ?? 0,
                                      hr: hr, t: t)
        }
        guard pts.count >= 3 else { return nil }
        // zaman: noktaların %90'ında yoksa (GPX yüklemesi) hız/mesafeden tahmin
        let zamanli = pts.filter { $0.t != nil }.count
        if zamanli * 10 < pts.count * 9 { zamanTahmin(&pts, from: from, to: to) }
        // nabız: noktada yoksa Apple Sağlık (izin yoksa NabizKaynagi [] döner)
        if pts.contains(where: { $0.hr == nil }) {
            let ornek = await NabizKaynagi.shared.nabizlar(baslangic: Date(timeIntervalSince1970: from - 60),
                                                           bitis: Date(timeIntervalSince1970: to + 60))
            nabizDoldur(&pts, ornek.map { (t: $0.tarih.timeIntervalSince1970, bpm: $0.bpm) })
        }
        guard let v = analiz(pts) else { return nil }
        if onbellek.count > 8 { onbellek.removeAll() }
        onbellek[k] = v
        return v
    }

    // MARK: - hesap (saf, aktörsüz)

    nonisolated static func analiz(_ pts: [LocalRouteVideo.Pt]) -> ZirveNabizVerisi? {
        let dolu = pts.indices.filter { pts[$0].hr != nil }
        guard dolu.count >= 3 else { return nil }
        var enY = 0
        var zIdx = dolu[0]
        for i in dolu { if let h = pts[i].hr, h > enY { enY = h; zIdx = i } }
        let ref = Double(max(1, enY))
        var top = 0.0, toplam = 0.0
        var bolge = [Double](repeating: 0, count: 5)
        for i in dolu {
            guard let h = pts[i].hr else { continue }
            var dt = 1.0                                         // süre ağırlığı (boşlukta en çok 30 sn)
            if i + 1 < pts.count, let t0 = pts[i].t, let t1 = pts[i + 1].t { dt = min(30, max(0.001, t1 - t0)) }
            top += dt
            toplam += Double(h) * dt
            bolge[LocalRouteVideo.nabizBolgesi(Double(h), ref: ref)] += dt
        }
        let a = max(0, zIdx - 2), b = min(pts.count - 1, zIdx + 2)
        var hizTop = 0.0
        for i in a...b { hizTop += pts[i].spd }
        return ZirveNabizVerisi(noktalar: pts, oranlar: oranlar(pts), enYuksek: enY,
                                ortalama: Int((toplam / max(0.001, top)).rounded()),
                                bolgeler: bolge.map { $0 / max(0.001, top) },
                                zirveIdx: zIdx, zirveHiz: hizTop / Double(b - a + 1))
    }

    /// Apple Sağlık örnekleriyle boş nabızları doldur (30 sn kuralı).
    nonisolated static func nabizDoldur(_ pts: inout [LocalRouteVideo.Pt], _ ornek: [(t: Double, bpm: Int)]) {
        let s = ornek.filter { (30...240).contains($0.bpm) }.sorted { $0.t < $1.t }
        guard !s.isEmpty else { return }
        for i in pts.indices where pts[i].hr == nil {
            guard let t = pts[i].t else { continue }
            var lo = 0, hi = s.count
            while lo < hi { let m = (lo + hi) / 2; if s[m].t < t { lo = m + 1 } else { hi = m } }
            let once: (t: Double, bpm: Int)? = lo > 0 ? s[lo - 1] : nil
            let sonra: (t: Double, bpm: Int)? = lo < s.count ? s[lo] : nil
            if let a = once, let b = sonra, t - a.t <= 30, b.t - t <= 30 {
                let w = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0
                pts[i].hr = Int((Double(a.bpm) + Double(b.bpm - a.bpm) * w).rounded())
            } else {
                let da = once.map { t - $0.t } ?? Double.infinity
                let db = sonra.map { $0.t - t } ?? Double.infinity
                if min(da, db) <= 30 { pts[i].hr = da <= db ? once?.bpm : sonra?.bpm }
            }
        }
    }

    /// Zamansız iz (GPX): adım süresi = mesafe / hız (en az 1 km/s), toplam from…to'ya ölçeklenir.
    nonisolated static func zamanTahmin(_ pts: inout [LocalRouteVideo.Pt], from: Double, to: Double) {
        guard pts.count >= 2, to > from else { return }
        var adim: [Double] = [0]
        for i in 1..<pts.count {
            let v = max(1.0, (pts[i - 1].spd + pts[i].spd) / 2) / 3.6
            adim.append(mesafe(pts[i - 1].coord, pts[i].coord) / v)
        }
        let top = adim.reduce(0, +)
        var t = from
        for i in pts.indices {
            if top > 0 { t += adim[i] * (to - from) / top }
            else { t = from + (to - from) * Double(i) / Double(pts.count - 1) }
            pts[i].t = t
        }
    }

    /// Ham izin nabzını render noktalarına (yol-eşlenmiş iz) mesafe ORANIYLA taşır.
    nonisolated static func nabizAktar(_ hedef: [LocalRouteVideo.Pt], kaynak n: ZirveNabizVerisi) -> [LocalRouteVideo.Pt] {
        let ko = n.oranlar, kn = n.noktalar
        guard hedef.count >= 2, kn.count >= 2, ko.count == kn.count else { return hedef }
        let ho = oranlar(hedef)
        var out = hedef
        for i in out.indices where out[i].hr == nil {
            let f = ho[i]
            var lo = 0, hi = ko.count - 1
            while lo + 1 < hi { let m = (lo + hi) / 2; if ko[m] <= f { lo = m } else { hi = m } }
            let seg = ko[hi] - ko[lo]
            let w = seg > 0 ? min(1, max(0, (f - ko[lo]) / seg)) : 0
            if let a = kn[lo].hr, let b = kn[hi].hr {
                out[i].hr = Int((Double(a) + Double(b - a) * w).rounded())
            } else {
                out[i].hr = w < 0.5 ? (kn[lo].hr ?? kn[hi].hr) : (kn[hi].hr ?? kn[lo].hr)
            }
        }
        return out
    }

    /// Zirve anı dilimi: zirvenin ~30 sn'lik yol payı (en az 350 m, en çok 1200 m), %70'i öncesi %30'u sonrası.
    nonisolated static func pencere(_ pts: [LocalRouteVideo.Pt], oran: Double, hizKmh: Double)
        -> (dilim: [LocalRouteVideo.Pt], kmBaslangic: Double, zirve: CLLocationCoordinate2D)? {
        guard pts.count >= 3 else { return nil }
        var cum: [Double] = [0]
        cum.reserveCapacity(pts.count)
        for i in 1..<pts.count { cum.append(cum[i - 1] + mesafe(pts[i - 1].coord, pts[i].coord)) }
        let top = cum[cum.count - 1]
        guard top > 1 else { return nil }
        let zirveM = min(1, max(0, oran)) * top
        let pay = min(top, min(1200, max(350, hizKmh / 3.6 * 30)))
        var bas = zirveM - pay * 0.7, son = zirveM + pay * 0.3
        if bas < 0 { son -= bas; bas = 0 }
        if son > top { bas -= son - top; son = top }
        bas = max(0, bas)
        var i0 = 0
        while i0 + 1 < pts.count && cum[i0 + 1] <= bas { i0 += 1 }
        var i1 = pts.count - 1
        while i1 - 1 > i0 && cum[i1 - 1] >= son { i1 -= 1 }
        while i1 - i0 < 2 {
            if i0 > 0 { i0 -= 1 } else if i1 < pts.count - 1 { i1 += 1 } else { break }
        }
        guard i1 - i0 >= 2 else { return nil }
        var j = 0
        while j + 1 < pts.count - 1 && cum[j + 1] <= zirveM { j += 1 }
        let seg = max(1e-6, cum[j + 1] - cum[j])
        let t = min(1, max(0, (zirveM - cum[j]) / seg))
        let a = pts[j].coord, b = pts[j + 1].coord
        let zk = CLLocationCoordinate2D(latitude: a.latitude + (b.latitude - a.latitude) * t,
                                        longitude: a.longitude + (b.longitude - a.longitude) * t)
        return (dilim: Array(pts[i0...i1]), kmBaslangic: cum[i0] / 1000, zirve: zk)
    }

    nonisolated static func oranlar(_ p: [LocalRouteVideo.Pt]) -> [Double] {
        guard p.count >= 2 else { return p.map { _ in 0 } }
        var c: [Double] = [0]
        c.reserveCapacity(p.count)
        for i in 1..<p.count { c.append(c[i - 1] + mesafe(p[i - 1].coord, p[i].coord)) }
        let top = c[c.count - 1]
        if top <= 0 { return p.indices.map { Double($0) / Double(p.count - 1) } }
        return c.map { $0 / top }
    }

    nonisolated static func mesafe(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        CLLocation(latitude: a.latitude, longitude: a.longitude)
            .distance(from: CLLocation(latitude: b.latitude, longitude: b.longitude))
    }

    nonisolated static func yon(_ a: CLLocationCoordinate2D, _ b: CLLocationCoordinate2D) -> Double {
        let la1 = a.latitude * .pi / 180, la2 = b.latitude * .pi / 180
        let dl = (b.longitude - a.longitude) * .pi / 180
        let y = sin(dl) * cos(la2)
        let x = cos(la1) * sin(la2) - sin(la1) * cos(la2) * cos(dl)
        return (atan2(y, x) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }

    /// "168 bpm  ·  72 km/s" — kartlarda ve klibin üstünde aynı metin
    nonisolated static func ozetMetni(_ n: ZirveNabizVerisi) -> String {
        "\(n.enYuksek) \(LocalRouteVideo.bpmBirim())  ·  \(Int(n.zirveHiz.rounded())) \(L("km/s", "km/h"))"
    }

    // MARK: - demo (ekran görüntüsü): Boğaz kıyısı, 40 dk, nabız %62'de ~168'e çıkan makul eğri
    nonisolated static func demo() -> ZirveNabizVerisi? {
        let yol: [(Double, Double)] = [(41.0425, 29.0075), (41.0560, 29.0335), (41.0676, 29.0436),
                                       (41.0770, 29.0435), (41.0848, 29.0566), (41.1060, 29.0560),
                                       (41.1140, 29.0590)]
        let n = 240
        let t0 = Date().timeIntervalSince1970 - 3 * 3600
        var pts: [LocalRouteVideo.Pt] = []
        pts.reserveCapacity(n)
        for i in 0..<n {
            let u = Double(i) / Double(n - 1)
            let x = u * Double(yol.count - 1)
            let k = min(yol.count - 2, Int(x))
            let f = x - Double(k)
            let lat = yol[k].0 + (yol[k + 1].0 - yol[k].0) * f
            let lon = yol[k].1 + (yol[k + 1].1 - yol[k].1) * f
            let taban: Double = 112 + 26 * sin(Double.pi * u)
            let tepe: Double = 30 * exp(-pow((u - 0.62) / 0.05, 2))
            let dalga: Double = 3 * sin(u * 57)
            let hizTaban: Double = 42 + 4 * sin(u * 23)
            let hizTepe: Double = 30 * exp(-pow((u - 0.61) / 0.06, 2))
            pts.append(LocalRouteVideo.Pt(coord: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                                          spd: hizTaban + hizTepe,
                                          hr: Int((taban + tepe + dalga).rounded()),
                                          t: t0 + Double(i) * 10))
        }
        return analiz(pts)
    }

    // MARK: - önizleme karesi (zirvenin yaşandığı yer, uydu)
    static func onizleme(_ n: ZirveNabizVerisi) async -> UIImage? {
        let k = n.anahtar
        if let r = resimler[k] { return r }
        let i = n.zirveIdx
        let a = n.noktalar[max(0, i - 3)].coord
        let b = n.noktalar[min(n.noktalar.count - 1, i + 3)].coord
        let o = MKMapSnapshotter.Options()
        o.camera = MKMapCamera(lookingAtCenter: n.zirveKoord, fromDistance: 650, pitch: 55, heading: yon(a, b))
        o.size = CGSize(width: 420, height: 180)
        o.mapType = .satelliteFlyover
        o.pointOfInterestFilter = .excludingAll
        let s = MKMapSnapshotter(options: o)
        let img: UIImage? = await withCheckedContinuation { c in
            s.start(with: .global(qos: .userInitiated)) { snap, _ in
                _ = s                                       // iş bitene kadar canlı kalsın
                c.resume(returning: snap?.image)
            }
        }
        if let img {
            if resimler.count > 6 { resimler.removeAll() }
            resimler[k] = img
        }
        return img
    }
}

// MARK: - Zirve anı kartı (Tam: düğme · değil: bulanık önizleme + Tam Sürüm'le aç)
struct ZirveKarti: View {
    let nabiz: ZirveNabizVerisi
    var kompakt = false                 // ödeme ekranının üstünde: küçük önizleme, satın alma düğmesi yok
    var uret: () -> Void = {}
    @ObservedObject private var tamSurum = TamSurum.shared
    @State private var tamAc = false
    @State private var resim: UIImage? = nil

    var body: some View {
        let acik = tamSurum.tam
        let boy: CGFloat = kompakt ? 110 : 150
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "heart.fill").foregroundStyle(Color(hex: "#FF375F")).symbolEffect(.pulse)
                Text(L("Kalbinin en hızlı attığı an", "The moment your heart raced")).font(.headline)
                Spacer(minLength: 0)
            }
            ZStack {
                Group {
                    if let resim { Image(uiImage: resim).resizable().scaledToFill() }
                    else { Brand.gradient.opacity(0.25) }
                }
                .frame(height: boy).frame(maxWidth: .infinity)
                .clipped()
                .blur(radius: acik ? 0 : 12)                 // ücretsiz: klip bulanık
                Circle().fill(Color(hex: "#FF375F").opacity(0.55)).frame(width: 22, height: 22)
                    .overlay(Circle().strokeBorder(Color.white, lineWidth: 2.5)).shadow(radius: 4)
                if !acik {
                    Image(systemName: "lock.fill").font(.system(size: 22, weight: .bold))
                        .foregroundStyle(.white).shadow(radius: 6).offset(y: -34)
                }
                VStack {
                    Spacer()
                    HStack(spacing: 8) {
                        cip("heart.fill", "\(nabiz.enYuksek) \(LocalRouteVideo.bpmBirim())", renk: Color(hex: "#FF375F"))
                        cip("speedometer", "\(Int(nabiz.zirveHiz.rounded())) \(L("km/s", "km/h"))", renk: .white)
                        Spacer(minLength: 0)
                    }
                }.padding(10)
            }
            .frame(height: boy)
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            if acik {
                Button(action: uret) {
                    Label(L("Zirve anını çıkar", "Extract your peak moment"), systemImage: "waveform.path.ecg")
                }.buttonStyle(.glassyProminent())
                Text(L("12 saniyelik ağır çekim klip", "12-second slow-motion clip"))
                    .font(.caption2).foregroundStyle(.secondary)
            } else if kompakt {
                Label(L("Tam Sürüm'le aç", "Unlock with Full Version"), systemImage: "lock.fill")
                    .font(.footnote.weight(.semibold)).foregroundStyle(Brand.accent)
            } else {
                Button { tamAc = true } label: {
                    Label(L("Tam Sürüm'le aç", "Unlock with Full Version"), systemImage: "lock.open.fill")
                }.buttonStyle(.glassyProminent())
            }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading).glassPanel(18)
        .sheet(isPresented: $tamAc) { TamSurumSheet() }
        .task(id: nabiz.anahtar) { resim = await ZirveVeri.onizleme(nabiz) }
    }

    private func cip(_ ikon: String, _ metin: String, renk: Color) -> some View {
        HStack(spacing: 5) {
            Image(systemName: ikon).foregroundStyle(renk)
            Text(metin).monospacedDigit()
        }
        .font(.system(size: 14, weight: .bold)).foregroundStyle(.white)
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Color.black.opacity(0.45), in: Capsule())
    }
}

// MARK: - Sürüş nabız özeti (en yüksek / ortalama / 5 bölge)
struct ZirveNabizOzeti: View {
    let nabiz: ZirveNabizVerisi

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(L("Nabız özeti", "Heart rate summary"), systemImage: "heart.text.square.fill")
                .font(.subheadline.weight(.semibold))
            HStack(spacing: 22) {
                deger(L("En yüksek", "Max"), nabiz.enYuksek)
                deger(L("Ortalama", "Average"), nabiz.ortalama)
                Spacer(minLength: 0)
            }
            GeometryReader { g in
                HStack(spacing: 2) {
                    ForEach(0..<5, id: \.self) { i in
                        Color(hex: LocalRouteVideo.bolgeRenkleri[i])
                            .frame(width: max(0, (g.size.width - 8) * CGFloat(pay(i))))
                    }
                }
            }
            .frame(height: 10).clipShape(Capsule())
            HStack(spacing: 0) {
                ForEach(0..<5, id: \.self) { i in
                    VStack(spacing: 1) {
                        Text(verbatim: "Z\(i + 1)").font(.caption2.weight(.bold))
                            .foregroundStyle(Color(hex: LocalRouteVideo.bolgeRenkleri[i]))
                        Text(verbatim: yuzde(pay(i))).font(.caption2).monospacedDigit().foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity)
                }
            }
            Text(L("Bölgeler bu sürüşteki en yüksek nabzına göre.",
                   "Zones are based on your highest heart rate in this ride."))
                .font(.caption2).foregroundStyle(.secondary)
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading).glassPanel(18)
    }

    private func pay(_ i: Int) -> Double { i < nabiz.bolgeler.count ? nabiz.bolgeler[i] : 0 }
    private func yuzde(_ p: Double) -> String {
        let n = Int((p * 100).rounded())
        return currentLang() == "tr" ? "%\(n)" : "\(n)%"
    }
    private func deger(_ ad: String, _ v: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(ad).font(.caption).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 3) {
                Text(verbatim: "\(v)").font(.title2.weight(.bold)).monospacedDigit()
                Text(verbatim: LocalRouteVideo.bpmBirim()).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
        }
    }
}

// MARK: - Nabız verisi yok: kısa açıklama (ayar ekranı Profil'de)
struct ZirveNabizYok: View {
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "applewatch").font(.system(size: 20, weight: .semibold))
                .foregroundStyle(Color(hex: "#FF375F")).frame(width: 40, height: 40).glassPanel(12)
            VStack(alignment: .leading, spacing: 2) {
                Text(L("Kalbinin en hızlı attığı an", "The moment your heart raced"))
                    .font(.system(size: 14, weight: .semibold))
                Text(L("Nabız için Apple Watch ya da göğüs bandı bağla",
                       "Connect an Apple Watch or a chest strap for heart rate"))
                    .font(.caption2).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(12).glassPanel(16)
    }
}

// MARK: - Video sonucu ekranındaki zirve satırı ("sürüş sonucunda" girişi)
struct ZirveSonucSatiri: View {
    @EnvironmentObject var store: Store
    let giris: ZirveGiris
    var acilinca: () -> Void = {}          // açılırken arkadaki videoyu durdur
    @ObservedObject private var tamSurum = TamSurum.shared
    @State private var zirveAcik = false
    @State private var tamAc = false

    var body: some View {
        let acik = tamSurum.tam
        HStack(spacing: 12) {
            Image(systemName: "heart.fill").font(.system(size: 20, weight: .bold))
                .foregroundStyle(Color(hex: "#FF375F")).symbolEffect(.pulse)
            VStack(alignment: .leading, spacing: 2) {
                Text(L("Kalbinin en hızlı attığı an", "The moment your heart raced"))
                    .font(.system(size: 14, weight: .semibold)).lineLimit(2)
                Text(verbatim: ZirveVeri.ozetMetni(giris.nabiz))
                    .font(.caption).monospacedDigit().foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            Button {
                acilinca()
                if acik { zirveAcik = true } else { tamAc = true }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: acik ? "waveform.path.ecg" : "lock.fill").font(.system(size: 12, weight: .bold))
                    Text(acik ? L("Zirve anını çıkar", "Extract your peak moment")
                              : L("Tam Sürüm'le aç", "Unlock with Full Version"))
                        .font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.75)
                }
                .foregroundStyle(.white).padding(.horizontal, 12).frame(height: 38)
                .background(Brand.gradient, in: Capsule())
            }
            .buttonStyle(.borderless)
            .sheet(isPresented: $tamAc) { TamSurumSheet() }
        }
        .padding(12).glassPanel(16)
        .fullScreenCover(isPresented: $zirveAcik) {
            ZirveAniSheet(from: giris.from, to: giris.to, aspect: giris.aspect, nabiz: giris.nabiz)
                .environmentObject(store)
        }
    }
}

// MARK: - Zirve anı üretimi (tam ekran ilerleme → sonuç). Yalnız Tam Sürüm'den açılır.
struct ZirveAniSheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    let from: Double
    let to: Double
    let aspect: String
    let nabiz: ZirveNabizVerisi
    @State private var gorev: Task<Void, Never>? = nil
    @State private var pct: Double = 0
    @State private var asama = ""
    @State private var hata = false
    @State private var neden = ""
    @State private var hazir: URL? = nil

    var body: some View {
        if let v = hazir {
            VideoSonucView(url: v, baslik: L("Zirve anın hazır", "Your peak moment is ready")) {
                try? FileManager.default.removeItem(at: v); hazir = nil; dismiss()
            }
        } else {
            ZStack {
                Brand.gradient.opacity(0.25).ignoresSafeArea()
                VStack(spacing: 18) {
                    Image(systemName: "heart.fill").font(.system(size: 44))
                        .foregroundStyle(Color(hex: "#FF375F")).symbolEffect(.pulse)
                    Text(L("Zirve anın hazırlanıyor…", "Making your peak moment…"))
                        .font(.title3.weight(.semibold)).multilineTextAlignment(.center)
                    Text(verbatim: ZirveVeri.ozetMetni(nabiz))
                        .font(.system(size: 15, weight: .semibold)).monospacedDigit().foregroundStyle(.secondary)
                    ProgressView(value: max(0.001, pct)).progressViewStyle(.linear)
                        .frame(width: 240).tint(Brand.accent)
                    Text(verbatim: "\(Int(pct * 100))%").font(.system(size: 15, weight: .semibold)).monospacedDigit()
                    if !asama.isEmpty {
                        Text(asama).font(.caption).foregroundStyle(.secondary)
                    }
                    Label(L("Bu ekrandan çıkarsan üretim iptal olur.",
                            "Leaving this screen cancels the render."),
                          systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote).foregroundStyle(.orange).multilineTextAlignment(.center)
                    Text(L("Uygulamayı arka plana alma — ekran kararırsa kareler boş çıkar.",
                           "Don't background the app — frames come out blank if the screen sleeps."))
                        .font(.caption2).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                    if hata {
                        VStack(spacing: 4) {
                            Text(L("Üretilemedi. Tekrar deneyebilirsin.", "Couldn't render. Please try again."))
                                .font(.footnote).foregroundStyle(.red)
                            if !neden.isEmpty {
                                Text(neden).font(.caption2).foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center).padding(.horizontal, 24)
                            }
                        }
                    }
                    Button(role: .cancel) { iptal(); dismiss() } label: {
                        Text(hata ? L("Kapat", "Close") : L("İptal", "Cancel")).frame(maxWidth: 200)
                    }.buttonStyle(.glassy).padding(.top, 6)
                }.padding(28)
            }
            .onAppear {
                guard gorev == nil, !hata else { return }
                pct = 0.001
                gorev = Task { await uret() }
            }
            .onDisappear { iptal() }
        }
    }

    private func iptal() { gorev?.cancel(); gorev = nil }

    private func basarisiz(_ s: String) {
        neden = s; hata = true; pct = 0; asama = ""; gorev = nil
    }

    /// GenerateSheet.telefondaUret ile aynı korumalar (ekran kilidi, paylaşılan telefon kilidi, iptal).
    /// FARK: hediye sayacı ARTMAZ, sunucuya "video üretildi" bildirilmez (zirve anı yalnız Tam Sürüm'de).
    private func uret() async {
        await MainActor.run { UIApplication.shared.isIdleTimerDisabled = true }
        defer { Task { @MainActor in UIApplication.shared.isIdleTimerDisabled = false } }
        var kilit = await MainActor.run(body: { Store.telefonKilidiAl() })
        if !kilit {
            asama = L("bekleyen üretim durduruluyor…", "stopping the queued render…")
            await store.kuyrukIptalEt()
            kilit = await MainActor.run(body: { Store.telefonKilidiAl() })
        }
        guard kilit else {
            basarisiz(L("telefonda zaten bir video üretiliyor — bitmesini bekle",
                        "a video is already being made on your phone — please wait"))
            return
        }
        await MainActor.run { store.telefondaUretiliyor = true }
        defer {
            Task { @MainActor in
                store.telefondaUretiliyor = false
                Store.telefonKilidiBirak()
            }
        }
        // ana videoyla aynı (yol-eşlenmiş) iz; gelmezse zamanlı ham iz
        var pts = await store.track(from: from, to: to)
        if Task.isCancelled { return }
        if pts.count < 3 { pts = nabiz.noktalar }
        pts = ZirveVeri.nabizAktar(pts, kaynak: nabiz)
        guard let p = ZirveVeri.pencere(pts, oran: nabiz.zirveOran, hizKmh: nabiz.zirveHiz) else {
            basarisiz(L("zirve anı için yeterli GPS noktası yok", "not enough GPS points around your peak moment"))
            return
        }
        var o = LocalRouteVideo.Opts()
        o.mode = "flyover"                  // eğik uçuş + YAKIN kamera = dramatik
        o.camdist = "yakin"
        o.aspect = aspect
        o.line = "#00E5FF"                  // düz çizgi: bölge renkleri bunun üstüne (cam/çizgisiz seçimi burada yok)
        o.nabiz = true
        o.nabizMax = nabiz.enYuksek
        o.sureSn = 12                       // AĞIR ÇEKİM: 350–1200 m'lik dilim 12 sn'ye yayılır
        o.kmBaslangic = p.kmBaslangic
        o.zirveBaslik = L("Kalbinin en hızlı attığı an", "The moment your heart raced")
        o.zirveAlt = ZirveVeri.ozetMetni(nabiz)
        o.zirveKoord = p.zirve
        let v = await LocalRouteVideo.render(points: p.dilim, opts: o,
                                             onAsama: { a in Task { @MainActor in asama = a } },
                                             onProgress: { x in Task { @MainActor in if x > pct { pct = min(1, x) } } })
        if Task.isCancelled {
            if let v { try? FileManager.default.removeItem(at: v) }
            return
        }
        guard let v else { basarisiz(LocalRouteVideo.sonHata); return }
        gorev = nil
        hazir = v
    }
}
