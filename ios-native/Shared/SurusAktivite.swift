import ActivityKit
import Foundation

// 06.12.2026 (1.78) — KİLİT EKRANI + DİNAMİK ADA (Live Activity) ortak tipi.
// Bu dosya İKİ hedefte derlenir: MoveLog (aktiviteyi başlatır/günceller/bitirir) ve
// MoveLogWidgets (görünümü çizer). İki tarafta da AYNI tip olmak ZORUNDA: ActivityKit
// içeriği JSON olarak taşır, alan adı/tipi değişirse eklenti eski aktiviteyi çözemez.
// Herkese ücretsiz — kilit/üyelik kontrolü YOK.
struct SurusAktiviteOzellik: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var hizKmh: Double          // anlık hız (km/h, tam sayıya yuvarlanmış gelir)
        var mesafeKm: Double        // kayıt başından beri mesafe (km)
        var baslangic: Date         // Tracker.rideStart — süre sayacı eklentide Text(timerInterval:) ile akar
        var nabiz: Int?             // anlık nabız (bpm); kaynak yoksa nil -> eklenti hiç göstermez
        var bitis: Date? = nil      // kayıt bitince dolar: sayaç durur, kilit ekranında son özet kalır
    }

    /// Tracker.rideType ile birebir aynı kimlik: "moto" / "car" / "bike" / "run" / "walk"
    var tur: String
}

extension SurusAktiviteOzellik {
    /// Tür simgesi (SF Symbols) — Record.swift'teki RIDE_TYPES ile aynı eşleme.
    /// Eklentide L() yok; tür metin yerine simgeyle gösterilir (dil gerektirmez).
    var ikon: String {
        switch tur {
        case "moto": return "motorcycle"
        case "car": return "car.fill"
        case "bike": return "bicycle"
        case "run": return "figure.run"
        case "walk": return "figure.walk"
        default: return "location.fill"
        }
    }
}
