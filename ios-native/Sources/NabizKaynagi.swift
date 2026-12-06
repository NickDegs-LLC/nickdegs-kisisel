import Foundation
import Combine
import CoreBluetooth
import HealthKit

// NABIZ KAYNAKLARI (06.12.2026, 1.78) — her şey CİHAZDA.
//
//  1. Bluetooth göğüs bandı: standart Heart Rate Service 0x180D / ölçüm 0x2A37 (Polar, Garmin,
//     Wahoo vb. hepsi bunu konuşur). Tara → seç → hatırla (UserDefaults'ta çevre birimi UUID'si).
//     Kayıt/takip uyanınca Tracker `kayitDurumu(true)` der → hatırlanan banda otomatik bağlanılır,
//     kopunca yeniden denenir. Canlı değer `anlik`ta. Ölçümler SUNUCUYA GİTMEZ: telefonda
//     uygulamanın kendi dosyasına yazılır (NabizYerelKayit, 14 gün) ve `nabizlar()` onları
//     Apple Sağlık örnekleriyle birleştirir (Barış 06.12: "herkesin kendi cihazında kalacak").
//  2. Apple Sağlık (HealthKit): YALNIZ OKUMA (heartRate). İzin ilk ihtiyaçta istenir (ayar ekranındaki
//     buton ya da video/zirve anı üretilirken `nabizlar()`). Sağlık verisi telefondan ÇIKMAZ.
//  3. Apple Watch: saat kendi kaydında nabzı kendi noktalarıyla (&hr=) yolluyor. Telefona CANLI bpm
//     gelen bir WatchConnectivity yolu YOK (Sources/WatchLink.swift yalnız kimlik/hrpeek gönderir) —
//     zorlanmadı: saatin ölçtüğü nabız zaten Apple Sağlık'a yazıldığı için `nabizlar()` ile gelir.
//
// 🔴 KURALLAR:
//  • init() HİÇBİR singleton'a (özellikle Tracker.shared) dokunmaz. Tracker -> NabizKaynagi bağı
//    TEK YÖNLÜ ve her zaman `Task { @MainActor in ... }` ile ertelenmiş (static-let init kilidi yok).
//  • CBCentralManager ancak gerçekten gerektiğinde kurulur: kurulduğu an iOS Bluetooth iznini
//    sorar. Kendiliğinden (kayıt başlarken) kurulum YALNIZ izin zaten verilmişse yapılır.
//  • Info.plist'te kullanım metni yoksa ilgili çerçeveye HİÇ dokunulmaz (eksik metin = anında çökme).
//  • DEMO (AppEnv.demo): tarama/bağlantı/Sağlık izni YOK — çekimde sistem penceresi çıkmasın.

/// Aktör dışından (Tracker.sendLoc — CLLocationManager callback'i) güvenle okunan son bant değeri.
/// NabizKaynagi @MainActor; Tracker değil. Bu kutu ikisinin arasındaki kilitli köprü.
final class NabizSonDeger: @unchecked Sendable {
    static let shared = NabizSonDeger()
    private let kilit = NSLock()
    private var bpm: Int?
    private var an = Date.distantPast
    private init() {}

    func yaz(_ b: Int?) {
        kilit.lock(); bpm = b; an = Date(); kilit.unlock()
    }
    /// 15 sn'den eski ölçüm YOK sayılır (saatle aynı davranış: ölçüm yoksa nokta hr'siz gider).
    func oku(tazelik: TimeInterval = 15) -> Int? {
        kilit.lock(); defer { kilit.unlock() }
        guard let b = bpm, Date().timeIntervalSince(an) <= tazelik else { return nil }
        return b
    }
}

/// Bluetooth bandından gelen ölçümler — YALNIZ telefonda, uygulamanın kendi dosyasında
/// (Application Support/nabiz-bant.bin; sunucuya, Sağlık'a, hiçbir yere gönderilmez).
/// Kayıt: 10 bayt = zaman (Double, LE) + bpm (UInt16, LE). En sık 2 sn'de bir; 14 günden eskisi budanır.
final class NabizYerelKayit: @unchecked Sendable {
    static let shared = NabizYerelKayit()
    private let kilit = NSLock()
    private var bekleyen: [(Double, Int)] = []
    private var sonAn: Double = 0
    private let dosya: URL
    private static let saklama: Double = 14 * 86400
    private static let kayitBayt = 10

    private init() {
        let kok = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        dosya = kok.appendingPathComponent("nabiz-bant.bin")
    }

    func ekle(_ bpm: Int, an: Date = Date()) {
        guard bpm >= 25 && bpm <= 250 else { return }
        let t = an.timeIntervalSince1970
        kilit.lock()
        if t - sonAn < 2 { kilit.unlock(); return }
        sonAn = t
        bekleyen.append((t, bpm))
        let dolu = bekleyen.count >= 30
        kilit.unlock()
        if dolu { diskeYaz() }
    }

    /// Bellekteki ölçümleri dosyanın sonuna ekler (kayıt bitince / bant bırakılınca da çağrılır).
    func diskeYaz() {
        kilit.lock(); defer { kilit.unlock() }
        yazKilitli()
    }

    /// [bas, bit] aralığındaki ölçümler, tarihe göre sıralı.
    func oku(_ bas: Date, _ bit: Date) -> [(tarih: Date, bpm: Int)] {
        kilit.lock(); defer { kilit.unlock() }
        yazKilitli()
        guard let d = try? Data(contentsOf: dosya) else { return [] }
        let tum = Self.coz([UInt8](d))
        let sinir = Date().timeIntervalSince1970 - Self.saklama
        if let ilk = tum.first, ilk.0 < sinir {               // budama: 14 günden eskiler
            let kalan = tum.filter { $0.0 >= sinir }
            try? Self.kodla(kalan).write(to: dosya, options: .atomic)
        }
        let a = bas.timeIntervalSince1970, b = bit.timeIntervalSince1970
        return tum.filter { $0.0 >= a && $0.0 <= b }
            .map { (tarih: Date(timeIntervalSince1970: $0.0), bpm: $0.1) }
            .sorted { $0.tarih < $1.tarih }
    }

    private func yazKilitli() {
        guard !bekleyen.isEmpty else { return }
        let d = Self.kodla(bekleyen)
        bekleyen = []
        if FileManager.default.fileExists(atPath: dosya.path), let h = try? FileHandle(forWritingTo: dosya) {
            defer { try? h.close() }
            _ = try? h.seekToEnd()
            try? h.write(contentsOf: d)
        } else {
            try? d.write(to: dosya, options: .atomic)
        }
    }

    private static func kodla(_ k: [(Double, Int)]) -> Data {
        var d = Data(capacity: k.count * kayitBayt)
        for (t, b) in k {
            let u = t.bitPattern
            for j in 0..<8 { d.append(UInt8(truncatingIfNeeded: u >> (8 * UInt64(j)))) }
            d.append(UInt8(truncatingIfNeeded: b)); d.append(UInt8(truncatingIfNeeded: b >> 8))
        }
        return d
    }

    private static func coz(_ b: [UInt8]) -> [(Double, Int)] {
        var out: [(Double, Int)] = []
        out.reserveCapacity(b.count / kayitBayt)
        var i = 0
        while i + kayitBayt <= b.count {
            var u: UInt64 = 0
            for j in 0..<8 { u |= UInt64(b[i + j]) << (8 * UInt64(j)) }
            let t = Double(bitPattern: u)
            let bpm = Int(b[i + 8]) | (Int(b[i + 9]) << 8)
            if t.isFinite, bpm >= 25, bpm <= 250 { out.append((t, bpm)) }
            i += kayitBayt
        }
        return out
    }
}

/// Taramada bulunan bant (ayar ekranı listesi).
struct BulunanBant: Identifiable, Equatable {
    let id: UUID
    var ad: String
    var sinyal: Int          // RSSI (dBm); 127 = bilinmiyor
}

@MainActor
final class NabizKaynagi: NSObject, ObservableObject {
    static let shared = NabizKaynagi()

    // ---- SABİT ARAYÜZ (diğer parçalar buna göre yazıldı) ----
    /// Şu anki bpm (Bluetooth bandından), yoksa nil. 15 sn'den eski değer nil'e düşer.
    @Published private(set) var anlik: Int?
    /// `anlik`ın kaynağı: bant adı ("Polar H10 …") vb.; anlik nil iken nil.
    @Published private(set) var kaynakAdi: String?

    // ---- Ayar ekranı durumu ----
    enum BtDurum: Equatable { case bilinmiyor, acik, kapali, izinYok, desteklenmiyor }
    enum BantBaglanti: Equatable { case yok, bekliyor, baglaniyor, bagli }
    enum SaglikDurum: Equatable { case bilinmiyor, yok, sorulmadi, soruldu }

    @Published private(set) var btDurum: BtDurum = .bilinmiyor
    @Published private(set) var baglanti: BantBaglanti = .yok
    @Published private(set) var taraniyor = false
    @Published private(set) var bulunanlar: [BulunanBant] = []
    @Published private(set) var kayitliUUID: UUID?          // hatırlanan bant (UserDefaults)
    @Published private(set) var kayitliBantAdi: String?
    @Published private(set) var saglikDurum: SaglikDurum = .bilinmiyor
    /// 06.12 (Garmin Venu 4 dersi): çark sonsuza dek dönmesin — ekran açıkken süre dolunca SEBEP söylenir.
    enum BantSorun: Equatable { case bulunamadi, veriYok }
    @Published private(set) var sorun: BantSorun?

    // ---- iç durum ----
    private static let servis = CBUUID(string: "180D")     // Heart Rate Service
    private static let olcum = CBUUID(string: "2A37")      // Heart Rate Measurement
    private static let anahtarUUID = "nd_nabiz_bant"
    private static let anahtarAd = "nd_nabiz_bant_ad"
    private static let tazelik: TimeInterval = 15

    private var merkez: CBCentralManager?
    private var cevre: CBPeripheral?                     // bağlanılan/bağlanılacak bant (GÜÇLÜ referans şart)
    private var kesifler: [UUID: CBPeripheral] = [:]     // taramada görülenler
    private var istekKayit = false                       // Tracker: kayıt/takip uyanık
    private var istekEkran = false                       // ayar ekranı açık (canlı bpm göstermek için)
    private var taramaBekliyor = false                   // Bluetooth açılınca taramaya başla
    private var taramaNesli = 0
    private var bayatlikGorevi: Task<Void, Never>?
    private var yenidenDeneGorevi: Task<Void, Never>?
    private var sorunGorevi: Task<Void, Never>?
    private lazy var saglik: HKHealthStore? = HKHealthStore.isHealthDataAvailable() ? HKHealthStore() : nil

    private var istiyor: Bool { istekKayit || istekEkran }

    private override init() {
        super.init()
        let d = UserDefaults.standard
        if let s = d.string(forKey: Self.anahtarUUID), let u = UUID(uuidString: s) {
            kayitliUUID = u
            kayitliBantAdi = d.string(forKey: Self.anahtarAd) ?? L("Nabız bandı", "Heart rate strap")
            baglanti = .bekliyor
        }
    }

    // MARK: - Tracker kancası

    /// Kayıt/takip uyanınca true, kapanınca/beklemeye geçince false (Tracker çağırır).
    /// Ucuz ve idempotent: hatırlanan bant yoksa hiçbir şey kurmaz.
    func kayitDurumu(_ acik: Bool) {
        istekKayit = acik
        if !acik { NabizYerelKayit.shared.diskeYaz() }
        guncelleBaglanti()      // idempotent: bağlıysa/bağlanıyorsa dokunmaz, yalnız eksik adımı tamamlar
    }

    /// Ayar ekranı açılınca/kapanınca (canlı bpm göstermek için kayıt dışında da bağlanır).
    func ekranAcik(_ acik: Bool) {
        istekEkran = acik
        if !acik { taramaDurdur(); sorunTemizle() }
        if acik, kayitliUUID != nil, anlik == nil { sorunSayaci(.bulunamadi, 15) }
        if acik, merkez == nil, CBManager.authorization == .denied || CBManager.authorization == .restricted {
            btDurum = .izinYok
        }
        guncelleBaglanti()
    }

    // MARK: - Tarama / seçim

    func taramaBaslat() {
        if AppEnv.demo { return }
        guard let m = merkezHazirla(izinSor: true) else { return }
        bulunanlar = []
        kesifler = [:]
        guard m.state == .poweredOn else { taramaBekliyor = true; return }
        taramaBekliyor = false
        // Zaten sisteme (ya da başka bir uygulamaya) bağlı bantlar reklam yayınlamaz -> listeye ekle.
        for p in m.retrieveConnectedPeripherals(withServices: [Self.servis]) {
            kesfedildi(p, ad: nil, sinyal: 127)
        }
        m.scanForPeripherals(withServices: [Self.servis],
                             options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        taraniyor = true
        taramaNesli += 1
        let n = taramaNesli
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 25_000_000_000)   // 25 sn sonra kendiliğinden dur (pil)
            guard let self, self.taramaNesli == n else { return }
            self.taramaDurdur()
        }
    }

    func taramaDurdur() {
        taramaBekliyor = false
        taramaNesli += 1
        if let m = merkez, m.state == .poweredOn { m.stopScan() }
        taraniyor = false
    }

    /// Listeden bant seç: hatırla + hemen bağlan (ekran açıkken canlı bpm görünsün).
    func sec(_ b: BulunanBant) {
        if AppEnv.demo { return }
        taramaDurdur()
        if let eski = cevre, eski.identifier != b.id {
            merkez?.cancelPeripheralConnection(eski)
            cevre = nil
        }
        kayitliUUID = b.id
        kayitliBantAdi = b.ad
        UserDefaults.standard.set(b.id.uuidString, forKey: Self.anahtarUUID)
        UserDefaults.standard.set(b.ad, forKey: Self.anahtarAd)
        anlikSifirla()
        sorunTemizle()
        if let p = kesifler[b.id] { cevre = p; p.delegate = self }
        baglanti = .bekliyor
        guncelleBaglanti()
        sorunSayaci(.bulunamadi, 15)
    }

    /// "Tekrar dene": bağlantıyı baştan kur, uyarıyı kaldır, süreyi yeniden başlat.
    func yenidenDene() {
        if AppEnv.demo { return }
        sorunTemizle()
        yenidenDeneGorevi?.cancel()
        if let p = cevre, let m = merkez, m.state == .poweredOn { m.cancelPeripheralConnection(p) }
        cevre = nil
        anlikSifirla()
        baglanti = kayitliUUID == nil ? .yok : .bekliyor
        guncelleBaglanti()
        sorunSayaci(.bulunamadi, 15)
    }

    private func sorunTemizle() {
        sorunGorevi?.cancel(); sorunGorevi = nil
        if sorun != nil { sorun = nil }
    }

    /// Ekran açıkken: `sn` sonra hâlâ bağlanılamadıysa / bağlı ama ölçüm yoksa sebebi yayınla.
    private func sorunSayaci(_ tur: BantSorun, _ sn: Double) {
        guard istekEkran else { return }
        sorunGorevi?.cancel()
        sorunGorevi = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(sn * 1_000_000_000))
            guard !Task.isCancelled, let self, self.anlik == nil else { return }
            switch tur {
            case .bulunamadi:
                if self.baglanti == .bagli { self.sorunSayaci(.veriYok, 10) } else { self.sorun = .bulunamadi }
            case .veriYok:
                self.sorun = self.baglanti == .bagli ? .veriYok : .bulunamadi
            }
        }
    }

    /// Hatırlanan bandı unut ve bağlantıyı kes.
    func unut() {
        yenidenDeneGorevi?.cancel()
        sorunTemizle()
        if let p = cevre { merkez?.cancelPeripheralConnection(p) }
        cevre = nil
        kayitliUUID = nil
        kayitliBantAdi = nil
        UserDefaults.standard.removeObject(forKey: Self.anahtarUUID)
        UserDefaults.standard.removeObject(forKey: Self.anahtarAd)
        anlikSifirla()
        baglanti = .yok
    }

    // MARK: - Apple Sağlık

    /// "Apple Sağlık'a bağlan" butonu: yalnız OKUMA (nabız) izni ister.
    @discardableResult
    func saglikBaglan() async -> Bool {
        if AppEnv.demo { return false }
        guard let s = saglik, Self.saglikMetniVar else { saglikDurum = .yok; return false }
        let ok = await Self.izinIste(s)
        await saglikDurumYenile()
        return ok
    }

    /// Ayar ekranı için durum. Not: iOS OKUMA izninin verilip verilmediğini GİZLER; yalnız
    /// "soruldu mu" bilinebilir (.unnecessary = kullanıcıya daha önce soruldu).
    func saglikDurumYenile() async {
        guard let s = saglik, Self.saglikMetniVar else { saglikDurum = .yok; return }
        let st = await Self.istekDurumu(s)
        saglikDurum = (st == .unnecessary) ? .soruldu : .sorulmadi
    }

    /// O aralıktaki nabız örnekleri, tarihe göre sıralı: telefondaki bant kaydı (NabizYerelKayit)
    /// + Apple Sağlık (Apple Watch, Garmin/Polar/Whoop'un Sağlık'a yazdıkları). Sağlık izni hiç
    /// sorulmadıysa ve bant kaydı da yoksa burada sorulur (ilk ihtiyaç: video / zirve anı). Hiç yoksa [].
    func nabizlar(baslangic: Date, bitis: Date) async -> [(tarih: Date, bpm: Int)] {
        if AppEnv.demo { return [] }
        guard bitis > baslangic else { return [] }
        let yerel = NabizYerelKayit.shared.oku(baslangic, bitis)
        guard let s = saglik, Self.saglikMetniVar else { return yerel }
        let st = await Self.istekDurumu(s)
        if st == .shouldRequest {
            if !yerel.isEmpty { return yerel }       // bant verisi yetiyor: izin penceresiyle bölme
            _ = await Self.izinIste(s)
            saglikDurum = .soruldu
        }
        let hk = await Self.ornekler(s, baslangic, bitis)
        if hk.isEmpty { return yerel }
        if yerel.isEmpty { return hk }
        return (hk + yerel).sorted { $0.tarih < $1.tarih }
    }

    // MARK: - İç: bağlantı yönetimi

    /// İstek varsa hatırlanan banda bağlan (bekleyen bağlantı: bant menzile girince iOS bağlar),
    /// yoksa bağlantıyı bırak. Her yerden güvenle çağrılır.
    private func guncelleBaglanti() {
        if AppEnv.demo { return }
        guard istiyor, let uuid = kayitliUUID else { birak(); return }
        // Kendiliğinden (kayıt) kurulumda izin SORULMAZ; ekran açıkken sorulabilir (kullanıcı oradadır).
        guard let m = merkezHazirla(izinSor: istekEkran) else { return }
        guard m.state == .poweredOn else { return }       // açılınca durumDegisti() tekrar çağırır
        if cevre == nil || cevre?.identifier != uuid {
            cevre = kesifler[uuid] ?? m.retrievePeripherals(withIdentifiers: [uuid]).first
        }
        guard let p = cevre else { return }
        p.delegate = self
        switch p.state {
        case .connected:
            if baglanti != .bagli { baglanti = .bagli; p.discoverServices([Self.servis]); sorunSayaci(.veriYok, 10) }
        case .connecting:
            baglanti = .baglaniyor
        default:
            baglanti = .baglaniyor
            m.connect(p, options: nil)
        }
    }

    private func birak() {
        yenidenDeneGorevi?.cancel()
        NabizYerelKayit.shared.diskeYaz()
        if let p = cevre, p.state != .disconnected, let m = merkez, m.state == .poweredOn {
            m.cancelPeripheralConnection(p)
        }
        anlikSifirla()
        baglanti = kayitliUUID == nil ? .yok : .bekliyor
    }

    private func merkezHazirla(izinSor: Bool) -> CBCentralManager? {
        if let m = merkez { return m }
        // Info.plist'te NSBluetoothAlwaysUsageDescription yoksa CBCentralManager kurmak uygulamayı ÇÖKERTİR.
        guard Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") != nil else {
            btDurum = .desteklenmiyor; return nil
        }
        let yetki = CBManager.authorization
        if yetki == .denied || yetki == .restricted { btDurum = .izinYok; return nil }
        if yetki != .allowedAlways && !izinSor { return nil }   // izin hiç sorulmadı: sessiz kurulum YOK
        // queue: nil -> TÜM delegate callback'leri ANA kuyrukta (aşağıdaki assumeIsolated buna dayanır).
        // ShowPowerAlert false: sürüşte "Bluetooth'u aç" sistem uyarısı çıkmasın; ekran kendisi söyler.
        let m = CBCentralManager(delegate: self, queue: nil,
                                 options: [CBCentralManagerOptionShowPowerAlertKey: false])
        merkez = m
        return m
    }

    private func durumDegisti(_ st: CBManagerState) {
        switch st {
        case .poweredOn: btDurum = .acik
        case .poweredOff: btDurum = .kapali
        case .unauthorized: btDurum = .izinYok
        case .unsupported: btDurum = .desteklenmiyor
        default: btDurum = .bilinmiyor
        }
        if st == .poweredOn {
            if taramaBekliyor { taramaBaslat() }
            guncelleBaglanti()
        } else {
            taraniyor = false
            anlikSifirla()
            if baglanti == .bagli || baglanti == .baglaniyor { baglanti = kayitliUUID == nil ? .yok : .bekliyor }
        }
    }

    private func kesfedildi(_ p: CBPeripheral, ad: String?, sinyal: Int) {
        kesifler[p.identifier] = p
        let isim = p.name ?? ad ?? L("Nabız bandı", "Heart rate strap")
        if let i = bulunanlar.firstIndex(where: { $0.id == p.identifier }) {
            bulunanlar[i].sinyal = sinyal
            if p.name != nil || ad != nil { bulunanlar[i].ad = isim }
        } else {
            bulunanlar.append(BulunanBant(id: p.identifier, ad: isim, sinyal: sinyal))
        }
    }

    private func baglandi(_ p: CBPeripheral) {
        guard p.identifier == kayitliUUID else { return }
        cevre = p
        p.delegate = self
        baglanti = .bagli
        if sorun == .bulunamadi { sorun = nil }
        sorunSayaci(.veriYok, 10)                 // bağlandı ama ölçüm gelmezse (Garmin: yayın kapalı) söyle
        if let n = p.name, !n.isEmpty, kayitliBantAdi == L("Nabız bandı", "Heart rate strap") {
            kayitliBantAdi = n
            UserDefaults.standard.set(n, forKey: Self.anahtarAd)
        }
        p.discoverServices([Self.servis])
    }

    private func baglanamadi(_ p: CBPeripheral) {
        guard p.identifier == kayitliUUID else { return }
        baglanti = istiyor ? .baglaniyor : .bekliyor
        yenidenDeneGorevi?.cancel()
        yenidenDeneGorevi = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.guncelleBaglanti()
        }
    }

    private func koptu(_ p: CBPeripheral) {
        guard p.identifier == cevre?.identifier else { return }
        anlikSifirla()
        if istiyor, p.identifier == kayitliUUID, let m = merkez, m.state == .poweredOn {
            // Bekleyen bağlantı: zaman aşımı yok, bant menzile dönünce iOS kendiliğinden bağlar.
            baglanti = .baglaniyor
            m.connect(p, options: nil)
        } else {
            baglanti = kayitliUUID == nil ? .yok : .bekliyor
        }
    }

    private func servislerBulundu(_ p: CBPeripheral) {
        for s in p.services ?? [] where s.uuid == Self.servis {
            p.discoverCharacteristics([Self.olcum], for: s)
        }
    }

    private func ozelliklerBulundu(_ p: CBPeripheral, _ s: CBService) {
        for c in s.characteristics ?? [] where c.uuid == Self.olcum {
            p.setNotifyValue(true, for: c)
        }
    }

    // MARK: - İç: canlı değer

    private func olcumGeldi(_ bpm: Int) {
        if sorunGorevi != nil || sorun != nil { sorunTemizle() }
        anlik = bpm
        kaynakAdi = kayitliBantAdi ?? cevre?.name ?? L("Nabız bandı", "Heart rate strap")
        NabizSonDeger.shared.yaz(bpm)
        NabizYerelKayit.shared.ekle(bpm)
        bayatlikGorevi?.cancel()
        bayatlikGorevi = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(NabizKaynagi.tazelik * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            self.anlik = nil
            self.kaynakAdi = nil
        }
    }

    private func anlikSifirla() {
        bayatlikGorevi?.cancel()
        bayatlikGorevi = nil
        if anlik != nil { anlik = nil }
        if kaynakAdi != nil { kaynakAdi = nil }
        NabizSonDeger.shared.yaz(nil)
    }

    /// Heart Rate Measurement (0x2A37) çözümü. Bayrak baytı:
    ///  bit0 = değer biçimi (0: UInt8, 1: UInt16 little-endian)
    ///  bit1 = sensör teması algılandı, bit2 = sensör teması destekleniyor
    /// Temas destekleniyor ama YOKSA (bant göğse oturmamış) değer çöptür -> nil.
    nonisolated static func olcumCoz(_ d: Data) -> Int? {
        let b = [UInt8](d)                                  // Data dilim-indeksi tuzağı: diziye kopyala
        guard b.count >= 2 else { return nil }
        let bayrak = b[0]
        let bpm: Int
        if bayrak & 0x01 != 0 {
            guard b.count >= 3 else { return nil }
            bpm = Int(b[1]) | (Int(b[2]) << 8)
        } else {
            bpm = Int(b[1])
        }
        // 06.12: "temas yok" bayrağıyla değer ATILMAZ — bazı saat yayınları (sanal nabız) bayrağı yanlış basıyor;
        // tene değmeyen bant zaten 0 gönderir ve aşağıdaki aralık süzgeci onu eler.
        guard bpm >= 25 && bpm <= 250 else { return nil }
        return bpm
    }

    // MARK: - İç: HealthKit (aktör dışı yardımcılar — callback'ler arka kuyrukta gelir)

    private static var saglikMetniVar: Bool {
        // NSHealthShareUsageDescription yoksa requestAuthorization uygulamayı ÇÖKERTİR.
        Bundle.main.object(forInfoDictionaryKey: "NSHealthShareUsageDescription") != nil
    }

    nonisolated private static func istekDurumu(_ s: HKHealthStore) async -> HKAuthorizationRequestStatus {
        await withCheckedContinuation { (c: CheckedContinuation<HKAuthorizationRequestStatus, Never>) in
            let okunan: Set<HKObjectType> = [HKQuantityType(.heartRate)]
            s.getRequestStatusForAuthorization(toShare: [], read: okunan) { st, _ in
                c.resume(returning: st)
            }
        }
    }

    nonisolated private static func izinIste(_ s: HKHealthStore) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let okunan: Set<HKObjectType> = [HKQuantityType(.heartRate)]
            s.requestAuthorization(toShare: [], read: okunan) { ok, _ in
                c.resume(returning: ok)
            }
        }
    }

    nonisolated private static func ornekler(_ s: HKHealthStore, _ bas: Date, _ bit: Date) async -> [(tarih: Date, bpm: Int)] {
        await withCheckedContinuation { (c: CheckedContinuation<[(tarih: Date, bpm: Int)], Never>) in
            let tur = HKQuantityType(.heartRate)
            let kosul = HKQuery.predicateForSamples(withStart: bas, end: bit, options: [])
            let sira = [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)]
            let sorgu = HKSampleQuery(sampleType: tur, predicate: kosul, limit: HKObjectQueryNoLimit,
                                      sortDescriptors: sira) { _, sonuc, _ in
                let birim = HKUnit.count().unitDivided(by: HKUnit.minute())
                var out: [(tarih: Date, bpm: Int)] = []
                for o in sonuc ?? [] {
                    guard let n = o as? HKQuantitySample else { continue }
                    let v = n.quantity.doubleValue(for: birim)
                    guard v.isFinite else { continue }
                    let b = Int(v.rounded())
                    guard b >= 25 && b <= 250 else { continue }
                    out.append((tarih: n.startDate, bpm: b))
                }
                out.sort { $0.tarih < $1.tarih }
                c.resume(returning: out)
            }
            s.execute(sorgu)
        }
    }
}

// MARK: - CoreBluetooth delegate'leri
// Merkez `queue: nil` ile kuruldu -> callback'ler ANA kuyrukta gelir; bu yüzden
// MainActor.assumeIsolated güvenli (başka kuyruk asla kullanılmıyor).
extension NabizKaynagi: CBCentralManagerDelegate, CBPeripheralDelegate {
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let st = central.state
        MainActor.assumeIsolated { self.durumDegisti(st) }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                                    advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let ad = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let sinyal = RSSI.intValue
        MainActor.assumeIsolated { self.kesfedildi(peripheral, ad: ad, sinyal: sinyal) }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        MainActor.assumeIsolated { self.baglandi(peripheral) }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        MainActor.assumeIsolated { self.baglanamadi(peripheral) }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        MainActor.assumeIsolated { self.koptu(peripheral) }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        MainActor.assumeIsolated { self.servislerBulundu(peripheral) }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        MainActor.assumeIsolated { self.ozelliklerBulundu(peripheral, service) }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard error == nil, characteristic.uuid == CBUUID(string: "2A37"),
              let d = characteristic.value, let bpm = NabizKaynagi.olcumCoz(d) else { return }
        MainActor.assumeIsolated { self.olcumGeldi(bpm) }
    }
}
