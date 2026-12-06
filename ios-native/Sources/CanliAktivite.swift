import ActivityKit
import Combine
import CoreLocation
import Foundation
import UIKit

// 06.12.2026 (1.78) — KİLİT EKRANI + DİNAMİK ADA (Live Activity) yöneticisi. Herkese ücretsiz.
//
// Tracker'a DOKUNMAZ, yalnız @Published değerlerini GÖZLER:
//   recording  -> true: aktivite aç (Activity.request) · false: bitir (end, dismissalPolicy .default)
//   rideStart  -> süre sayacının başlangıcı (eklenti Text(timerInterval:) ile kendisi sayar)
//   rideType   -> tür simgesi (kayıt ortasında değişirse aktivite yeni türle yeniden açılır)
// Tracker anlık hız/mesafe YAYINLAMIYOR (06.12 itibarıyla yalnız TEŞHİS sayaçları var) — bu yüzden
// hız/mesafe, YALNIZ KAYIT SÜRERKEN açık duran hafif bir ölçücüyle (CanliKonumOlcer) hesaplanır.
// Kayıt bitince ölçücü durur ve arka plan konum bayrağını kapatır (Dinamik Ada'daki ok 7/24 yanmasın).
// Nabız: NabizKaynagi.shared.anlik (Bluetooth bant / Sağlık / Saat — ayrı dosya).
// Güncelleme en fazla ~5 sn'de bir; değer değişmiyorsa dakikada bir tazelenir (eskime tarihi için).
// DEMO (mağaza görseli) modunda hiç başlamaz.
@MainActor
final class CanliAktivite {
    static let shared = CanliAktivite()

    private var basladi = false
    private var iptaller = Set<AnyCancellable>()
    private var aktivite: Activity<SurusAktiviteOzellik>?
    private lazy var olcer = CanliKonumOlcer()

    // Son bilinen değerler (eklentiye giden durum bunlardan kurulur)
    private var kayitta = false
    private var baslangic = Date()
    private var hiz: Double = 0
    private var mesafe: Double = 0
    private var nabiz: Int?

    // Kısma: en fazla `aralik` sn'de bir güncelle; değişmeyen durumu `tazeleme` sn'de bir yeniden bas.
    private let aralik: TimeInterval = 5
    private let tazeleme: TimeInterval = 60
    /// Bu kadar sn güncelleme gelmezse eklenti "eski veri" görünümüne geçer (uygulama kapandı / GPS yok).
    private let eskime: TimeInterval = 180
    private var sonGonderim = Date.distantPast
    private var sonDurum: SurusAktiviteOzellik.ContentState?
    private var gecikmeli: Task<Void, Never>?

    private init() {}

    /// Uygulama açılışında BİR KEZ çağrılır (App.swift). Tekrar çağrılması zararsızdır.
    func baslat() {
        guard !basladi, !AppEnv.demo else { return }
        basladi = true

        // Açılışta kalmış eski aktiviteleri temizle: kayıt durumu kalıcı değil (uygulama kapanınca
        // recording=false başlar) -> önceki oturumdan kalan aktivite artık sahipsizdir.
        let eskiler = Activity<SurusAktiviteOzellik>.activities
        if !eskiler.isEmpty {
            Task {
                for a in eskiler { await a.end(nil, dismissalPolicy: .immediate) }
            }
        }

        let t = Tracker.shared
        // receive(on: main): @Published willSet'te yayınlar; ana kuyruğa ertelemek, startRide()'ın
        // aynı blokta yazdığı rideType/rideStart değerlerinin okunurken GÜNCEL olmasını sağlar.
        // sink kapanışları @Sendable DEĞİL -> bu @MainActor metodun yalıtımını miras alır (ana aktörde koşar).
        t.$recording
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] kayit in self?.kayitDegisti(kayit) }
            .store(in: &iptaller)

        t.$rideType
            .removeDuplicates()
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] tur in self?.turDegisti(tur) }
            .store(in: &iptaller)

        olcer.$olcum
            .receive(on: DispatchQueue.main)
            .sink { [weak self] o in self?.olcumGeldi(o) }
            .store(in: &iptaller)

        NabizKaynagi.shared.$anlik
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] n in self?.nabizGeldi(n) }
            .store(in: &iptaller)

        // Kayıt arka planda başladıysa (RecordBar önce ağdan cihaz bilgisini bekler) Activity.request
        // reddedilmiş olabilir; ya da kullanıcı Canlı Etkinlikler'i kayıt sırasında açtı -> öne gelince tekrar dene.
        NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.oneGeldi() }
            .store(in: &iptaller)
    }

    // MARK: - Olaylar

    private func kayitDegisti(_ kayit: Bool) {
        kayitta = kayit
        if kayit { ac() } else { kapat() }
    }

    private func turDegisti(_ tur: String) {
        // Tür menüden sonradan değişti: öznitelik (tur) değiştirilemez -> eskiyi hemen kapat, yenisini aç.
        // (Menü uygulama ÖNDEYKEN kullanılır; Activity.request yalnız önde çalışır.)
        guard kayitta, let eski = aktivite, eski.attributes.tur != tur else { return }
        aktivite = nil
        gecikmeli?.cancel(); gecikmeli = nil
        Task { await eski.end(nil, dismissalPolicy: .immediate) }
        if !iste(tur: tur) { olcer.dur() }
    }

    private func olcumGeldi(_ o: CanliOlcum) {
        guard kayitta else { return }
        hiz = o.hizKmh.rounded()
        mesafe = (o.mesafeKm * 100).rounded() / 100
        degisti()
    }

    private func nabizGeldi(_ n: Int?) {
        nabiz = (n ?? 0) > 0 ? n : nil
        degisti()
    }

    private func oneGeldi() {
        // Yalnız HİÇ açılamamış aktivite yeniden denenir; kullanıcının kaydırıp kapattığına dokunulmaz.
        guard kayitta, aktivite == nil, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        olcer.basla()                 // zaten çalışıyorsa dokunmaz (mesafe sıfırlanmaz)
        if !iste(tur: Tracker.shared.rideType) { olcer.dur() }
    }

    // MARK: - Aktivite yaşam döngüsü

    private func ac() {
        guard aktivite == nil else { return }
        baslangic = Tracker.shared.rideStart ?? Date()
        hiz = 0; mesafe = 0; sonDurum = nil
        // Canlı Etkinlikler kapalıysa ölçücü hiç açılmaz. Açıksa ölçücü istek BAŞARISIZ olsa da çalışır:
        // uygulama öne gelince (oneGeldi) aktivite açıldığında mesafe kayıt başından sayılmış olur.
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        olcer.basla()
        iste(tur: Tracker.shared.rideType)
    }

    /// Activity.request — yalnız kullanıcı Canlı Etkinlikler'i açık tutuyorsa.
    @discardableResult
    private func iste(tur: String) -> Bool {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
        let durum = guncelDurum()
        do {
            aktivite = try Activity<SurusAktiviteOzellik>.request(
                attributes: SurusAktiviteOzellik(tur: tur),
                content: ActivityContent(state: durum, staleDate: Date().addingTimeInterval(eskime)),
                pushType: nil)
            sonGonderim = Date()
            sonDurum = durum
            return true
        } catch {
            aktivite = nil
            return false
        }
    }

    private func kapat() {
        olcer.dur()
        gecikmeli?.cancel(); gecikmeli = nil
        guard let a = aktivite else { return }
        aktivite = nil
        var son = guncelDurum()
        son.hizKmh = 0
        son.bitis = Date()            // eklentide sayaç durur, bayrak simgesi çıkar
        let icerik = ActivityContent(state: son, staleDate: nil)
        Task { await a.end(icerik, dismissalPolicy: .default) }
        sonDurum = nil
    }

    // MARK: - Güncelleme (kısmalı)

    private func guncelDurum() -> SurusAktiviteOzellik.ContentState {
        SurusAktiviteOzellik.ContentState(hizKmh: hiz, mesafeKm: mesafe, baslangic: baslangic, nabiz: nabiz)
    }

    private func degisti() {
        guard aktivite != nil else { return }
        let gecen = Date().timeIntervalSince(sonGonderim)
        // Değişiklik yoksa yalnız dakikada bir tazele (eskime tarihi ileri itilsin, "--" görünmesin)
        if guncelDurum() == sonDurum && gecen < tazeleme { return }
        if gecen >= aralik { gonder(); return }
        guard gecikmeli == nil else { return }     // zaten bekleyen bir gönderim var
        let bekle = min(aralik, max(0.2, aralik - gecen))   // saat geri alınsa da en fazla `aralik`
        gecikmeli = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(bekle * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.gecikmeli = nil
            self?.gonder()
        }
    }

    private func gonder() {
        guard let a = aktivite else { return }
        gecikmeli?.cancel(); gecikmeli = nil
        let durum = guncelDurum()
        sonGonderim = Date()
        sonDurum = durum
        let icerik = ActivityContent(state: durum, staleDate: Date().addingTimeInterval(eskime))
        Task { await a.update(icerik) }
    }
}

// MARK: - Canlı hız/mesafe ölçücü (yalnız kayıt sürerken açık)

struct CanliOlcum: Equatable {
    var hizKmh: Double
    var mesafeKm: Double
}

/// Kayıt süresince ayrı bir CLLocationManager ile anlık hız ve toplam mesafeyi ölçer.
/// İzin İSTEMEZ (izni Tracker yönetir); izin yoksa sessizce veri gelmez.
/// Her geçerli fix'te `olcum` yayınlanır (değer aynı olsa da) -> yönetici dakikada bir tazeleyebilir.
final class CanliKonumOlcer: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published private(set) var olcum = CanliOlcum(hizKmh: 0, mesafeKm: 0)

    private let mgr = CLLocationManager()
    private var calisiyor = false
    private var son: CLLocation?        // son kabul edilen fix (ışınlanma süzgeci + yedek hız)
    private var capa: CLLocation?       // mesafe çapası: titreşim birikmesin diye adım eşiği aşılınca ilerler
    private var metre: Double = 0

    override init() {
        super.init()
        mgr.delegate = self
        mgr.desiredAccuracy = kCLLocationAccuracyBest
        mgr.distanceFilter = kCLDistanceFilterNone   // dururken de fix gelsin (hız 0'a insin)
        mgr.pausesLocationUpdatesAutomatically = false
        mgr.activityType = .otherNavigation
    }

    func basla() {
        guard !calisiyor else { return }
        calisiyor = true
        son = nil; capa = nil; metre = 0
        olcum = CanliOlcum(hizKmh: 0, mesafeKm: 0)
        // allowsBackgroundLocationUpdates yalnız UIBackgroundModes=location varsa (yoksa çöker) — Tracker ile aynı kural
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        if modes.contains("location") {
            mgr.allowsBackgroundLocationUpdates = true
            mgr.showsBackgroundLocationIndicator = true
        }
        mgr.startUpdatingLocation()
    }

    func dur() {
        guard calisiyor else { return }
        calisiyor = false
        mgr.stopUpdatingLocation()
        // 18.09 dersi: GPS dururken arka plan bayrağı da kapanır — sistemde ok yakacak kayıt kalmasın.
        mgr.allowsBackgroundLocationUpdates = false
    }

    func locationManager(_ m: CLLocationManager, didUpdateLocations locs: [CLLocation]) {
        guard calisiyor else { return }
        for loc in locs { isle(loc) }
    }

    func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {}

    private func isle(_ loc: CLLocation) {
        // Tracker ile aynı süzgeç: kötü doğruluk / bayat fix / ışınlanma (>252 km/h) atılır
        guard loc.horizontalAccuracy > 0, loc.horizontalAccuracy <= 100,
              loc.timestamp.timeIntervalSinceNow > -15 else { return }
        var yedekHiz: Double = 0
        if let p = son {
            let dt = loc.timestamp.timeIntervalSince(p.timestamp)
            let d = loc.distance(from: p)
            if dt > 0 {
                if d / dt > 70 { return }
                yedekHiz = d / dt
            }
        }
        son = loc

        // Mesafe: hareket varken 10 m adım, dururken doğruluk kadar adım (titreşim birikmez)
        if let c = capa {
            let d = loc.distance(from: c)
            let esik = loc.speed > 1 ? 10 : max(10, loc.horizontalAccuracy)
            if d >= esik { metre += d; capa = loc }
        } else {
            capa = loc
        }

        let ms = loc.speed >= 0 ? loc.speed : yedekHiz
        var kmh = ms * 3.6
        if !kmh.isFinite || kmh < 1 { kmh = 0 }
        olcum = CanliOlcum(hizKmh: kmh, mesafeKm: metre / 1000)
    }
}
