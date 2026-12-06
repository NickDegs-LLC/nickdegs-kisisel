import ActivityKit
import SwiftUI
import WidgetKit

// 06.12.2026 (1.78) — MOVE LOG KİLİT EKRANI + DİNAMİK ADA (Live Activity).
// Kayıt sürerken: hız, mesafe, süre (canlı sayaç), varsa nabız. Herkese ücretsiz.
// Veriyi uygulama (Sources/CanliAktivite.swift) ActivityKit ile basar; bu eklenti yalnız ÇİZER.
// Eklentide L() yok: metin yerine simge + evrensel birimler (km/h, km, bpm) kullanılır,
// sayılar cihaz yerel ayarıyla biçimlenir. Metinlerde emoji YOK.

// Marka rengi — ana uygulamadaki Brand.accent / Brand.accent2 (Sources/Glass.swift) ile AYNI ton.
private enum Marka {
    static let vurgu = Color(red: 0.04, green: 0.52, blue: 1.0)
    static let vurgu2 = Color(red: 0.37, green: 0.36, blue: 0.90)
    static var gradyan: LinearGradient {
        LinearGradient(colors: [vurgu, vurgu2], startPoint: .topLeading, endPoint: .bottomTrailing)
    }
}

private enum Bicim {
    /// Hız: tam sayı km/h
    static func hiz(_ v: Double) -> String {
        guard v.isFinite else { return "0" }        // Int(NaN/sonsuz) çöker — eklenti hiç çökmesin
        return String(Int(min(999, max(0, v)).rounded()))
    }
    /// Mesafe: 100 km altı 1 ondalık, üstü tam sayı (ondalık ayırıcı cihaz diline göre)
    static func km(_ v: Double) -> String {
        let x = max(0, v)
        return x.formatted(.number.precision(.fractionLength(x < 100 ? 1 : 0)))
    }
}

@main
struct MoveLogWidgetsBundle: WidgetBundle {
    var body: some Widget {
        SurusCanliAktivite()
    }
}

struct SurusCanliAktivite: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SurusAktiviteOzellik.self) { context in
            KilitEkraniGorunumu(context: context)
                .activityBackgroundTint(Color.black.opacity(0.62))
                .activitySystemActionForegroundColor(Marka.vurgu)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AdaSol(context: context)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    AdaSag(context: context)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    AdaAlt(context: context)
                }
            } compactLeading: {
                Image(systemName: context.attributes.ikon)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Marka.vurgu)
            } compactTrailing: {
                KompaktHiz(context: context)
            } minimal: {
                MinimalHiz(context: context)
            }
            .keylineTint(Marka.vurgu)
        }
    }
}

// MARK: - Parçalar

/// Süre sayacı: başlangıçtan beri akar; kayıt bitince (bitis) durur.
/// Üst sınır 12 sa: iOS canlı aktiviteyi zaten en geç 8 sa'te bitirir; sınır sayacın genişliğini de dizginler.
private struct SureSayaci: View {
    let s: SurusAktiviteOzellik.ContentState
    var body: some View {
        let ust = s.baslangic.addingTimeInterval(12 * 3600)
        let dur = s.bitis.map { min(max($0, s.baslangic), ust) }
        Text(timerInterval: s.baslangic...ust, pauseTime: dur, countsDown: false)
            .monospacedDigit()
    }
}

/// Hız sayısı. Kayıt bittiyse bayrak simgesi; veri eskidiyse (uygulama sustu) "--".
private struct HizDegeri: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var boyut: CGFloat
    var body: some View {
        if context.state.bitis != nil {
            Image(systemName: "flag.checkered")
                .font(.system(size: boyut * 0.7, weight: .semibold))
        } else {
            Text(verbatim: context.isStale ? "--" : Bicim.hiz(context.state.hizKmh))
                .font(.system(size: boyut, weight: .bold, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .contentTransition(.numericText())
        }
    }
}

/// Tür rozeti: marka gradyanlı daire içinde tür simgesi.
private struct TurRozeti: View {
    let ikon: String
    var boyut: CGFloat
    var body: some View {
        Image(systemName: ikon)
            .font(.system(size: boyut * 0.48, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: boyut, height: boyut)
            .background(Marka.gradyan, in: Circle())
    }
}

/// Simge + değer + birim (mesafe, nabız)
private struct OlcuEtiketi: View {
    let ikon: String
    let deger: String
    let birim: String
    let renk: Color
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Image(systemName: ikon)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(renk)
            Text(verbatim: deger)
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.white)
            Text(verbatim: birim)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.white.opacity(0.7))
        }
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }
}

// MARK: - Kilit ekranı / bildirim afişi

private struct KilitEkraniGorunumu: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        let s = context.state
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TurRozeti(ikon: context.attributes.ikon, boyut: 28)
                Text(verbatim: "Move Log")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.92))
                if context.isStale && s.bitis == nil {
                    Image(systemName: "location.slash")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.6))
                }
                Spacer(minLength: 8)
                Image(systemName: "timer")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Marka.vurgu)
                SureSayaci(s: s)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.trailing)
                    .frame(width: 84, alignment: .trailing)
            }
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    HizDegeri(context: context, boyut: 44)
                        .foregroundStyle(.white)
                    if s.bitis == nil {
                        Text(verbatim: "km/h")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.7))
                    }
                }
                Spacer(minLength: 12)
                OlcuEtiketi(ikon: "road.lanes", deger: Bicim.km(s.mesafeKm), birim: "km", renk: Marka.vurgu)
                if let n = s.nabiz, n > 0, s.bitis == nil {
                    OlcuEtiketi(ikon: "heart.fill", deger: "\(n)", birim: "bpm", renk: .red)
                        .padding(.leading, 14)
                }
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
    }
}

// MARK: - Dinamik Ada (açık hâl)

/// Sol: büyük hız
private struct AdaSol: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        VStack(alignment: .leading, spacing: -2) {
            HizDegeri(context: context, boyut: 34)
                .foregroundStyle(.white)
            if context.state.bitis == nil {
                Text(verbatim: "km/h")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.leading, 6)
    }
}

/// Sağ: mesafe
private struct AdaSag: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        VStack(alignment: .trailing, spacing: -2) {
            Text(verbatim: Bicim.km(context.state.mesafeKm))
                .font(.system(size: 34, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
            Text(verbatim: "km")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
        }
        .padding(.trailing, 6)
    }
}

/// Alt şerit: tür + süre sayacı + (varsa) nabız
private struct AdaAlt: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        let s = context.state
        HStack(spacing: 8) {
            TurRozeti(ikon: context.attributes.ikon, boyut: 24)
            Image(systemName: "timer")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Marka.vurgu)
            SureSayaci(s: s)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 84, alignment: .leading)
            Spacer(minLength: 4)
            if let n = s.nabiz, n > 0, s.bitis == nil {
                Image(systemName: "heart.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.red)
                Text(verbatim: "\(n)")
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(.white)
                Text(verbatim: "bpm")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 6)
    }
}

// MARK: - Dinamik Ada (kompakt / minimal)

private struct KompaktHiz: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        if context.state.bitis != nil {
            Image(systemName: "flag.checkered")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(verbatim: context.isStale ? "--" : Bicim.hiz(context.state.hizKmh))
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(.white)
                Text(verbatim: "km/h")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .lineLimit(1)
        }
    }
}

private struct MinimalHiz: View {
    let context: ActivityViewContext<SurusAktiviteOzellik>
    var body: some View {
        if context.state.bitis != nil || context.isStale {
            Image(systemName: context.attributes.ikon)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Marka.vurgu)
        } else {
            Text(verbatim: Bicim.hiz(context.state.hizKmh))
                .font(.system(size: 13, weight: .bold, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.5)
                .foregroundStyle(Marka.vurgu)
        }
    }
}
