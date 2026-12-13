// grup6 — api/iap + api/integrity + api/attest + api/local-renders + api/groupvideo +
//         api/routes (main.py birebir) + App Store/Play sunucu-sunucu bildirimleri
//         18.09: api/safety (güvenli sürüş / 'eve sağ salim vardım') KALDIRILDI
//         (sözleşme: cf/contracts/grup6.json; bildirim uçları yeni)
//
// Kapsanan uçlar (TAM yol; mount kökü '/'):
//   POST   /api/iap/verify          — StoreKit2 JWS: WebCrypto ES256 + elle x5c zincir doğrulama (pinli Apple Root G3)
//   POST   /api/iap/google          — Play abonelik: SA RS256 JWT (WebCrypto) + androidpublisher fetch
//   POST   /api/iap/google/boost    — Play consumable; idempotensi anahtarı orderId; sku encodeURIComponent'li
//   POST   /api/iap/apple/bildirim  — App Store Server Notifications V2 (auth YOK; JWS + pinli Root G3)
//   POST   /api/iap/google/bildirim — Play RTDN Pub/Sub push (OIDC Bearer; JWKS jwks:google)
//   GET    /api/integrity/nonce     — KV integrity_nonce:{uid} (TTL 600)
//   POST   /api/integrity           — Play Integrity decode; FAIL-OPEN; sayaçlar D1 integrity_stats
//   GET    /api/attest/challenge    — KV attest_challenge:{uid} (TTL 600)
//   POST   /api/attest              — App Attest: elle CBOR + x509 zincir + OID nonce; FAIL-OPEN; attest_key KORUNUR
//   GET    /api/local-renders       — KV yerelq:{uid} listesi + users.yerel_son damgası (saatte 1)
//   POST   /api/local-renders/done  — KV yerelq listesinden from kaydını sil
//   GET    /api/groupvideo          — prefs_json.group_video (varsayılan 'both')
//   PUT    /api/groupvideo          — whitelist both|group|solo
//   POST   /api/routes/share        — IDOR: sahiplik ihlali 404; kulüp > kişi; push → KV push:bekleyen
//   GET    /api/routes/shared       — shared_route_targets indeksli gelen kutusu (en yeni 50)
//
// Depo eşlemeleri (cf_mapping):
//   adminq → KV 'adminq:bekleyen:{ms}' (grup3 ile aynı)   pushq → KV 'push:bekleyen:{ms}_{hex}'   (Faz 3'te gerçek iletim)
//   yerelq/{u}.json → KV 'yerelq:{uid}' (ÜRETİCİ hâlâ sunucudaki activity-detect — senkron gerekir, dönüş notuna bkz)
//   INTEGRITY_ENFORCE / APPATTEST_ENFORCE → KV 'config:INTEGRITY_ENFORCE' / 'config:APPATTEST_ENFORCE' == '1'
//   /opt/movelog/data/sv-kapali bayrağı  → lib/ortak svKapali (tek KV anahtarı 'sv_off'; varlık = kapalı)
//   integrity_stats.db (sqlite)          → D1 integrity_stats (CREATE IF NOT EXISTS — migration'da yok, Python gibi kendi açar)
//   google-play-admin.json               → wrangler secret GOOGLE_SA_JSON (Env tipinde YOK — yerel cast, çekirdek nota bkz)

import { Hono } from 'hono'
import type { Context } from 'hono'
import type { AppEnv, Env } from '../lib/env'
import { authUser, b64uDecode, b64uEncode } from '../lib/auth'
import { getUser, jsonGet, jsonSet, simdi } from '../lib/db'
import { Hata, hata } from '../lib/hata'
import { adminq as adminqLib, pushq as pushqLib, svKapali } from '../lib/ortak'
import { jwksGetir, rs256Dogrula } from './grup3'
import {
  abonelikUygula, appleAboneDurum, bildirimKararOku, bildirimKaydet, bildirimTekrar,
  googleAboneDurum, kullaniciAdi,
} from '../lib/iap-abonelik'

const g = new Hono<AppEnv>()
const enc = new TextEncoder()
const td = new TextDecoder()

// ---------------------------------------------------------------------------
// Sabitler (main.py:1470-1482, 1594-1595, 1653, 1786)
// ---------------------------------------------------------------------------
const IAP_BUNDLE_ID = 'com.nickdegs.kisisel'
const BOOST_2X_ID = 'com.nickdegs.kisisel.boost.daily2x'
// 18.09: Street View paketi kimlikleri KALDIRILDI — sokak modu uygulamadan cikti.
const VIDEO_IDS: Record<string, number> = { 'com.nickdegs.kisisel.video.uclu': 3, 'com.nickdegs.kisisel.video.besli': 5 }
// 18.09: Ultra katmani kaldirildi AMA kimlikler SUB_IDS'te MIRAS olarak KALIYOR — ucusta bir
// Ultra yenilemesi 'bilinmeyen urun' 400'une dusup Premium'u kapatmasin. Ultra AYRICALIGI yok.
const ULTRA_IDS = new Set(['com.nickdegs.kisisel.ultra.monthly', 'com.nickdegs.kisisel.ultra.yearly'])
const SUB_IDS = new Set(['com.nickdegs.kisisel.premium.monthly', 'com.nickdegs.kisisel.premium.yearly', ...ULTRA_IDS])
const ANDROID_PKG = 'com.nickdegs.movelog'
// İnceleme hesapları DOKUNMA = appreview/appreview2 — lib/iap-abonelik.ts (cron premium-suresi.ts ile AYNEN aynı)
const ANDROID_BOOST_SKU = 'boost_daily2x'
// ANDROID TÜKETİLEBİLİR PAKETLER (Android 1.61, 2026-08-31) — main.py'de YOKTU (Google dalında yalnız
// boost vardı). Apple ürünlerinin Play karşılıkları; adlar birebir eşlenik (…video.uclu → video_uclu).
// GÜVENLİK: sku istemciden gelir ama Google purchases.products doğrulaması token'ı ÜRÜNE bağlar —
// sahte sku ile başka ürünün hakkı alınamaz (Google 400 döner, aşağıda 'satın alma doğrulanamadı').
const ANDROID_VIDEO_IDS: Record<string, number> = { video_uclu: 3, video_besli: 5 }

// Apple Root CA - G3 (pinli, main.py:1486) — StoreKit2 JWS zinciri buna kadar doğrulanır
const APPLE_ROOT_G3_B64 =
  'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA=='

// Apple App Attest Root CA (pinli, main.py:1784-1785)
const APPATTEST_ROOT_B64 =
  'MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYwJAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwKQXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNaFw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlvbiBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdhNbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9auYen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYwCgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijVoyFraWVIyd/dganmrduC1bmTBGwD'

// Env'de HENÜZ tanımlı olmayan sırlar/ayarlar (çekirdek env.ts'e eklenmeli — kural 5: lib düzenlenmedi)
type EkSirlar = { GOOGLE_SA_JSON?: string; APPATTEST_APPID?: string }
const ekSir = (env: Env): EkSirlar => env as unknown as EkSirlar
const appAttestAppId = (env: Env): string => ekSir(env).APPATTEST_APPID || 'SZF4T3P583.' + IAP_BUNDLE_ID

// ---------------------------------------------------------------------------
// Python semantiği yardımcıları
// ---------------------------------------------------------------------------
/** Python str(x) eşleniği: undefined → varsayılan (dict.get), None → 'None', bool → 'True'/'False'. */
function pyStr(v: unknown, varsayilan = ''): string {
  if (v === undefined) return varsayilan
  if (v === null) return 'None'
  if (v === true) return 'True'
  if (v === false) return 'False'
  return String(v)
}

/** Python truthiness: None/''/0/False/boş liste/boş dict → false. */
function pyTruthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === '' || v === 0) return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v as object).length > 0
  return true
}

/** `payload.get("x") or {}` deseni: nesne değilse boş nesne. */
function nesne(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/** FastAPI `body: dict = Body(...)` eşleniği: JSON değilse / dict değilse 422 (FastAPI detay listesi). */
async function bodyAl(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let v: unknown
  try {
    v = await c.req.json()
  } catch {
    throw new Hata(422, [{ type: 'json_invalid', loc: ['body', 0], msg: 'JSON decode error', input: {}, ctx: { error: 'Expecting value' } }])
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    throw new Hata(422, [{ type: 'dict_type', loc: ['body'], msg: 'Input should be a valid dictionary', input: v ?? null }])
  return v as Record<string, unknown>
}

function gunUTC(): string {
  return new Date().toISOString().slice(0, 10)   // ölçüldü: container TZ'siz = UTC → gün sınırı kaymaz
}

/** Python time.strftime("%d.%m.%Y %H:%M", localtime) eşleniği (localtime fiilen UTC — sözleşme notu). */
function tarihStrUTC(epochSn: number): string {
  const d = new Date(epochSn * 1000)
  const p2 = (n: number) => String(n).padStart(2, '0')
  return `${p2(d.getUTCDate())}.${p2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`
}

function hexRasgele(bayt: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bayt))
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

/** secrets.token_urlsafe(24) eşleniği (24 rasgele bayt → padding'siz base64url). */
const tokenUrlsafe24 = () => b64uEncode(crypto.getRandomValues(new Uint8Array(24)))

function stdB64Decode(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function stdB64Encode(b: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i])
  return btoa(bin)
}

function baytEsit(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** `ig in hay` (bytes containment) eşleniği. */
function altDiziVar(hay: Uint8Array, ig: Uint8Array): boolean {
  dis: for (let i = 0; i + ig.length <= hay.length; i++) {
    for (let j = 0; j < ig.length; j++) if (hay[i + j] !== ig[j]) continue dis
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Kuyruk/bayrak yardımcıları (gölge mod: KV; Faz 3'te gerçek iletim/Queue)
// NOT: adminq/pushq/profileOf birden çok grubun ihtiyacı — lib'e taşınmalı (dönüş notu).
// ---------------------------------------------------------------------------
/** main.py _adminq eşleniği — lib/ortak adminq'ya devredildi (bütünleştirme 08-30). */
async function adminq(env: Env, msg: string): Promise<void> {
  await adminqLib(env, msg)
}

/** main.py _pushq eşleniği — lib/ortak pushq'ya devredildi (bütünleştirme 08-30). */
async function pushq(env: Env, user: string, title: string, body: string, route?: string): Promise<void> {
  await pushqLib(env, user, title, body, route)
}

/** KV '1' bayrağı (INTEGRITY_ENFORCE / APPATTEST_ENFORCE) — okunamazsa KAPALI tarafta kal. */
async function kvBayrak(env: Env, ad: string): Promise<boolean> {
  try {
    return (await env.KV.get('config:' + ad)) === '1'
  } catch {
    return false
  }
}

/** KV'de tutulan tek-kullanımlık nonce/challenge kaydı {n, ts}. */
async function kvNonceOku(env: Env, anahtar: string): Promise<{ n: string; ts: number } | null> {
  try {
    const raw = await env.KV.get(anahtar)
    if (!raw) return null
    const v = JSON.parse(raw) as { n?: unknown; ts?: unknown }
    if (typeof v?.n === 'string' && typeof v?.ts === 'number') return { n: v.n, ts: v.ts }
    return null
  } catch {
    return null
  }
}

/** profiles setdefault eşleniği: users satırı yoksa boş satır aç (tv=0, varsayılan kolonlar). */
async function kullaniciGarantile(db: D1Database, uid: string): Promise<void> {
  const ts = simdi()
  await db.prepare('INSERT INTO users (uid, created_at, updated_at) VALUES (?1, ?2, ?2) ON CONFLICT(uid) DO NOTHING')
    .bind(uid, ts).run()
}

/** main.py _att_stat eşleniği: doğrulama denemesini D1'de say; HER hata yutulur (akış bozulmaz).
 *  Tablo migration'da YOK — Python'daki sqlite gibi burada CREATE IF NOT EXISTS ile açılır. */
async function attStat(db: D1Database, plat: string, sonuc: string): Promise<void> {
  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS integrity_stats (gun TEXT, plat TEXT, sonuc TEXT, adet INTEGER, PRIMARY KEY (gun, plat, sonuc))').run()
    await db.prepare(
      'INSERT INTO integrity_stats (gun, plat, sonuc, adet) VALUES (?1, ?2, ?3, 1) ' +
      'ON CONFLICT(gun, plat, sonuc) DO UPDATE SET adet = adet + 1')
      .bind(gunUTC(), plat, sonuc).run()
  } catch (e) {
    console.log('att_stat hata:', String(e).slice(0, 80))
  }
}

/** Abone/üye sayımı (adminq metinleri için; main.py:1553-1554 deseni). */
async function uyeSay(db: D1Database): Promise<{ n: number; abone: number }> {
  const r = await db.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN premium = 1 THEN 1 ELSE 0 END) AS abone FROM users')
    .first<{ n: number; abone: number | null }>()
  return { n: Number(r?.n ?? 0), abone: Number(r?.abone ?? 0) }
}

// ---------------------------------------------------------------------------
// _profile_of eşleniği (main.py:1389-1407) — buddy_profile / gönderen adı için
// ---------------------------------------------------------------------------
async function profileOf(env: Env, db: D1Database, u: string): Promise<Record<string, unknown>> {
  const p = await getUser(db, u)
  let avatar: unknown = null
  if (p?.avatar_json) {
    try { avatar = JSON.parse(p.avatar_json) } catch { avatar = null }
  }
  const adminHam = !!Number(p?.admin ?? 0)
  // 18.09: ultra / sokak_hak / free_tactical alanlari kaldirildi (Ultra katmani + sokak modu cikti).
  const svOff = await svKapali(env)   // tek KV anahtarı 'sv_off' (lib/ortak; bütünleştirme 08-30)
  return {
    username: u,
    name: pyTruthy(p?.name) ? String(p!.name) : u,
    handle: pyTruthy(p?.handle) ? String(p!.handle) : '',
    avatar: pyTruthy(avatar) ? avatar : { type: 'initials' },
    premium: !!Number(p?.premium ?? 0),
    pro: !!Number((p as Record<string, unknown> | null)?.pro ?? 0),   // 05.11.2026: Move Log Pro (tek seferlik)
    sv_off: svOff,                                     // /opt/movelog/data/sv-kapali → KV bayrağı
    video_hak: Math.trunc(Number(p?.video_hak ?? 0) || 0),
    // ⚠️ SABİT false — 19.09'da GERİ KONDU. iOS `Profile` struct'ında `ultra` ZORUNLU alan;
    // Swift'in sentezlediği Codable çözücüsü VARSAYILAN DEĞERİ KULLANMAZ, eksik anahtarda
    // fırlatır -> profilin TAMAMI çözülemez (kullanıcı adı + avatar kaybolur, 1.67 dahil).
    ultra: false,
    sokak_hediye: false,                               // her zaman False (main.py:1400-1405)
    admin: adminHam,
  }
}

// ---------------------------------------------------------------------------
// DER / X.509 / ECDSA yardımcıları (WebCrypto — cryptography kütüphanesinin eşleniği)
// ---------------------------------------------------------------------------
type DerEl = { tag: number; bas: number; icBas: number; icSon: number }

function derEl(b: Uint8Array, off: number): DerEl {
  if (off + 2 > b.length) throw new Error('der: eof')
  const tag = b[off]
  let i = off + 1
  let len = b[i++]
  if (len & 0x80) {
    const n = len & 0x7f
    if (n === 0 || n > 4) throw new Error('der: uzunluk bicimi')
    len = 0
    for (let k = 0; k < n; k++) len = len * 256 + b[i++]
  }
  if (i + len > b.length) throw new Error('der: tasma')
  return { tag, bas: off, icBas: i, icSon: i + len }
}

function derCocuklar(b: Uint8Array, el: DerEl): DerEl[] {
  const out: DerEl[] = []
  let off = el.icBas
  while (off < el.icSon) {
    const c = derEl(b, off)
    out.push(c)
    off = c.icSon
  }
  return out
}

const derButun = (b: Uint8Array, el: DerEl) => b.subarray(el.bas, el.icSon)   // tag+uzunluk+içerik
const derIc = (b: Uint8Array, el: DerEl) => b.subarray(el.icBas, el.icSon)    // yalnız içerik

const OID_ECDSA_SHA256 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
const OID_ECDSA_SHA384 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03])
const OID_ECDSA_SHA512 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04])
const OID_EGRI_P256 = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])
const OID_EGRI_P384 = new Uint8Array([0x2b, 0x81, 0x04, 0x00, 0x22])
const OID_EGRI_P521 = new Uint8Array([0x2b, 0x81, 0x04, 0x00, 0x23])
const OID_APPATTEST_NONCE = new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x08, 0x02])  // 1.2.840.113635.100.8.2

type Egri = 'P-256' | 'P-384' | 'P-521'
type HashAd = 'SHA-256' | 'SHA-384' | 'SHA-512'
const egriBoyut = (e: Egri): number => (e === 'P-256' ? 32 : e === 'P-384' ? 48 : 66)

type Sertifika = {
  der: Uint8Array
  tbs: Uint8Array        // tbsCertificate'in TAM DER'i (tag+len dahil) — imza bunun üstünde
  tbsEl: DerEl
  spki: Uint8Array       // subjectPublicKeyInfo TAM DER'i (importKey 'spki')
  egri: Egri             // bu sertifikanın AÇIK ANAHTAR eğrisi
  imzaHash: HashAd       // bu sertifikanın İMZA hash'i (signature_hash_algorithm eşleniği)
  imzaDer: Uint8Array    // ECDSA-Sig-Value (DER SEQ{r,s})
}

function sertifikaCoz(der: Uint8Array): Sertifika {
  const kok = derEl(der, 0)                       // Certificate ::= SEQUENCE
  const [tbsEl, algEl, sigEl] = derCocuklar(der, kok)
  const algOid = derIc(der, derCocuklar(der, algEl)[0])
  let imzaHash: HashAd
  if (baytEsit(algOid, OID_ECDSA_SHA256)) imzaHash = 'SHA-256'
  else if (baytEsit(algOid, OID_ECDSA_SHA384)) imzaHash = 'SHA-384'
  else if (baytEsit(algOid, OID_ECDSA_SHA512)) imzaHash = 'SHA-512'
  else throw new Error('imza algoritmasi desteklenmiyor')
  const sigIc = derIc(der, sigEl)                 // BIT STRING: [kullanılmayan-bit][DER imza]
  const imzaDer = sigIc.subarray(1)
  const tc = derCocuklar(der, tbsEl)              // [0]version?, serial, sigalg, issuer, validity, subject, spki, ...
  const kay = tc[0].tag === 0xa0 ? 1 : 0
  const spkiEl = tc[kay + 5]
  const spkiAlgKisim = derCocuklar(der, derCocuklar(der, spkiEl)[0])
  const egriOid = spkiAlgKisim.length > 1 ? derIc(der, spkiAlgKisim[1]) : new Uint8Array()
  let egri: Egri
  if (baytEsit(egriOid, OID_EGRI_P256)) egri = 'P-256'
  else if (baytEsit(egriOid, OID_EGRI_P384)) egri = 'P-384'
  else if (baytEsit(egriOid, OID_EGRI_P521)) egri = 'P-521'
  else throw new Error('egri desteklenmiyor')
  return { der, tbs: derButun(der, tbsEl), tbsEl, spki: derButun(der, spkiEl), egri, imzaHash, imzaDer }
}

/** Uzantı ara (tbs → [3] explicit → SEQ OF Extension); dönen = extnValue OCTET STRING İÇERİĞİ. */
function uzantiBul(cert: Sertifika, oid: Uint8Array): Uint8Array | null {
  for (const c of derCocuklar(cert.der, cert.tbsEl)) {
    if (c.tag !== 0xa3) continue
    const dizi = derCocuklar(cert.der, c)[0]
    for (const ext of derCocuklar(cert.der, dizi)) {
      const kisim = derCocuklar(cert.der, ext)    // OID, [BOOLEAN critical], OCTET STRING
      if (baytEsit(derIc(cert.der, kisim[0]), oid)) return derIc(cert.der, kisim[kisim.length - 1])
    }
  }
  return null
}

/** DER ECDSA-Sig-Value → WebCrypto ham r||s (eğri boyutuna sol-sıfır dolgulu). */
function derImzaHam(imzaDer: Uint8Array, boyut: number): Uint8Array {
  const seq = derEl(imzaDer, 0)
  const [r, s] = derCocuklar(imzaDer, seq)
  const out = new Uint8Array(boyut * 2)
  const yaz = (el: DerEl, konum: number) => {
    let v = derIc(imzaDer, el)
    let i = 0
    while (i < v.length - 1 && v[i] === 0) i++
    v = v.subarray(i)
    if (v.length > boyut) throw new Error('imza bileseni tasti')
    out.set(v, konum + boyut - v.length)
  }
  yaz(r, 0)
  yaz(s, boyut)
  return out
}

/** alt sertifikanın imzasını üst (imzalayan) sertifikanın anahtarıyla doğrula. */
async function sertifikaImzaDogrula(alt: Sertifika, ust: Sertifika): Promise<boolean> {
  const key = await crypto.subtle.importKey('spki', ust.spki as unknown as ArrayBuffer & Uint8Array,
    { name: 'ECDSA', namedCurve: ust.egri }, false, ['verify'])
  const ham = derImzaHam(alt.imzaDer, egriBoyut(ust.egri))
  return crypto.subtle.verify({ name: 'ECDSA', hash: alt.imzaHash }, key, ham, alt.tbs)
}

// ---------------------------------------------------------------------------
// StoreKit2 JWS doğrulama (main.py _verify_storekit_jws birebir; geçersiz/sahte → null)
// ---------------------------------------------------------------------------
async function storekitJwsDogrula(jws: string): Promise<Record<string, unknown> | null> {
  try {
    const parts = (jws || '').split('.')
    if (parts.length !== 3) return null
    const header = JSON.parse(td.decode(b64uDecode(parts[0]))) as Record<string, unknown>
    const x5cHam = header.x5c
    const x5c: string[] = Array.isArray(x5cHam) ? (x5cHam as string[]) : []
    if (x5c.length < 2) return null
    const rootDer = stdB64Decode(APPLE_ROOT_G3_B64)
    let ders = x5c.map(stdB64Decode)
    // zincirin sonu PINLI Apple root ile birebir aynı olmalı; değilse pinli root zincir sonuna eklenir
    if (baytEsit(ders[ders.length - 1], rootDer)) ders[ders.length - 1] = rootDer
    else ders = [...ders, rootDer]
    const certs = ders.map(sertifikaCoz)
    for (let i = 0; i < certs.length - 1; i++)
      if (!(await sertifikaImzaDogrula(certs[i], certs[i + 1]))) return null
    // JWS imzasını LEAF ile doğrula (ES256, ham r||s 64 bayt)
    const ham = b64uDecode(parts[2])
    if (ham.length !== 64) return null
    const leafKey = await crypto.subtle.importKey('spki', certs[0].spki as unknown as ArrayBuffer & Uint8Array,
      { name: 'ECDSA', namedCurve: certs[0].egri }, false, ['verify'])
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, leafKey, ham,
      enc.encode(parts[0] + '.' + parts[1]))
    if (!ok) return null
    return JSON.parse(td.decode(b64uDecode(parts[1]))) as Record<string, unknown>
  } catch (e) {
    console.log('storekit jws doğrulama başarısız:', String(e).slice(0, 120))
    return null
  }
}

// ---------------------------------------------------------------------------
// Google SA erişim token'ı (RS256 SA JWT, WebCrypto) + ~55 dk KV cache (sözleşme önerisi)
// ---------------------------------------------------------------------------
let _rsaCache: { pem: string; key: CryptoKey } | null = null

async function rsaAnahtar(pem: string): Promise<CryptoKey> {
  if (_rsaCache && _rsaCache.pem === pem) return _rsaCache.key
  const der = stdB64Decode(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''))
  const key = await crypto.subtle.importKey('pkcs8', der as unknown as ArrayBuffer & Uint8Array,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  _rsaCache = { pem, key }
  return key
}

async function saErisimToken(env: Env, kapsam: 'androidpublisher' | 'playintegrity'): Promise<string | null> {
  try {
    const kvKey = 'gtoken:' + kapsam
    try {
      const onbellek = await env.KV.get(kvKey)
      if (onbellek) return onbellek
    } catch { /* cache okunamazsa taze al */ }
    const saHam = ekSir(env).GOOGLE_SA_JSON
    if (!saHam) return null                        // secret yok → 503 yolu (Python SA dosyası yok gibi)
    const sa = JSON.parse(saHam) as { client_email: string; private_key: string }
    const now = simdi()
    const header = b64uEncode(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
    const claim = b64uEncode(enc.encode(JSON.stringify({
      iss: sa.client_email, scope: 'https://www.googleapis.com/auth/' + kapsam,
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    })))
    const key = await rsaAnahtar(sa.private_key)
    const imza = b64uEncode(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(header + '.' + claim))))
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claim}.${imza}` }),
    })
    const j = (await r.json()) as Record<string, unknown>
    const at = j.access_token
    if (typeof at === 'string' && at) {
      try { await env.KV.put(kvKey, at, { expirationTtl: 3300 }) } catch { /* cache yazılamazsa da token döner */ }
      return at
    }
    return null
  } catch (e) {
    console.log('google token hata:', String(e).slice(0, 120))
    return null
  }
}

/** main.py _decode_integrity eşleniği: hazır değilse / reddederse null (FAIL-OPEN üst katmanda). */
async function integrityCoz(env: Env, token: string): Promise<Record<string, unknown> | null> {
  const at = await saErisimToken(env, 'playintegrity')
  if (!at) return null
  try {
    const r = await fetch(`https://playintegrity.googleapis.com/v1/${ANDROID_PKG}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + at, 'content-type': 'application/json' },
      body: JSON.stringify({ integrityToken: token }),
    })
    if (r.status !== 200) {
      console.log('integrity decode reddetti:', r.status, (await r.text()).slice(0, 120))
      return null
    }
    const j = (await r.json()) as Record<string, unknown>
    const p = j.tokenPayloadExternal
    return p !== null && typeof p === 'object' ? (p as Record<string, unknown>) : null
  } catch (e) {
    console.log('integrity decode hata:', String(e).slice(0, 100))
    return null
  }
}

// ---------------------------------------------------------------------------
// CBOR çözücü (App Attest nesnesi için asgari alt küme) + _verify_appattest eşleniği
// ---------------------------------------------------------------------------
function cborOku(b: Uint8Array, st: { i: number }): unknown {
  if (st.i >= b.length) throw new Error('cbor: eof')
  const ib = b[st.i++]
  const mt = ib >> 5
  const ai = ib & 0x1f
  let n = 0
  if (ai < 24) n = ai
  else if (ai === 24) n = b[st.i++]
  else if (ai === 25) { n = (b[st.i] << 8) | b[st.i + 1]; st.i += 2 }
  else if (ai === 26) { n = b[st.i] * 0x1000000 + ((b[st.i + 1] << 16) | (b[st.i + 2] << 8) | b[st.i + 3]); st.i += 4 }
  else if (ai === 27) { for (let k = 0; k < 8; k++) n = n * 256 + b[st.i + k]; st.i += 8 }
  else throw new Error('cbor: ek bilgi ' + ai)   // 28-31 (belirsiz uzunluk dahil) desteklenmez
  switch (mt) {
    case 0: return n
    case 1: return -1 - n
    case 2: { const v = b.subarray(st.i, st.i + n); st.i += n; return v }
    case 3: { const v = td.decode(b.subarray(st.i, st.i + n)); st.i += n; return v }
    case 4: { const a: unknown[] = []; for (let k = 0; k < n; k++) a.push(cborOku(b, st)); return a }
    case 5: {
      const m: Record<string, unknown> = {}
      for (let k = 0; k < n; k++) { const anah = cborOku(b, st); m[String(anah)] = cborOku(b, st) }
      return m
    }
    case 6: return cborOku(b, st)                 // tag → içeriği döndür
    default:                                      // 7: basit değerler (float'lar attestation'da yok)
      if (ai === 20) return false
      if (ai === 21) return true
      if (ai === 22 || ai === 23) return null
      return n
  }
}

type Uzanti = { valKat: number | null; bundleVer: string | null }
type AttestSonuc = { ok: boolean; why: string; keyId: string; pubkey: string; receipt: string
  ortam: string } & Uzanti
type AsrSonuc = { ok: boolean; why: string; counter: number } & Uzanti

// Adım 8 — aaguid: üretimde 'appattest' + 7×0x00, geliştirmede 'appattestdevelop' (ikisi de 16 bayt).
// Bu kontrol 17.09'a kadar HİÇ yapılmıyordu: geliştirme imzalı bir derleme üretimde de geçiyordu.
const AAGUID_URETIM = new Uint8Array([0x61, 0x70, 0x70, 0x61, 0x74, 0x74, 0x65, 0x73, 0x74, 0, 0, 0, 0, 0, 0, 0])
const AAGUID_GELISTIRME = new Uint8Array([0x61, 0x70, 0x70, 0x61, 0x74, 0x74, 0x65, 0x73, 0x74,
  0x64, 0x65, 0x76, 0x65, 0x6c, 0x6f, 0x70])

/** SPKI'den X9.62 sıkıştırılmamış nokta (0x04‖X‖Y) — adım 5'teki açık anahtar hash'i için. */
function spkiNokta(spki: Uint8Array): Uint8Array {
  const kok = derEl(spki, 0)
  const ch = derCocuklar(spki, kok)
  return derIc(spki, ch[1]).subarray(1)          // BIT STRING: [kullanılmayan-bit][nokta]
}

/** Adım 4 — uzantı ASN.1'i: SEQUENCE { [1] { OCTET STRING } }. TAM eşitlik için octet string. */
function oidNonceCoz(ext: Uint8Array): Uint8Array | null {
  try {
    const kok = derEl(ext, 0)
    for (const c of derCocuklar(ext, kok))
      for (const a of derCocuklar(ext, c)) if (a.tag === 0x04) return derIc(ext, a)
  } catch { /* yapı beklenenden farklı → çağıran gevşek yola düşer */ }
  return null
}

const authCounter = (a: Uint8Array): number =>
  ((a[33] << 24) | (a[34] << 16) | (a[35] << 8) | a[36]) >>> 0

/** Adım 10-11 (attestation) ve assertion adım 7-8: authData'nın SONUNDAKİ WebAuthn uzantı CBOR'u.
 *  Apple anahtar adları: `apple_validation_category_01` (UInt32) + `apple_bundle_version_01` (String).
 *  Yalnız iOS 27+ gönderir; öncesinde uzantı YOKTUR ve bu normaldir.
 *  ⚠️ BİLEREK KAPI DEĞİL: Apple "monitor these properties, check for unexpected values, and factor
 *  them into your overall risk assessment" diyor — reddet demiyor. Uygulama hem App Store hem
 *  TestFlight'ta dağıtıldığından sabit bir kategoriye eşitlemek MEŞRU kullanıcıyı bloklardı.
 *  Okunur ve saklanır; risk politikası veriye bakılarak ayrıca kurulur.
 *  `bas`: attestation'da 55+credLen, assertion'da 37 (assertion authData'sında credential verisi yok). */
function attestUzantilari(authData: Uint8Array, bas: number): Uzanti {
  const yok: Uzanti = { valKat: null, bundleVer: null }
  try {
    if (bas >= authData.length) return yok          // iOS 27 öncesi → uzantı yok, NORMAL
    const m = nesne(cborOku(authData.subarray(bas), { i: 0 }))
    const vk = m['apple_validation_category_01']
    const bv = m['apple_bundle_version_01']
    return { valKat: typeof vk === 'number' ? vk : null, bundleVer: typeof bv === 'string' ? bv : null }
  } catch { return yok }                            // yapı beklenmedik → yok say, ASLA reddetme
}

/** Apple "Validating apps that connect to your server" 11 adımı. HER istisna içeride yutulur. */
async function appAttestDogrula(
  env: Env, attB64: string, challenge: string, istemciKeyId = '',
): Promise<AttestSonuc> {
  const bos = { keyId: '', pubkey: '', receipt: '', ortam: '', valKat: null, bundleVer: null }
  try {
    const obj = nesne(cborOku(stdB64Decode(attB64), { i: 0 }))
    if (obj.fmt !== 'apple-appattest') return { ok: false, why: 'fmt', ...bos }
    const attStmt = nesne(obj.attStmt)
    const x5cHam = attStmt.x5c
    if (!Array.isArray(x5cHam)) throw new Error('x5c yok')
    const authData = obj.authData
    if (!(authData instanceof Uint8Array)) throw new Error('authData yok')
    const ders = [...(x5cHam as Uint8Array[]), stdB64Decode(APPATTEST_ROOT_B64)]
    const certs = ders.map(sertifikaCoz)
    for (let i = 0; i < certs.length - 1; i++)     // 1) zincir: cred <- ara <- Apple App Attest Root
      if (!(await sertifikaImzaDogrula(certs[i], certs[i + 1]))) return { ok: false, why: 'err:zincir', ...bos }
    // 2-3) nonce = SHA256(authData ‖ SHA256(challenge))
    const chHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(challenge)))
    const birlesik = new Uint8Array(authData.length + chHash.length)
    birlesik.set(authData, 0)
    birlesik.set(chHash, authData.length)
    const nonce = new Uint8Array(await crypto.subtle.digest('SHA-256', birlesik))
    // 4) credCert uzantısı (OID 1.2.840.113635.100.8.2) — ASN.1 çöz, TAM eşitlik
    const ext = uzantiBul(certs[0], OID_APPATTEST_NONCE)
    if (!ext) return { ok: false, why: 'nonce', ...bos }
    const okt = oidNonceCoz(ext)
    let gevsek = false
    if (okt) { if (!baytEsit(okt, nonce)) return { ok: false, why: 'nonce', ...bos } }
    else if (altDiziVar(ext, nonce)) gevsek = true   // yapı beklenmedik → eski gevşek yol, logda görünsün
    else return { ok: false, why: 'nonce', ...bos }
    // 6) rpIdHash = SHA256(App ID)
    const appidHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(appAttestAppId(env))))
    if (!baytEsit(authData.subarray(0, 32), appidHash)) return { ok: false, why: 'rpid', ...bos }
    // 7) attestation'da counter DAİMA 0
    if (authCounter(authData) !== 0) return { ok: false, why: 'counter', ...bos }
    // 8) aaguid üretim ya da geliştirme — hangisi olduğu SAKLANIR (Apple: "keep development pairs
    //    separate from production pairs because you can't use one set in the other's environment")
    const aaguid = authData.subarray(37, 53)
    const uretim = baytEsit(aaguid, AAGUID_URETIM)
    if (!uretim && !baytEsit(aaguid, AAGUID_GELISTIRME)) return { ok: false, why: 'aaguid', ...bos }
    const ortam = uretim ? 'production' : 'development'
    // 9) credentialId = istemcinin bildirdiği keyId
    const credLen = (authData[53] << 8) | authData[54]
    const credId = authData.subarray(55, 55 + credLen)
    const keyId = stdB64Encode(credId)
    if (istemciKeyId && istemciKeyId !== keyId) return { ok: false, why: 'keyid', ...bos }
    // 5) SHA256(açık anahtar) = keyId
    const pkHash = new Uint8Array(await crypto.subtle.digest('SHA-256', spkiNokta(certs[0].spki)))
    if (!baytEsit(pkHash, credId)) return { ok: false, why: 'pubkey', ...bos }
    const receipt = attStmt.receipt instanceof Uint8Array ? stdB64Encode(attStmt.receipt) : ''
    // 10-11) uzantılar (iOS 27+): credential verisinden SONRA başlar
    const uz = attestUzantilari(authData, 55 + credLen)
    // SPKI saklanır: assertion imzası BUNUNLA doğrulanacak
    return { ok: true, why: gevsek ? 'ok-gevsek' : 'ok', keyId,
      pubkey: stdB64Encode(certs[0].spki), receipt, ortam, ...uz }
  } catch (e) {
    return { ok: false, why: 'err:' + String(e).slice(0, 60), ...bos }
  }
}

/** Apple "Verifying the Assertion".
 *  🔴 İMZA GERÇEKTEN ÇİFT HASH'TİR — 17.09'da sahada kanıtlandı.
 *  İlk yazımda "WebCrypto zaten hash'liyor, nonce'ı verirsem çift hash olur" diye ÖN-GÖRÜNTÜYÜ
 *  (authData ‖ clientDataHash) vermiştim → canlıda her assertion `why='imza'` ile düştü
 *  (14:49:37 ve 14:49:49, iki deneme de). Doğrusu: istemci
 *      SHA256( SHA256(authData ‖ clientDataHash) )
 *  imzalıyor. Yani nonce hesaplanır ve NONCE verilir; WebCrypto onu bir kez daha hash'ler.
 *  Kaynaklar: Apple Forums 803133 kabul edilen cevap ("Apple is signing
 *  SHA256(SHA256(authData || clientDataHash))") + veehaitch/devicecheck-appattest referans
 *  uygulaması (`update(nonce)` + "SHA256withECDSA").
 *  İmza DER/X9.62'dir → derImzaHam ile ham r‖s'ye çevrilir (Apple Forums 662477). */
async function appAttestAssertDogrula(
  env: Env, asrB64: string, challenge: string, pubkeyB64: string, onceki: number,
): Promise<AsrSonuc> {
  try {
    const obj = nesne(cborOku(stdB64Decode(asrB64), { i: 0 }))
    const bosUz: Uzanti = { valKat: null, bundleVer: null }
    const sig = obj.signature
    const authData = obj.authenticatorData
    if (!(sig instanceof Uint8Array) || !(authData instanceof Uint8Array))
      return { ok: false, why: 'yapi', counter: 0, ...bosUz }
    const chHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(challenge)))
    const birlesik = new Uint8Array(authData.length + chHash.length)
    birlesik.set(authData, 0)
    birlesik.set(chHash, authData.length)
    // nonce = SHA256(authData ‖ clientDataHash). İmza BUNUN üzerindedir; WebCrypto verify()
    // verilen veriyi kendisi hash'lediği için nonce'ı vermek doğru sonucu (çift hash) üretir.
    const nonce = new Uint8Array(await crypto.subtle.digest('SHA-256', birlesik))
    const key = await crypto.subtle.importKey('spki',
      stdB64Decode(pubkeyB64) as unknown as ArrayBuffer & Uint8Array,
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derImzaHam(sig, 32), nonce)))
      return { ok: false, why: 'imza', counter: 0, ...bosUz }
    const appidHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(appAttestAppId(env))))
    if (!baytEsit(authData.subarray(0, 32), appidHash)) return { ok: false, why: 'rpid', counter: 0, ...bosUz }
    const counter = authCounter(authData)
    if (counter <= onceki) return { ok: false, why: 'counter', counter, ...bosUz }   // tekrar saldırısı
    // adım 7-8: uzantılar. Assertion authData'sında credential verisi YOK → uzantılar 37'de başlar.
    return { ok: true, why: 'ok', counter, ...attestUzantilari(authData, 37) }
  } catch (e) {
    return { ok: false, why: 'err:' + String(e).slice(0, 60), counter: 0, valKat: null, bundleVer: null }
  }
}

// ===========================================================================
// UÇLAR
// ===========================================================================

// ---------- POST /api/iap/verify (main.py:1530-1591) ----------
g.post('/api/iap/verify', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const db = c.env.DB
  const p = await storekitJwsDogrula(pyStr(body.jws))
  if (!p || p.bundleId !== IAP_BUNDLE_ID) hata(400, 'geçersiz veya doğrulanamayan işlem')
  const pid = pyStr(p.productId)
  const tid = pyStr(p.transactionId)
  if (!pid || !tid) hata(400, 'eksik işlem')

  // 🔒 SATIN ALMAYI APPLE'A KİTLEME (17.09, Barış: "satın alımı Apple'a kitleyelim").
  // Ürünün kendisi zaten Apple StoreKit JWS'iyle doğrulandı (yukarıda). Buradaki EK kapı,
  // işlemi bildiren İSTEMCİNİN gerçek/kurcalanmamış bir Apple uygulaması olmasını şart koşar
  // (App Attest ile doğrulanmış anahtarı var mı).
  //
  // ⚠️ ŞU AN SESSİZ MOD — BİLEREK. Ölçüm (17.09): attest_keys 0 satır, 5 premium kullanıcının
  // yalnız 1'inde attest_pubkey var. Sert açılsaydı Apple satın almalarının %100'ü DURURDU.
  // Bu yüzden yalnız ÖLÇER ve loglar. Sahada attest_keys dolup 'iap-attest-yok' sayacı sıfıra
  // yaklaşınca KV'ye `config:IAP_ATTEST_ZORLA` = "1" yazmak yeterli; kod değişikliği gerekmez.
  // ⚠️ ANAHTAR ADI: kvBayrak `config:` ÖNEKİ ekler (181-186). Düz `IAP_ATTEST_ZORLA` yazılırsa
  // bayrak HİÇ açılmaz ve kapı sessizce fail-open kalır. (17.09 ölçümü: canlıda anahtar YOK = kapalı.)
  // NOT: bu uç YALNIZ Apple'dır (storekitJwsDogrula). Android ayrı uçlardan geçer
  // (/api/iap/google, /api/iap/google/boost) ve bu kapıdan ETKİLENMEZ.
  const iapAttestZorla = await kvBayrak(c.env, 'IAP_ATTEST_ZORLA')
  const attestVar = await db.prepare(
    `SELECT 1 AS x FROM attest_keys WHERE uid = ?1
     UNION ALL SELECT 1 FROM users WHERE uid = ?1 AND attest_pubkey IS NOT NULL LIMIT 1`)
    .bind(user).first<{ x: number }>()
  if (!attestVar) {
    console.log(`iap-attest YOK user=${user} pid=${pid} zorla=${iapAttestZorla}`)
    await attStat(db, 'ios', 'iap-attest-yok')
    // zorlama açıkken: para Apple'da tahsil edilmiş olabilir ama hak VERİLMEZ ve istemci
    // t.finish() ETMEZ (IAP.report false döner) → StoreKit işlemi sonraki açılışta tekrar sunar.
    if (iapAttestZorla) hata(403, 'cihaz doğrulanamadı; uygulamayı kapatıp açın ve tekrar deneyin')
  } else {
    await attStat(db, 'ios', 'iap-attest-var')
  }

  await kullaniciGarantile(db, user)
  const prof = await getUser(db, user)
  const kayit = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(tid).first<{ uid: string }>()
  const ts = simdi()
  const ad = pyTruthy(prof?.name) ? String(prof!.name) : user.slice(0, 10)
  // 🔴 FİKS 17.09 — İŞLEM SAHİPLİĞİ (gece, Cursor e2e #10 ile TÜM ürünlere çıkarıldı; önce yalnız
  // abonelikteydi). Google dalında token başka uid'e bağlıysa 409; iOS'ta bu kilit yoktu → sızmış bir
  // StoreKit JWS ikinci hesapta abonelikte premium açıyor, tüketilebilirde `already:true` ile sessiz geçiyordu.
  if (kayit && kayit.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
  // 17.09 gece (Cursor e2e-2 #2): yenilemede transactionId DEĞİŞİR, originalTransactionId sabit kalır →
  // sızmış bir yenileme JWS'i (yeni tid, eski orig) ikinci hesaba premium açabilirdi. Kilit orig'e de bakar.
  // (Family Sharing bu ürünlerde KAPALI — aile üyesi aynı orig'i paylaşmaz, meşru kullanıcı 409 yemez.)
  const origId = pyStr(p.originalTransactionId)
  if (origId && origId !== tid) {
    const origKayit = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(origId).first<{ uid: string }>()
    if (origKayit && origKayit.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
  }

  if (SUB_IDS.has(pid)) {
    // 18.09: Ultra katmani kalkti — her abonelik urunu YALNIZ premium acar (ultra yazilmaz).
    const exp = p.expiresDate
    // (İşlem sahipliği 409 kontrolü artık yukarıda, tüm ürün türleri için.)
    // 🔴 FİKS 17.09 — İADE / SÜRE. İade edilmiş (revocationDate dolu) ya da süresi çoktan geçmiş
    // bir JWS (restore ile gelen ESKİ işlem) premium AÇMAMALI; iade bildirimi bir kez işlendiği
    // için (bildirimTekrar) sonradan geri de alınmıyordu.
    if (pyTruthy(p.revocationDate)) hata(400, 'işlem iade edilmiş')
    const expSn = pyTruthy(exp) ? Math.floor(Number(exp) / 1000) : 0
    if (expSn && expSn <= ts) hata(400, 'aboneliğin süresi dolmuş')
    // 🔴 FİKS 05.09 — APP STORE İNCELEMESİNİ KIRACAK DELİK. `premium-suresi` görevi süresi
    // dolmuş abonelikleri düşürüyor ve tek koruma `premium_until IS NULL`. Ama inceleme
    // hesapları (appreview/appreview2) inceleme sırasında uygulama içinden SANDBOX satın alma
    // yaparsa bu uç çalışır ve `premium_until` YAZILIR — sandbox aylık abonelik **5 DAKİKADA**
    // biter. 7 gün sonra inceleme hesabının premium'u düşer ve sonraki inceleme REDDEDİLİR.
    // Sandbox işlemi premium'u AÇAR (inceleme test edebilsin) ama bitiş tarihi YAZILMAZ →
    // düşürme görevi ona hiç dokunmaz. Üretim işlemleri etkilenmez.
    const sandbox = pyStr(p.environment).toLowerCase() === 'sandbox'
    // 🔴 FİKS 17.09 gece (Cursor e2e #6): hak UPDATE'i ile işlem kayıtları AYRI commit'lerdi
    // (tüketilebilirler zaten tek batch). Artık hepsi tek `db.batch` = tek transaction.
    const yaz: D1PreparedStatement[] = []
    if (expSn && !sandbox) {
      // 🔴 FİKS 17.09 — SÜRESİZ HAK KORUMASI. Düz SET, promo/redeem/inceleme hesabının
      // `premium_until IS NULL` (süresiz) hakkını tarihli aboneliğe çeviriyordu; ardından cron
      // `premium-suresi` onu düşürüyordu. Bildirim yolu (iap-abonelik.ts:52) NULL'u zaten koruyor,
      // kırılan YALNIZ bu doğrudan UPDATE'ti. Artık iap-abonelik.ts:118-128 ile AYNI CASE:
      // NULL korunur, süre yalnız UZAR, daha uzun süren başka hak kısaltılmaz.
      yaz.push(db.prepare(
        `UPDATE users SET premium = 1,
           premium_until = CASE WHEN premium = 1 AND premium_until IS NULL THEN NULL
                                ELSE MAX(COALESCE(premium_until, 0), ?1) END,
           updated_at = ?2
         WHERE uid = ?3`)
        .bind(expSn, ts, user))
    } else {
      // sandbox VEYA expiresDate yok → premium açılır, süre yazılmaz (düşürme kapsamı dışında)
      // 🔴 FİKS 17.09 gece (Cursor e2e #3): `ultra` burada DÜZ SET'ti → süresiz Ultra'sı olan hesap
      // (inceleme hesabı appreview/appreview2: premium=1, ultra=1, until NULL) sandbox'ta bir PREMIUM
      // alınca ultra=0 oluyor, taktik özellikler 402'ye düşüyor → inceleme REDDİ. 05.09 fiksi
      // premium_until'i korumuş, ultra'yı unutmuştu. Sandbox/süresiz işlem hiçbir hakkı DÜŞÜRMEZ:
      // ultra yalnız YÜKSELİR (bu abonelik ultra ise 1, değilse eski değer kalır).
      yaz.push(db.prepare('UPDATE users SET premium = 1, updated_at = ?1 WHERE uid = ?2')
        .bind(ts, user))
    }
    if (!kayit)
      yaz.push(db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(tid, user, pid, ts))
    // Bildirim eşleşmesi: originalTransactionId yenilemelerde sabit kalır, transactionId değişir.
    const orig = pyStr(p.originalTransactionId)
    if (orig && orig !== tid)
      yaz.push(db.prepare(
        'INSERT OR IGNORE INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(orig, user, pid, ts))
    await db.batch(yaz)
    if (!kayit) {                                 // YENİ işlem → Barış'a anlık haber (yalnız İLK işlemde)
      const expS = pyTruthy(exp) ? tarihStrUTC(Math.floor(Number(exp) / 1000)) : '?'
      const deneme = pyTruthy(p.offerType) ? ' (deneme/tanıtım teklifi)' : ''
      const say = await uyeSay(db)
      await adminq(c.env,
        `💰 Move Log Abonelik\n${ad} → Premium · iOS${deneme}\n` +
        `Ürün: ${pid.split('.').pop()} · bitiş ${expS}\nToplam: ${say.abone} abone · ${say.n} üye`)
    }
    return c.json({ ok: true, premium: true })
  }

  if (Object.hasOwn(VIDEO_IDS, pid)) {
    if (kayit) return c.json({ ok: true, already: true, video: Math.trunc(Number(prof?.video_hak ?? 0) || 0) })
    const adet = VIDEO_IDS[pid]
    // 🔴 FİKS 17.09 — ATOMİKLİK (sokak dalıyla aynı gerekçe): işlem kaydı + hak TEK transaction.
    const r = await db.batch<{ video_hak: number }>([
      db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(tid, user, pid, ts),
      db.prepare('UPDATE users SET video_hak = COALESCE(video_hak, 0) + ?1, updated_at = ?2 WHERE uid = ?3 RETURNING video_hak')
        .bind(adet, ts, user),
    ])
    const toplam = Math.trunc(Number(r[1]?.results?.[0]?.video_hak ?? adet))
    await adminq(c.env, `💰 Move Log Video Paketi\n${ad} → ${adet} video · iOS\nÜrün: ${pid.split('.').pop()}\nToplam hakkı: ${toplam}`)
    return c.json({ ok: true, video: toplam })
  }

  if (pid === BOOST_2X_ID) {
    if (kayit) return c.json({ ok: true, already: true })   // idempotent
    // 🔴 FİKS 17.09 — ATOMİKLİK: `boostArtir` ayrı bir ifadeydi; INSERT'ten sonra patlarsa boost
    // kaydı var ama çarpan yok ve tekrarda `already: true` dönüyordu. Gövdesi (224-231) batch'e alındı.
    const r = await db.batch<{ value: number }>([
      db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(tid, user, pid, ts),
      db.prepare(
        'INSERT INTO render_counts (uid, counter_key, value, created_at, updated_at) VALUES (?1, ?2, 1, ?3, ?3) ' +
        'ON CONFLICT(uid, counter_key) DO UPDATE SET value = value + 1, updated_at = ?3 RETURNING value')
        .bind(user, 'boost_' + gunUTC(), ts),
    ])
    await adminq(c.env, `💰 BOOST satın alındı: ${ad}`)
    const sayac = Math.trunc(Number(r[1]?.results?.[0]?.value ?? 1))   // her boost +1 kat (üst üste alınabilir)
    return c.json({ ok: true, boost_mult: 1 + sayac })
  }

  hata(400, 'bilinmeyen ürün')
})

// ---------- POST /api/iap/google (main.py:1614-1650) ----------
g.post('/api/iap/google', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const tok = pyStr(body.token)
  if (!tok) hata(400, 'eksik satın alma')
  const at = await saErisimToken(c.env, 'androidpublisher')
  if (!at) hata(503, 'doğrulama servisi hazır değil')
  const r = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PKG}/purchases/subscriptionsv2/tokens/${encodeURIComponent(tok)}`,
    { headers: { Authorization: 'Bearer ' + at } })
  if (r.status !== 200) hata(400, 'satın alma doğrulanamadı')
  const d = (await r.json()) as Record<string, unknown>
  const state = pyStr(d.subscriptionState)
  if (state === 'SUBSCRIPTION_STATE_ACTIVE' || state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') {
    const db = c.env.DB
    // GİZLİLİK/gelir: token tek hesaba — replay ile başkası premium alamaz (main.py:1632-1634)
    const eski = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(tok).first<{ uid: string }>()
    if (eski && eski.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
    const ilkDogrulama = !eski                    // bildirim SADECE token ilk görüldüğünde
    const ts = simdi()
    // 🔴 FİKS 17.09 gece (Cursor e2e #11): yukarıdaki SELECT ile bu upsert arasında BAŞKA hesap aynı
    // token'ı yazdıysa (yarış) `SET uid = ?2` sahipliği ÇALARDI. Upsert yalnız aynı uid'de günceller;
    // 0 satır değişti = araya başka hesap girmiş → 409.
    await db.prepare(
      "INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, 'google-sub', ?3, ?3, ?3) " +
      "ON CONFLICT(tid) DO UPDATE SET pid = 'google-sub', ts = ?3, updated_at = ?3 WHERE iap_transactions.uid = ?2")
      .bind(tok, user, ts).run()
    // Sahiplik kanıtı `meta.changes`'e değil satırın kendisine dayanır (Cursor e2e-2 #5: meta yoksa fail-open olurdu):
    // upsert'ten sonra satır hâlâ başka uid'deyse yarışı o kazanmıştır → 409, hak yazılmaz.
    const sahip = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(tok).first<{ uid: string }>()
    if (!sahip || sahip.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
    await kullaniciGarantile(db, user)
    const lineItems = Array.isArray(d.lineItems) ? (d.lineItems as Record<string, unknown>[]) : []
    const pids = lineItems.map((li) => pyStr(nesne(li).productId))
    // 18.09: Ultra katmani kalkti — Play aboneligi de YALNIZ premium acar.
    // 🔴 FİKS 05.09: `premium_until` YAZILMIYORDU ("iOS'tan farklı" diye bilinçli bırakılmış).
    // Sonuç: Android abonesinin bitiş tarihi hiçbir yerde tutulmuyor → abonelik iptal edilse bile
    // premium sonsuza dek açık kalıyor ve `premium-suresi` görevi (premium_until IS NULL olanı
    // atlar) onu ASLA düşüremiyor. Bitiş zamanı zaten elimizde: lineItems[0].expiryTime (RFC3339).
    const expIso = pyStr(nesne(lineItems[0]).expiryTime)
    const expTs = expIso ? Math.floor(Date.parse(expIso) / 1000) : 0
    if (Number.isFinite(expTs) && expTs > 0) {
      // 🔴 FİKS 17.09 — SÜRESİZ HAK KORUMASI (iOS dalıyla simetrik). Düz SET, promo/redeem/inceleme
      // hesabının `premium_until IS NULL` süresiz hakkını tarihli aboneliğe çeviriyordu.
      // iap-abonelik.ts:118-128 ile AYNI CASE: NULL korunur, süre yalnız UZAR.
      await db.prepare(
        `UPDATE users SET premium = 1,
           premium_until = CASE WHEN premium = 1 AND premium_until IS NULL THEN NULL
                                ELSE MAX(COALESCE(premium_until, 0), ?1) END,
           updated_at = ?2
         WHERE uid = ?3`)
        .bind(expTs, ts, user).run()
    } else {
      // 🔴 FİKS 17.09 gece (Cursor e2e #3, iOS dalıyla simetrik): bitiş okunamayan Google aboneliği
      // süresiz Ultra'yı DÜŞÜRMESİN — ultra yalnız yükselir.
      await db.prepare('UPDATE users SET premium = 1, updated_at = ?1 WHERE uid = ?2')
        .bind(ts, user).run()
    }
    if (ilkDogrulama) {
      const li0 = nesne(lineItems[0])
      let expS = pyStr(li0.expiryTime).slice(0, 16).replaceAll('T', ' ')
      if (!expS) expS = '?'
      const say = await uyeSay(db)
      const prof = await getUser(db, user)
      const ad = pyTruthy(prof?.name) ? String(prof!.name) : user.slice(0, 10)
      await adminq(c.env,
        `💰 Move Log Abonelik\n${ad} → Premium · Android\n` +
        `Ürün: ${pids.join(', ') || 'google-sub'} · bitiş ${expS}\nToplam: ${say.abone} abone · ${say.n} üye`)
    }
    return c.json({ ok: true, premium: true })   // 05.09: premium_until artık YAZILIYOR
  }
  hata(400, `abonelik aktif değil (${state})`)
})

// ---------- POST /api/iap/google/boost (main.py:1656-1684) ----------
g.post('/api/iap/google/boost', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const tok = pyStr(body.token)
  const sku = pyStr(body.sku, ANDROID_BOOST_SKU)
  if (!tok) hata(400, 'eksik satın alma')
  // BEYAZ LİSTE (1.61): bilinmeyen sku sessizce BOOST'a yazılmasın (eskiden her sku boost sayılırdı).
  // 1.60 istemcisi sku GÖNDERMEZ → varsayılan boost_daily2x, bu dal onu bozmaz.
  const videoAdet = Object.hasOwn(ANDROID_VIDEO_IDS, sku) ? ANDROID_VIDEO_IDS[sku] : 0
  if (sku !== ANDROID_BOOST_SKU && !videoAdet) hata(400, 'bilinmeyen ürün')
  const at = await saErisimToken(c.env, 'androidpublisher')
  if (!at) hata(503, 'doğrulama servisi hazır değil')
  // sku istemciden gelir ve URL'e girer → encodeURIComponent ŞART (sözleşme notu)
  const r = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PKG}/purchases/products/${encodeURIComponent(sku)}/tokens/${encodeURIComponent(tok)}`,
    { headers: { Authorization: 'Bearer ' + at } })
  if (r.status !== 200) hata(400, 'satın alma doğrulanamadı')
  const d = (await r.json()) as Record<string, unknown>
  // Python `d.get("purchaseState", 1) != 0` HAM karşılaştırma — Number() zorlaması YOK
  // ("0"/null gibi 0-olmayan JSON değerleri Python'da 400'e düşer, burada da düşmeli)
  const ps: unknown = d.purchaseState === undefined ? 1 : d.purchaseState
  if (ps !== 0) hata(400, 'satın alma tamamlanmadı')       // 0 = purchased
  const db = c.env.DB
  // İdempotensi anahtarı orderId (token DEĞİL) — yeniden-tüketimde farklı orderId gelebilir
  const oid = d.orderId === undefined ? tok : pyStr(d.orderId)
  const eski = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(oid).first<{ uid: string }>()
  if (eski) {
    // 17.09 gece (Cursor e2e-2 #4): iOS'taki sahiplik 409'unun Google simetrisi — aynı Play işlemi başka
    // Move Log hesabından gelirse `already:true` ile sessizce consume'a gitmesin.
    if (eski.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
    return c.json({ ok: true, already: true })     // idempotent
  }
  const ts = simdi()
  // 🔴 FİKS 17.09 — ATOMİKLİK (Apple dalıyla simetrik): işlem kaydı ayrı bir INSERT'tü, hak ayrı
  // UPDATE. Araya kesinti girerse `already: true` yolu hakkı sonsuza dek engelliyordu. Artık ikisi
  // TEK batch. `kullaniciGarantile` batch'ten ÖNCE kalmalı (users satırı yoksa UPDATE boşa yazar).
  // Şema notu: Google boost'ta pid kolonuna sku değeri yazılır (iap_transactions pid ?? sku sözleşmesi)
  await kullaniciGarantile(db, user)

  // ---- VİDEO PAKETİ (Android 1.61) — Apple dalıyla simetrik. 18.09: sokak paketi kaldırıldı ----
  if (videoAdet) {
    const kolon = 'video_hak'
    const adet = videoAdet
    const rp = await db.batch<Record<string, number>>([
      db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(oid, user, sku, ts),
      db.prepare(`UPDATE users SET ${kolon} = COALESCE(${kolon}, 0) + ?1, updated_at = ?2 WHERE uid = ?3 RETURNING ${kolon}`)
        .bind(adet, ts, user),
    ])
    const toplam = Math.trunc(Number(rp[1]?.results?.[0]?.[kolon] ?? adet))
    const prof = await getUser(db, user)
    const ad = pyTruthy(prof?.name) ? String(prof!.name) : user.slice(0, 10)
    await adminq(c.env, `💰 Move Log Video Paketi\n${ad} → ${adet} video · Android\nÜrün: ${sku}\nToplam hakkı: ${toplam}`)
    return c.json({ ok: true, video: toplam })
  }

  // 🔴 FİKS 17.09 — ATOMİKLİK: işlem kaydı + boost çarpanı TEK batch (boostArtir gövdesi 224-231).
  const rb = await db.batch<{ value: number }>([
    db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
      .bind(oid, user, sku, ts),
    db.prepare(
      'INSERT INTO render_counts (uid, counter_key, value, created_at, updated_at) VALUES (?1, ?2, 1, ?3, ?3) ' +
      'ON CONFLICT(uid, counter_key) DO UPDATE SET value = value + 1, updated_at = ?3 RETURNING value')
      .bind(user, 'boost_' + gunUTC(), ts),
  ])
  const sayac = Math.trunc(Number(rb[1]?.results?.[0]?.value ?? 1))
  return c.json({ ok: true, boost_mult: 1 + sayac })       // admin bildirimi YOK (iOS'tan farklı)
})

// ---------------------------------------------------------------------------
// App Store Server Notifications V2 + Play RTDN
// ---------------------------------------------------------------------------
const RTDN_AUD_VARSAYILAN = 'https://kisisel-api.nickdegs.com/api/iap/google/bildirim'
const RTDN_SA_VARSAYILAN = 'movelog-deploy@move-log-500805.iam.gserviceaccount.com'
const GOOGLE_ISS = new Set(['https://accounts.google.com', 'accounts.google.com'])

function tuketilebilirMi(pid: string): boolean {
  return Object.hasOwn(VIDEO_IDS, pid) || pid === BOOST_2X_ID
}

function epochMs(v: unknown): number {
  if (!pyTruthy(v)) return 0
  const n = Math.floor(Number(v) / 1000)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function rfc3339Sn(iso: string): number {
  if (!iso) return 0
  const t = Math.floor(Date.parse(iso) / 1000)
  return Number.isFinite(t) && t > 0 ? t : 0
}

function pubsubDataCoz(b64: string): Record<string, unknown> {
  let s = b64.replace(/-/g, '+').replace(/_/g, '/')
  s += '='.repeat((4 - (s.length % 4)) % 4)
  return nesne(JSON.parse(td.decode(stdB64Decode(s))))
}

function hataKisa(e: unknown): string {
  return ('hata:' + String(e)).replace(/\s+/g, ' ').slice(0, 80)
}

async function rtdnOidcDogrula(env: Env, auth: string | undefined): Promise<boolean> {
  if (!auth || !auth.startsWith('Bearer ')) return false
  const tok = auth.slice(7).trim()
  if (!tok) return false
  const parca = tok.split('.')
  if (parca.length !== 3) return false
  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = JSON.parse(td.decode(b64uDecode(parca[0]))) as Record<string, unknown>
    payload = JSON.parse(td.decode(b64uDecode(parca[1]))) as Record<string, unknown>
  } catch {
    return false
  }
  if (header.alg !== 'RS256') return false
  const keys = await jwksGetir(env, 'jwks:google', 'https://www.googleapis.com/oauth2/v3/certs')
  const jwk = keys.find((k) => k.kid === header.kid)
  if (!jwk || !(await rs256Dogrula(tok, jwk))) return false
  if (!GOOGLE_ISS.has(pyStr(payload.iss))) return false
  const audBeklenen = env.RTDN_AUD || RTDN_AUD_VARSAYILAN
  const audRaw = payload.aud
  const audler = Array.isArray(audRaw) ? audRaw.map((a) => String(a)) : [pyStr(audRaw)]
  if (!audler.includes(audBeklenen)) return false
  if (pyStr(payload.email) !== (env.RTDN_SA || RTDN_SA_VARSAYILAN)) return false
  if (payload.email_verified !== true) return false
  if (Number(payload.exp ?? 0) <= simdi()) return false
  return true
}

async function googleSubV2(env: Env, tok: string): Promise<{ status: number; d: Record<string, unknown> | null }> {
  const at = await saErisimToken(env, 'androidpublisher')
  if (!at) return { status: 503, d: null }
  try {
    const r = await fetch(
      `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PKG}/purchases/subscriptionsv2/tokens/${encodeURIComponent(tok)}`,
      { headers: { Authorization: 'Bearer ' + at } })
    let d: Record<string, unknown> | null = null
    try { d = nesne(await r.json()) } catch { d = null }
    return { status: r.status, d }
  } catch {
    return { status: 0, d: null }   // ağ → çağıran 500 (Pub/Sub yeniden dener)
  }
}

function googleMaxBitis(d: Record<string, unknown>): number {
  const lineItems = Array.isArray(d.lineItems) ? (d.lineItems as Record<string, unknown>[]) : []
  let m = 0
  for (const li of lineItems) {
    const t = rfc3339Sn(pyStr(nesne(li).expiryTime))
    if (t > m) m = t
  }
  return m
}

// 18.09: googleUltraMi() KALDIRILDI — Ultra katmani cikti, tek cagirani kalmadi.

async function iapUidBul(db: D1Database, ...tidler: string[]): Promise<string | null> {
  const dolu = tidler.filter(Boolean)
  if (!dolu.length) return null
  const yer = dolu.map(() => '?').join(',')
  const r = await db.prepare(`SELECT uid FROM iap_transactions WHERE tid IN (${yer}) LIMIT 1`)
    .bind(...dolu).first<{ uid: string }>()
  return r?.uid ?? null
}

// ---------- POST /api/iap/apple/bildirim — App Store Server Notifications V2 (auth YOK) ----------
g.post('/api/iap/apple/bildirim', async (c) => {
  const body = await bodyAl(c)
  const p = await storekitJwsDogrula(pyStr(body.signedPayload))
  if (!p) hata(401, 'geçersiz veya doğrulanamayan bildirim')
  const data = nesne(p.data)
  if (pyStr(data.bundleId) !== IAP_BUNDLE_ID) hata(400, 'bundleId uyuşmuyor')
  const uuid = pyStr(p.notificationUUID)
  if (!uuid) hata(400, 'notificationUUID yok')
  const db = c.env.DB
  const eski = await bildirimKararOku(db, uuid)
  if (bildirimTekrar(eski)) return c.json({ ok: true, tekrar: true })
  const tip = pyStr(p.notificationType)
  const alt = pyStr(p.subtype) || null
  const ortam = pyStr(data.environment) || null
  const kaydet = (satir: { uid?: string | null; pid?: string | null; karar: string; bitis?: number | null }) =>
    bildirimKaydet(db, { id: uuid, platform: 'apple', tip, alt_tip: alt, ortam, ...satir })
  try {
    if (ortam === 'Sandbox') {
      await kaydet({ karar: 'yok-sayildi:sandbox' })
      return c.json({ ok: true })
    }
    if (tip === 'TEST') {
      await kaydet({ karar: 'yok-sayildi:test' })
      return c.json({ ok: true })
    }
    const txJws = pyStr(data.signedTransactionInfo)
    const tx = txJws ? await storekitJwsDogrula(txJws) : null
    if (!tx) hata(400, 'signedTransactionInfo doğrulanamadı')
    let renewal: Record<string, unknown> = {}
    const renJws = pyStr(data.signedRenewalInfo)
    if (renJws) {
      const r = await storekitJwsDogrula(renJws)
      if (r) renewal = r
    }
    const tid = pyStr(tx.transactionId)
    const orig = pyStr(tx.originalTransactionId)
    const pid = pyStr(tx.productId)
    const uid = await iapUidBul(db, orig, tid)
    if (!uid) {
      await kaydet({ pid, karar: 'kullanici-yok' })
      await adminq(c.env, `💳 Move Log bildirim: kullanıcı yok · apple · ${tip}`)
      return c.json({ ok: true })
    }
    const ts = simdi()
    if (tid) {
      await db.prepare(
        'INSERT OR IGNORE INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
        .bind(tid, uid, pid || 'apple', ts).run()
    }
    const prof = await getUser(db, uid)
    const ad = kullaniciAdi(prof?.name, uid)
    if (SUB_IDS.has(pid)) {
      const exp = epochMs(tx.expiresDate)
      const grace = epochMs(renewal.gracePeriodExpiresDate)
      const dur = appleAboneDurum(tip, tx.revocationDate, exp, grace, ts)
      const karar = await abonelikUygula(db, uid, {
        aktif: dur.aktif, bitis: dur.bitis,
      }, { env: c.env, ad, platform: 'apple', tip })
      await kaydet({ uid, pid, karar, bitis: dur.bitis })
      return c.json({ ok: true })
    }
    // 05.11.2026: Move Log Pro İADE / Aile Paylaşımı geri alma → Pro kapanır
    if (pid === PRO_APPLE && (tip === 'REFUND' || tip === 'REVOKE')) {
      await db.prepare('UPDATE users SET pro = 0, updated_at = ?1 WHERE uid = ?2').bind(ts, uid).run()
      await kaydet({ uid, pid, karar: 'iade:pro-kapandi' })
      await adminq(c.env, `💸 Move Log PRO iade: ${ad} · Pro kapatıldı`)
      return c.json({ ok: true })
    }
    if (tuketilebilirMi(pid) && (tip === 'REFUND' || tip === 'REVOKE')) {
      // 🔴 FİKS 17.09 — İADE EDİLEN HAK GERİ ALINIYOR. Öncesi: yalnız adminq notu → kullanıcı
      // parasını geri alıp sokak/video hakkını KULLANMAYA devam ediyordu. MAX(0,…) ile negatife düşmez.
      // BOOST istisna: günlük 2x çarpanı satın alındığı GÜNE yazılır (render_counts boost_<gün>);
      // iade günler sonra gelir, o günün sayacı çoktan geçmiştir → geri alınacak bir şey yok.
      const geri = VIDEO_IDS[pid] ?? 0
      const kolon = 'video_hak'
      if (geri > 0) {
        await db.prepare(
          `UPDATE users SET ${kolon} = MAX(0, COALESCE(${kolon}, 0) - ?1), updated_at = ?2 WHERE uid = ?3`)
          .bind(geri, ts, uid).run()
      }
      await kaydet({ uid, pid, karar: geri > 0 ? `iade:${kolon}-${geri}` : 'yok-sayildi:boost-iade' })
      await adminq(c.env, `💸 Move Log iade: ${ad} · ${pid.split('.').pop() || pid}`
        + (geri > 0 ? ` · ${geri} video hakkı geri alındı` : ''))
      return c.json({ ok: true })
    }
    await kaydet({ uid, pid, karar: 'yok-sayildi:' + (tip || 'bilinmeyen') })
    return c.json({ ok: true })
  } catch (e) {
    if (e instanceof Hata) throw e
    try { await kaydet({ karar: hataKisa(e) }) } catch { /* yazılamazsa da 500 */ }
    hata(500, 'bildirim işlenemedi')
  }
})

// ---------- POST /api/iap/google/bildirim — Play RTDN (Pub/Sub push, OIDC zorunlu) ----------
g.post('/api/iap/google/bildirim', async (c) => {
  if (!(await rtdnOidcDogrula(c.env, c.req.header('Authorization')))) hata(401, 'geçersiz RTDN token')
  const body = await bodyAl(c)
  const msg = nesne(body.message)
  const mid = pyStr(msg.messageId) || pyStr(msg.message_id)
  if (!mid) hata(400, 'messageId yok')
  const db = c.env.DB
  const eski = await bildirimKararOku(db, mid)
  if (bildirimTekrar(eski)) return c.json({ ok: true, tekrar: true })
  const kaydet = (satir: { tip?: string | null; alt_tip?: string | null; uid?: string | null; pid?: string | null; karar: string; bitis?: number | null }) =>
    bildirimKaydet(db, { id: mid, platform: 'google', ...satir })
  try {
    let dev: Record<string, unknown>
    try {
      dev = pubsubDataCoz(pyStr(msg.data))
    } catch {
      await kaydet({ karar: 'yok-sayildi:govde' })
      return c.json({ ok: true })
    }
    if (pyStr(dev.packageName) !== ANDROID_PKG) {
      await kaydet({ tip: 'paket', karar: 'yok-sayildi:paket' })
      return c.json({ ok: true })
    }
    if ('testNotification' in dev && dev.testNotification !== undefined && dev.testNotification !== null) {
      await kaydet({ tip: 'test', karar: 'yok-sayildi:test' })
      return c.json({ ok: true })
    }
    if (pyTruthy(dev.oneTimeProductNotification)) {
      const ot = nesne(dev.oneTimeProductNotification)
      await kaydet({
        tip: 'tek-seferlik', alt_tip: pyStr(ot.sku) || pyStr(ot.notificationType) || null,
        pid: pyStr(ot.sku) || null, karar: 'yok-sayildi:tek-seferlik',
      })
      return c.json({ ok: true })
    }
    if (pyTruthy(dev.voidedPurchaseNotification)) {
      const v = nesne(dev.voidedPurchaseNotification)
      const tok = pyStr(v.purchaseToken)
      const ptype = v.productType
      const abone = ptype === 1 || ptype === '1' || ptype === 'PRODUCT_TYPE_SUBSCRIPTION'
      const uid = tok ? await iapUidBul(db, tok) : null
      if (abone) {
        if (!uid) {
          await kaydet({ tip: 'voided', alt_tip: pyStr(v.orderId) || null, pid: tok || null, karar: 'kullanici-yok' })
          await adminq(c.env, `💳 Move Log bildirim: kullanıcı yok · google · voided`)
          return c.json({ ok: true })
        }
        const now = simdi()
        const prof = await getUser(db, uid)
        const ad = kullaniciAdi(prof?.name, uid)
        // İade çoğunlukla dönem ORTASINDA gelir: bitiş=şimdi alınırsa premium_until (dönem sonu)
        // "başka hak" korumasına takılır ve iade hiç düşürmez. Bu aboneliğin kendi bitişi Play'den
        // okunur; okunamazsa şimdi kullanılır (koruma devrede kalır) ve Barış'a elle kontrol notu gider.
        const play = await googleSubV2(c.env, tok)
        const kendiBitis = play.status === 200 && play.d ? googleMaxBitis(play.d) : 0
        const bitis = kendiBitis || now
        const karar = await abonelikUygula(db, uid, { aktif: false, bitis, zorlaPasif: true },
          { env: c.env, ad, platform: 'google', tip: 'voided' })
        if (!kendiBitis && karar !== 'dusuruldu')
          await adminq(c.env, `💸 Move Log iade (abonelik) elle kontrol: ${ad} · bitiş okunamadı (${play.status}) · ${karar}`)
        await kaydet({ tip: 'voided', alt_tip: pyStr(v.orderId) || null, uid, pid: tok || null, karar, bitis })
        return c.json({ ok: true })
      }
      // productType 2 (tek seferlik)
      // 🔴 FİKS 17.09 — İADE EDİLEN HAK GERİ ALINIYOR (Apple dalıyla simetrik). Sku, satın alma
      // sırasında `iap_transactions.pid` kolonuna yazılıyor (Google boost sözleşmesi) → orderId ile okunur.
      const oid2 = pyStr(v.orderId)
      // 🔴 FİKS 17.09 gece (Cursor e2e #12): satın almada orderId yoksa tid = purchaseToken yazılıyor
      // → iade bildirimi de token'la eşleşebilmeli, yoksa sku bulunamaz ve hak geri alınmazdı.
      const islem = (oid2 || tok)
        ? await db.prepare('SELECT uid, pid FROM iap_transactions WHERE tid IN (?1, ?2) LIMIT 1')
          .bind(oid2 || '-', tok || '-').first<{ uid: string; pid: string }>()
        : null
      const sku2 = pyStr(islem?.pid)
      // 05.11.2026: Move Log Pro iadesi → Pro kapanır
      if (sku2 === PRO_GOOGLE && islem?.uid) {
        await db.prepare('UPDATE users SET pro = 0, updated_at = ?1 WHERE uid = ?2').bind(simdi(), islem.uid).run()
        await kaydet({ tip: 'voided', alt_tip: oid2 || null, uid: islem.uid, pid: tok || null, karar: 'iade:pro-kapandi' })
        await adminq(c.env, `💸 Move Log PRO iade (Google): ${islem.uid} · Pro kapatıldı`)
        return c.json({ ok: true })
      }
      const geri = ANDROID_VIDEO_IDS[sku2] ?? 0
      const kolon = 'video_hak'
      const sahip = uid || pyStr(islem?.uid)
      if (geri > 0 && sahip) {
        await db.prepare(
          `UPDATE users SET ${kolon} = MAX(0, COALESCE(${kolon}, 0) - ?1), updated_at = ?2 WHERE uid = ?3`)
          .bind(geri, simdi(), sahip).run()
      }
      const prof = sahip ? await getUser(db, sahip) : null
      const ad = sahip ? kullaniciAdi(prof?.name, sahip) : '?'
      await kaydet({ tip: 'voided', alt_tip: oid2 || null, uid: sahip || uid, pid: tok || null,
        karar: geri > 0 ? `iade:${kolon}-${geri}` : 'yok-sayildi:boost-iade' })
      await adminq(c.env, `💸 Move Log iade: ${ad} · ${oid2 || tok || 'google'}`
        + (geri > 0 ? ` · ${geri} video hakkı geri alındı` : ''))
      return c.json({ ok: true })
    }
    if (pyTruthy(dev.subscriptionNotification)) {
      const sn = nesne(dev.subscriptionNotification)
      const tok = pyStr(sn.purchaseToken)
      const subId = pyStr(sn.subscriptionId)
      const ntype = sn.notificationType === undefined ? '' : String(sn.notificationType)
      if (!tok) {
        await kaydet({ tip: ntype || 'sub', alt_tip: subId || null, karar: 'yok-sayildi:token-yok' })
        return c.json({ ok: true })
      }
      const play = await googleSubV2(c.env, tok)
      if (play.status === 404 || play.status === 410) {
        await kaydet({ tip: ntype || 'sub', alt_tip: subId || null, pid: tok, karar: 'yok-sayildi:token-yok' })
        return c.json({ ok: true })
      }
      if (play.status !== 200 || !play.d) hata(500, 'Play abonelik doğrulanamadı')   // 5xx/ağ/503 → Pub/Sub yeniden dener
      const d = play.d
      let uid = await iapUidBul(db, tok)
      const linked = pyStr(d.linkedPurchaseToken)
      if (!uid && linked) {
        uid = await iapUidBul(db, linked)
        if (uid) {
          const ts = simdi()
          await db.prepare(
            "INSERT OR IGNORE INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, 'google-sub', ?3, ?3, ?3)")
            .bind(tok, uid, ts).run()
        }
      }
      if (!uid) {
        await kaydet({ tip: ntype || 'sub', alt_tip: subId || null, pid: tok, karar: 'kullanici-yok' })
        await adminq(c.env, `💳 Move Log bildirim: kullanıcı yok · google · ${ntype || 'sub'}`)
        return c.json({ ok: true })
      }
      const bitis = googleMaxBitis(d)
      const now = simdi()
      const durum = googleAboneDurum(pyStr(d.subscriptionState), bitis, now)
      if (durum === 'pending' || durum === 'bilinmiyor') {
        await kaydet({
          tip: ntype || 'sub', alt_tip: subId || null, uid, pid: tok,
          karar: durum === 'pending' ? 'yok-sayildi:pending' : 'yok-sayildi:durum-' + pyStr(d.subscriptionState),
          bitis,
        })
        return c.json({ ok: true })
      }
      const prof = await getUser(db, uid)
      const karar = await abonelikUygula(db, uid, {
        aktif: durum === 'aktif', bitis,
      }, { env: c.env, ad: kullaniciAdi(prof?.name, uid), platform: 'google', tip: ntype || 'sub' })
      await kaydet({ tip: ntype || 'sub', alt_tip: subId || null, uid, pid: tok, karar, bitis })
      return c.json({ ok: true })
    }
    await kaydet({ karar: 'yok-sayildi:bos' })
    return c.json({ ok: true })
  } catch (e) {
    if (e instanceof Hata) throw e
    try { await kaydet({ karar: hataKisa(e) }) } catch { /* yazılamazsa da 500 */ }
    hata(500, 'bildirim işlenemedi')
  }
})

// ---------- GET /api/integrity/nonce (main.py:1746-1751) ----------
g.get('/api/integrity/nonce', authUser, async (c) => {
  const n = tokenUrlsafe24()
  // kullanıcı başına TEK nonce; yenisi eskisini ezer. Yazım hatası FAIL-OPEN'a düşer (nonce_ok=true kalır).
  try {
    await c.env.KV.put('integrity_nonce:' + c.get('user'), JSON.stringify({ n, ts: simdi() }), { expirationTtl: 600 })
  } catch { /* yutulur */ }
  return c.json({ nonce: n })
})

// ---------- POST /api/integrity (main.py:1754-1780) — FAIL-OPEN (Hooder olayı) ----------
g.post('/api/integrity', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const db = c.env.DB
  const token = pyStr(body.token)
  const enforce = await kvBayrak(c.env, 'INTEGRITY_ENFORCE')
  if (!token) {
    // İstemci token üretemedi (Play Services eski / kota / ağ). Bu HİLE DEĞİL.
    await attStat(db, 'android', 'token_yok')
    return c.json({ ok: !enforce, reason: 'no-token' })
  }
  const payload = await integrityCoz(c.env, token)
  if (payload === null) {
    await attStat(db, 'android', 'dogrulanamadi')
    return c.json({ ok: true, reason: 'unavailable' })     // decode hazır değil → kilitleme yok
  }
  const appV = pyStr(nesne(payload.appIntegrity).appRecognitionVerdict)
  const licV = pyStr(nesne(payload.accountDetails).appLicensingVerdict)
  const devHam = nesne(payload.deviceIntegrity).deviceRecognitionVerdict
  const devV = pyTruthy(devHam) ? devHam : []
  const nrec = pyStr(nesne(payload.requestDetails).nonce)
  let nonceOk = true
  const saved = await kvNonceOku(c.env, 'integrity_nonce:' + user)
  if (saved && nrec) nonceOk = nrec === saved.n && simdi() - saved.ts < 600
  // Anti-korsan/sideload: uygulama Play'den + kullanıcı lisanslı olmalı; cihaz integrity ŞART DEĞİL
  const good = appV === 'PLAY_RECOGNIZED' && (licV === 'LICENSED' || licV === 'UNEVALUATED') && nonceOk
  await attStat(db, 'android', good ? 'gecti' : 'dogrulanamadi')
  return c.json({
    ok: good || !enforce, enforced: enforce,
    verdict: { app: appV, lic: licV, device: devV, nonce_ok: nonceOk },
  })
})

// ---------- GET /api/attest/challenge (main.py:1822-1827) ----------
// 🔴 17.09 YARIŞ FİKSİ: challenge kullanıcı başına TEK anahtarda tutuluyordu ve her çağrı öncekini
// EZİYORDU. validate() birden çok yoldan tetiklendiği için iki attest aynı anda koşuyor, ikinci
// challenge birincisini eziyor ve birinci istek `nonce` hatasıyla düşüyordu (17.09 loglarında her
// hatanın ~500 ms sonrasında aynı kullanıcının başarılı kaydı var). Artık challenge KENDİSİYLE
// anahtarlanıyor → eşzamanlı istekler birbirini ezemez, üstelik tek kullanımlık (replay koruması).
g.get('/api/attest/challenge', authUser, async (c) => {
  const ch = tokenUrlsafe24()
  const user = c.get('user')
  try {
    await c.env.KV.put('attest_ch:' + ch, JSON.stringify({ n: user, ts: simdi() }), { expirationTtl: 600 })
    // Sahadaki 1.66/1.67 istemcileri challenge'ı geri GÖNDERMEZ → uid'li eski yol korunuyor.
    await c.env.KV.put('attest_challenge:' + user, JSON.stringify({ n: ch, ts: simdi() }), { expirationTtl: 600 })
  } catch { /* yutulur */ }
  return c.json({ challenge: ch })
})

/** Challenge çözümle: yeni istemci challenge'ı geri yollar (tek kullanımlık, sahibi doğrulanır);
 *  eski istemci yollamaz → uid'li eski kayda düşülür. Boş dönerse "challenge yok" demektir. */
async function attestChallengeAl(env: Env, user: string, gelen: string): Promise<string> {
  if (gelen) {
    const kayit = await kvNonceOku(env, 'attest_ch:' + gelen)
    if (!kayit || kayit.n !== user || simdi() - kayit.ts >= 600) return ''
    try { await env.KV.delete('attest_ch:' + gelen) } catch { /* yutulur */ }
    return gelen
  }
  const saved = await kvNonceOku(env, 'attest_challenge:' + user)
  return saved && simdi() - saved.ts < 600 ? saved.n : ''
}

// ---------- POST /api/attest (main.py:1830-1857) — integrity'den de agresif FAIL-OPEN ----------
g.post('/api/attest', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const db = c.env.DB
  const att = pyStr(body.attestation)
  const enforce = await kvBayrak(c.env, 'APPATTEST_ENFORCE')
  const ch = await attestChallengeAl(c.env, user, pyStr(body.challenge))
  if (!att || !ch) {
    // attestation gelmedi / challenge süresi geçti → istemci aksaklığı, hile değil.
    // 🔴 FİKS 17.09 — ZORLAMA TUTARSIZLIĞI. Burası `ok: true` sabitti: APPATTEST_ENFORCE açılsa
    // bile "attestation hiç göndermeyen" istemci geçiyordu, yani zorlama DİŞSİZDİ (yalnız
    // "doğrulama koştu ve ok=false" dalında devreye giriyordu — hile için en kolay yol
    // attestation'ı hiç göndermemekti). Bayrak KAPALIYKEN davranış AYNEN aynı (ok: true).
    await attStat(db, 'ios', 'token_yok')
    return c.json({ ok: !enforce, verified: false, reason: 'no-attestation', enforced: enforce })
  }
  let sonuc: AttestSonuc
  try {
    sonuc = await appAttestDogrula(c.env, att, ch, pyStr(body.keyId))
  } catch (e) {
    console.log('appattest istisna:', String(e).slice(0, 100))
    await attStat(db, 'ios', 'dogrulanamadi')
    // 🔴 FİKS 17.09: istisna yolu da `ok: true` sabitti → bozuk/kasıtlı hatalı attestation
    // göndermek zorlamayı atlamanın ikinci yoluydu. Bayrak kapalıyken davranış değişmez.
    return c.json({ ok: !enforce, verified: false, reason: 'unavailable', enforced: enforce })
  }
  console.log(`appattest user=${user} ok=${sonuc.ok} (${sonuc.why}) ortam=${sonuc.ortam || '-'} `
    + `kat=${sonuc.valKat ?? '-'} sur=${sonuc.bundleVer ?? '-'}`)
  await attStat(db, 'ios', sonuc.ok ? 'gecti' : 'dogrulanamadi')
  if (sonuc.ok) {
    await kullaniciGarantile(db, user)
    const ts = simdi()
    if (sonuc.keyId) {
      // 🔴 Apple: "make sure that the public key doesn't already have an association with another
      // user" — tekrar saldırısı koruması. Aynı Secure Enclave anahtarı iki cihazda VAR OLAMAZ;
      // başka bir hesapta görünüyorsa bu hile işaretidir → bağlama, reddet.
      const sahip = await db.prepare('SELECT uid FROM attest_keys WHERE key_id = ?1')
        .bind(sonuc.keyId).first<{ uid: string }>()
      if (sahip && sahip.uid !== user) {
        console.log(`appattest ANAHTAR CAKISMASI key=${sonuc.keyId.slice(0, 12)} sahip=${sahip.uid} isteyen=${user}`)
        await attStat(db, 'ios', 'anahtar-cakismasi')
        return c.json({ ok: !enforce, verified: false, reason: 'key-owned-by-another-user', enforced: enforce })
      }
      await db.batch([
        // Apple: "Be prepared to store multiple (key, receipt) pairs for each user. Store one pair
        // for each device." + ortam ayrımı ("keep development pairs separate from production pairs")
        db.prepare(
          `INSERT INTO attest_keys (key_id, uid, pubkey, receipt, counter, env, val_kat, bundle_ver,
             created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8, ?8)
           ON CONFLICT(key_id) DO UPDATE SET uid = ?2, pubkey = ?3, receipt = ?4,
             counter = CASE WHEN attest_keys.pubkey = ?3 THEN attest_keys.counter ELSE 0 END,
             env = ?5, val_kat = ?6, bundle_ver = ?7, updated_at = ?8`)
          .bind(sonuc.keyId, user, sonuc.pubkey, sonuc.receipt || null, sonuc.ortam,
            sonuc.valKat, sonuc.bundleVer, ts),
        // users.attest_key = "bu hesabın EN SON anahtarı". Bedava-aksiyon cihaz-dedup'u onu BEŞ
        // yerde okuyor (grup1/grup2/grup3/grup4) — kolon BİLEREK sürdürülüyor.
        db.prepare(
          // 🔴 FİKS 17.09 — SAYAÇ SIFIRLAMA. Aynı key_id ile tekrar attestation gelince counter 0'a
          // çekiliyordu; Secure Enclave sayacı ilerlemişken DB sıfırlanırsa daha önce görülmüş
          // DÜŞÜK counter'lı bir assertion `counter <= onceki` kontrolünü geçer (replay penceresi).
          // Artık sıfırlama YALNIZ anahtar gerçekten değiştiyse (pubkey farklıysa) yapılıyor.
          `UPDATE users SET attested = ?1, attest_key = ?2, attest_pubkey = ?3,
             attest_counter = CASE WHEN attest_pubkey = ?3 THEN COALESCE(attest_counter, 0) ELSE 0 END,
             attest_receipt = ?4, updated_at = ?1 WHERE uid = ?5`)
          .bind(ts, sonuc.keyId, sonuc.pubkey, sonuc.receipt || null, user),
      ])
    } else {
      await db.prepare('UPDATE users SET attested = ?1, updated_at = ?1 WHERE uid = ?2').bind(ts, user).run()
    }
  }
  // verified: istemci keyId'yi YALNIZ bu true ise Keychain'e yazar (doğrulanmamış anahtar saklanırsa
  // sonsuza dek assertion denenir ve attestation bir daha hiç yapılmaz).
  return c.json({ ok: sonuc.ok || !enforce, verified: sonuc.ok, enforced: enforce })
})

// ---------- POST /api/attest/assert (17.09 YENİ) ----------
// Attestation ömür boyu bir kezdir; SONRAKİ açılışları koruyan şey assertion'dır. Sunucu, attestation'da
// sakladığı açık anahtarla imzayı doğrular ve counter'ın KESİN ARTTIĞINI görür. FAIL-OPEN korunur.
g.post('/api/attest/assert', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const db = c.env.DB
  const enforce = await kvBayrak(c.env, 'APPATTEST_ENFORCE')
  const asr = pyStr(body.assertion)
  const ch = await attestChallengeAl(c.env, user, pyStr(body.challenge))
  const istemciKeyId = pyStr(body.keyId)
  // Kaynak doğruluk artık attest_keys: Apple anahtarı KULLANICIYA + CİHAZA bağlar.
  const k = istemciKeyId
    ? await db.prepare('SELECT uid, pubkey, counter, env FROM attest_keys WHERE key_id = ?1')
      .bind(istemciKeyId).first<{ uid: string; pubkey: string; counter: number; env: string }>()
    : null
  if (k && k.uid !== user) {
    // Apple: "the public key doesn't already have an association with another user"
    console.log(`appattest-assert ANAHTAR BASKA KULLANICIDA key=${istemciKeyId.slice(0, 12)} sahip=${k.uid} isteyen=${user}`)
    await attStat(db, 'ios', 'anahtar-cakismasi')
    return c.json({ ok: !enforce, verified: false, reason: 'key-owned-by-another-user', enforced: enforce })
  }
  let pub = (k?.pubkey || '').trim()
  let onceki = Number(k?.counter ?? 0)
  if (!pub) {
    // GERİYE DÖNÜK: 0009 öncesi attest etmiş hesaplarda anahtar yalnız users satırındadır.
    const p = await db.prepare('SELECT attest_pubkey, attest_counter, attest_key FROM users WHERE uid = ?1')
      .bind(user).first<{ attest_pubkey: string | null; attest_counter: number | null; attest_key: string | null }>()
    if (istemciKeyId && p?.attest_key && istemciKeyId !== p.attest_key) {
      await attStat(db, 'ios', 'dogrulanamadi')
      return c.json({ ok: !enforce, verified: false, reason: 'key-mismatch', enforced: enforce })
    }
    pub = (p?.attest_pubkey || '').trim()
    onceki = Number(p?.attest_counter ?? 0)
  }
  if (!asr || !ch || !pub) {
    // henüz attestation yok / challenge yok → istemci bir sonraki açılışta attest eder.
    // 🔴 FİKS 17.09 — attest ucuyla aynı tutarsızlık: `ok: true` sabitti, zorlama açıkken bile
    // assertion göndermeyen istemci geçiyordu. Bayrak kapalıyken davranış AYNEN aynı.
    await attStat(db, 'ios', 'token_yok')
    return c.json({ ok: !enforce, verified: false, reason: pub ? 'no-assertion' : 'no-attestation', enforced: enforce })
  }
  let sonuc: AsrSonuc
  try {
    sonuc = await appAttestAssertDogrula(c.env, asr, ch, pub, onceki)
  } catch (e) {
    console.log('appattest assert istisna:', String(e).slice(0, 100))
    await attStat(db, 'ios', 'dogrulanamadi')
    // 🔴 FİKS 17.09: assert istisna yolu da `ok: true` sabitti (bkz. attest ucu). Bayrak kapalı → aynı.
    return c.json({ ok: !enforce, verified: false, reason: 'unavailable', enforced: enforce })
  }
  console.log(`appattest-assert user=${user} ok=${sonuc.ok} (${sonuc.why}) counter=${sonuc.counter} `
    + `kat=${sonuc.valKat ?? '-'} sur=${sonuc.bundleVer ?? '-'}`)
  await attStat(db, 'ios', sonuc.ok ? 'assert-gecti' : 'assert-dusuk')
  if (sonuc.ok) {
    const ts = simdi()
    const yaz = [
      db.prepare('UPDATE users SET attested = ?1, attest_counter = ?2, updated_at = ?1 WHERE uid = ?3')
        .bind(ts, sonuc.counter, user),
    ]
    // Apple: "Store counter to use ... when verifying the next assertion." + uzantı sinyallerini
    // güncelle (yeni değer yoksa eskisi korunur — COALESCE).
    if (k) yaz.push(db.prepare(
      `UPDATE attest_keys SET counter = ?2, val_kat = COALESCE(?3, val_kat),
         bundle_ver = COALESCE(?4, bundle_ver), updated_at = ?5 WHERE key_id = ?1`)
      .bind(istemciKeyId, sonuc.counter, sonuc.valKat, sonuc.bundleVer, ts))
    await db.batch(yaz)
  }
  return c.json({ ok: sonuc.ok || !enforce, verified: sonuc.ok, enforced: enforce })
})

// ---------- GET /api/local-renders (main.py:2166-2184) ----------
g.get('/api/local-renders', authUser, async (c) => {
  const user = c.get('user')
  const db = c.env.DB
  // SÜRÜM İŞARETİ damgası: saatte en çok 1 yazım; yazılamasa da liste döner (try/except eşleniği)
  try {
    const row = await db.prepare('SELECT yerel_son FROM users WHERE uid = ?1').bind(user).first<{ yerel_son: number | null }>()
    const son = Number(row?.yerel_son ?? 0) || 0
    if (Date.now() / 1000 - son > 3600) {
      await kullaniciGarantile(db, user)
      const ts = simdi()
      await db.prepare('UPDATE users SET yerel_son = ?1, updated_at = ?1 WHERE uid = ?2').bind(ts, user).run()
    }
  } catch { /* yutulur */ }
  let lst: Record<string, unknown>[] = []
  try {
    const raw = await c.env.KV.get('yerelq:' + user)
    if (raw) {
      const v = JSON.parse(raw)
      if (Array.isArray(v)) lst = v as Record<string, unknown>[]
    }
  } catch {
    lst = []
  }
  // 7 günden eski iş bayat — filtrelenir ama DEPOYA GERİ YAZILMAZ (main.py:2182-2183 birebir)
  const kesim = Date.now() / 1000 - 7 * 86400
  lst = lst.filter((x) => Number(nesne(x).ts ?? 0) > kesim)
  // 05.11.2026 ORTAK SÜRÜŞ: `grup` işleri yalnız ?grup=1 diyen (iOS 1.73+ / Android 1.76+) istemciye
  // verilir. Eski sürüm bu işi eş sürücüsüz, sıradan 3D video olarak üretirdi (yanlış/çift video).
  if (c.req.query('grup') !== '1') lst = lst.filter((x) => !nesne(x).grup)
  return c.json({ pending: lst })
})

// ---------- POST /api/local-renders/done (main.py:2187-2201) ----------
g.post('/api/local-renders/done', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const frm = Math.trunc(Number(body.from ?? 0))          // NaN olursa hiçbir kayıt eşleşmez (silinmez)
  let lst: Record<string, unknown>[] = []
  try {
    const raw = await c.env.KV.get('yerelq:' + user)
    if (raw) {
      const v = JSON.parse(raw)
      if (Array.isArray(v)) lst = v as Record<string, unknown>[]
    }
  } catch {
    lst = []
  }
  lst = lst.filter((x) => Math.trunc(Number(nesne(x).from ?? 0)) !== frm)
  try {
    await c.env.KV.put('yerelq:' + user, JSON.stringify(lst))
  } catch { /* yazma hatası sessizce yutulur (main.py:2196-2200) */ }
  return c.json({ ok: true })   // dosya yoksa da ok — idempotent; IDOR yok (anahtar user'dan)
})

// ---------- GET /api/groupvideo (main.py:2879-2882) ----------
g.get('/api/groupvideo', authUser, async (c) => {
  const pref = await jsonGet<string>(c.env.DB, c.get('user'), 'prefs_json', 'group_video')
  return c.json({ pref: pref ?? 'both' })
})

// ---------- PUT /api/groupvideo (main.py:2885-2893) ----------
g.put('/api/groupvideo', authUser, async (c) => {
  const body = await bodyAl(c)
  const pref = pyStr(body.pref)
  if (pref !== 'both' && pref !== 'group' && pref !== 'solo') hata(400, 'pref both|group|solo olmalı')
  const user = c.get('user')
  await kullaniciGarantile(c.env.DB, user)
  await jsonSet(c.env.DB, user, 'prefs_json', 'group_video', pref)
  return c.json({ pref })
})

// ---------- POST /api/routes/share (main.py:3045-3084) ----------
const SRB: Record<string, string> = {
  en: "{u} sent you a route to ride 🗺️ Check 'Routes shared with you'.",
  tr: "{u} sana sürmen için bir rota gönderdi 🗺️ 'Sana gelen rotalar'a bak.",
  es: '{u} te envió una ruta para rodar 🗺️', fr: "{u} t'a envoyé un itinéraire à rouler 🗺️",
  de: '{u} hat dir eine Route geschickt 🗺️', it: '{u} ti ha inviato un percorso da guidare 🗺️',
  pt: '{u} te enviou uma rota para pilotar 🗺️', ru: '{u} отправил тебе маршрут 🗺️',
  ja: '{u}さんがルートを送りました🗺️', zh: '{u} 给你发了一条路线 🗺️',
  ko: '{u}님이 달릴 루트를 보냈어요 🗺️', ar: 'أرسل لك {u} مساراً 🗺️', hi: '{u} ने आपको एक रूट भेजा 🗺️',
}

g.post('/api/routes/share', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const db = c.env.DB
  const rid = pyTruthy(body.ride_id) ? String(body.ride_id) : ''
  // kaynak: videos (cloud_videos) → yoksa rides (detected_rides); kendi sürüşü olmalı
  type KaynakRow = { uid: string | null; km: number | null; date: string | null; ts: number; to_ts: number }
  const video = await db.prepare('SELECT uid, km, date, ts, to_ts FROM videos WHERE rid = ?1').bind(rid).first<KaynakRow>()
  const src = video ?? await db.prepare('SELECT uid, km, date, ts, to_ts FROM rides WHERE rid = ?1').bind(rid).first<KaynakRow>()
  // IDOR: sahiplik ihlali 404'e gizlenir (varlık sızdırmaz) — ham uid karşılaştırması (main.py:3051)
  if (!src || src.uid !== user) hata(404, 'rota bulunamadı')
  let targets: string[] = []
  const tou = pyTruthy(body.to_user) ? String(body.to_user) : ''
  if (tou) {
    const f = await db.prepare('SELECT 1 AS x FROM friends WHERE uid = ?1 AND friend_uid = ?2').bind(user, tou).first()
    if (!f) hata(400, 'sadece arkadaşına paylaşabilirsin')
    targets = [tou]
  }
  const cid = pyTruthy(body.to_club) ? String(body.to_club) : ''
  if (cid) {                                     // İKİSİ DE verilirse kulüp KAZANIR (targets ezilir)
    const klp = await db.prepare('SELECT cid FROM clubs WHERE cid = ?1').bind(cid).first()
    const uyeler = klp
      ? (await db.prepare('SELECT uid FROM club_members WHERE cid = ?1').bind(cid).all<{ uid: string }>()).results.map((x) => x.uid)
      : []
    if (!klp || !uyeler.includes(user)) hata(404, 'kulüp bulunamadı')
    targets = uyeler.filter((m) => m !== user)   // gönderen hariç TÜM üyeler
  }
  if (!targets.length) hata(400, 'hedef yok')
  const me = await profileOf(c.env, db, user)
  const ts = simdi()
  const sid = 'sr' + ts + hexRasgele(3)
  await db.batch([
    db.prepare(
      'INSERT INTO shared_routes (sid, from_uid, ride_id, km, date, ts, rideref_ts, rideref_to, created_at, updated_at) ' +
      'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?6, ?6)')
      .bind(sid, user, rid,
        pyTruthy(src.km) ? Number(src.km) : 0,
        pyTruthy(src.date) ? String(src.date) : '',
        ts,
        Math.trunc(Number(src.ts ?? 0) || 0),
        Math.trunc(Number(src.to_ts ?? 0) || 0)),
    ...targets.map((t) =>
      db.prepare('INSERT INTO shared_route_targets (sid, uid, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)').bind(sid, t, ts)),
  ])
  // push metni hedefin dilinde (profiles.lang, yoksa en)
  const yer = targets.map(() => '?').join(',')
  const diller = new Map<string, string | null>()
  for (const r of (await db.prepare(`SELECT uid, lang FROM users WHERE uid IN (${yer})`).bind(...targets)
    .all<{ uid: string; lang: string | null }>()).results) diller.set(r.uid, r.lang)
  const gonderen = pyTruthy(me.name) ? String(me.name) : '@' + (pyTruthy(me.handle) ? String(me.handle) : 'rider')
  for (const t of targets) {
    const lng = pyTruthy(diller.get(t)) ? String(diller.get(t)) : 'en'
    await pushq(c.env, t, 'Move Log', (SRB[lng] ?? SRB.en).replaceAll('{u}', gonderen))
  }
  return c.json({ ok: true, id: sid, sent: targets.length })
})

// ---------- GET /api/routes/shared (main.py:3087-3099) ----------
g.get('/api/routes/shared', authUser, async (c) => {
  const user = c.get('user')
  const db = c.env.DB
  // O(N) tam tarama yerine indeksli sorgu (sözleşme cf_mapping); en yeni 50, ts NULL'a karşı COALESCE
  const rows = (await db.prepare(
    'SELECT sr.sid, sr.from_uid, sr.km, sr.date, sr.ts, sr.ride_id, srt.ridden_at ' +
    'FROM shared_route_targets srt JOIN shared_routes sr ON sr.sid = srt.sid ' +
    'WHERE srt.uid = ?1 ORDER BY COALESCE(sr.ts, 0) DESC LIMIT 50')
    .bind(user)
    .all<{ sid: string; from_uid: string; km: number | null; date: string | null; ts: number | null; ride_id: string | null; ridden_at: number | null }>()).results
  const kimler = [...new Set(rows.map((r) => r.from_uid))]
  const adlar = new Map<string, string | null>()
  if (kimler.length) {
    const yer = kimler.map(() => '?').join(',')
    for (const r of (await db.prepare(`SELECT uid, name FROM users WHERE uid IN (${yer})`).bind(...kimler)
      .all<{ uid: string; name: string | null }>()).results) adlar.set(r.uid, r.name)
  }
  const routes = rows.map((r) => ({
    id: r.sid,
    from_name: pyTruthy(adlar.get(r.from_uid)) ? String(adlar.get(r.from_uid)) : r.from_uid,   // _profile_of.name eşleniği
    from: r.from_uid,
    km: r.km,
    date: r.date,
    ts: r.ts,
    ride_id: r.ride_id,
    ridden: !!r.ridden_at,   // işaretleyen uç GRUP 3: POST /api/internal/register-ride
  }))
  return c.json({ routes })
})

// ═══════════════════════════════════════════════════════════════════════════════════════
// 05.11.2026 MOVE LOG PRO — TEK SEFERLİK (abonelik YOK). Açtığı: ortak sürüş videoları.
//   POST /api/pro/apple  {jws}    — StoreKit 2 imzalı işlem (zincir Apple Root G3'e pinli)
//   POST /api/pro/google {token}  — Play purchases.products "pro"
// Sahiplik: aynı işlem (originalTransactionId / orderId) başka Move Log hesabına bağlıysa 409.
// İdempotent: aynı işlem aynı hesaptan tekrar gelirse yalnız pro=1 teyit edilir.
// ═══════════════════════════════════════════════════════════════════════════════════════
const PRO_APPLE = 'com.nickdegs.kisisel.pro'
const PRO_GOOGLE = 'pro'

async function proVer(env: Env, user: string, tid: string, pid: string, platform: string): Promise<void> {
  const db = env.DB
  const eski = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(tid).first<{ uid: string }>()
  if (eski && eski.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
  await kullaniciGarantile(db, user)
  const ts = simdi()
  const islem = [db.prepare('UPDATE users SET pro = 1, pro_at = COALESCE(pro_at, ?1), updated_at = ?1 WHERE uid = ?2').bind(ts, user)]
  if (!eski) islem.unshift(db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
    .bind(tid, user, pid, ts))
  await db.batch(islem)
  if (!eski) {
    const prof = await getUser(db, user)
    const ad = pyTruthy(prof?.name) ? String(prof!.name) : user.slice(0, 10)
    await adminq(env, `💰 Move Log PRO (tek seferlik)\n${ad} · ${platform}\nİşlem: ${tid}`)
  }
}

g.post('/api/pro/apple', authUser, async (c) => {
  const body = await bodyAl(c)
  const p = await storekitJwsDogrula(pyStr(body.jws))
  if (!p || p.bundleId !== IAP_BUNDLE_ID) hata(400, 'geçersiz veya doğrulanamayan işlem')
  if (p.productId !== PRO_APPLE) hata(400, 'bilinmeyen ürün')
  if (p.revocationDate) hata(400, 'işlem iade edilmiş')
  const tid = pyStr(p.originalTransactionId ?? p.transactionId)
  if (!tid) hata(400, 'işlem kimliği yok')
  await proVer(c.env, c.get('user'), tid, PRO_APPLE, 'iOS')
  return c.json({ ok: true, pro: true })
})

g.post('/api/pro/google', authUser, async (c) => {
  const body = await bodyAl(c)
  const tok = pyStr(body.token)
  if (!tok) hata(400, 'eksik satın alma')
  const at = await saErisimToken(c.env, 'androidpublisher')
  if (!at) hata(503, 'doğrulama servisi hazır değil')
  const r = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PKG}/purchases/products/${PRO_GOOGLE}/tokens/${encodeURIComponent(tok)}`,
    { headers: { Authorization: 'Bearer ' + at } })
  if (r.status !== 200) hata(400, 'satın alma doğrulanamadı')
  const d = (await r.json()) as Record<string, unknown>
  if (d.purchaseState !== 0) hata(400, 'satın alma tamamlanmadı')
  const tid = d.orderId === undefined ? tok : pyStr(d.orderId)
  await proVer(c.env, c.get('user'), tid, PRO_GOOGLE, 'Android')
  return c.json({ ok: true, pro: true })
})

// ═══════════════════════════════════════════════════════════════════════════════════════
// 13.12.2026 MOVE LOG TAM SÜRÜM — ANDROID (Barış: "Android'i ücretli yap, iOS'la aynı"; 14,99 $ tek seferlik)
//   POST /api/tamsurum/google {token} — Play purchases.products "tam_surum" (kalıcı ürün, tüketilmez)
// iOS'ta hak StoreKit'te kalır, sunucu bilmez. Android'de Play sahipliği yine asıl kaynak; sunucu kaydı
// (iap_transactions + users.prefs_json.tam_surum) muhasebe + Telegram bildirimi + /api/profile `tam_surum` yedeği.
// Sahiplik: aynı orderId başka hesaba bağlıysa 409 (pro/boost ile aynı kural). İdempotent.
// ═══════════════════════════════════════════════════════════════════════════════════════
const TAMSURUM_GOOGLE = 'tam_surum'

g.post('/api/tamsurum/google', authUser, async (c) => {
  const body = await bodyAl(c)
  const user = c.get('user')
  const tok = pyStr(body.token)
  if (!tok) hata(400, 'eksik satın alma')
  const at = await saErisimToken(c.env, 'androidpublisher')
  if (!at) hata(503, 'doğrulama servisi hazır değil')
  const r = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${ANDROID_PKG}/purchases/products/${TAMSURUM_GOOGLE}/tokens/${encodeURIComponent(tok)}`,
    { headers: { Authorization: 'Bearer ' + at } })
  if (r.status !== 200) hata(400, 'satın alma doğrulanamadı')
  const d = (await r.json()) as Record<string, unknown>
  if (d.purchaseState !== 0) hata(400, 'satın alma tamamlanmadı')      // 0 = purchased (PENDING=2 → 400, istemci bekler)
  const tid = d.orderId === undefined ? tok : pyStr(d.orderId)
  const db = c.env.DB
  const eski = await db.prepare('SELECT uid FROM iap_transactions WHERE tid = ?1').bind(tid).first<{ uid: string }>()
  if (eski && eski.uid !== user) hata(409, 'bu satin alma baska hesaba ait')
  await kullaniciGarantile(db, user)
  const ts = simdi()
  const islem = [db.prepare(
    `UPDATE users SET prefs_json = json_set(COALESCE(prefs_json, '{}'), '$.tam_surum', json('true')), updated_at = ?1 WHERE uid = ?2`)
    .bind(ts, user)]
  if (!eski) islem.unshift(db.prepare('INSERT INTO iap_transactions (tid, uid, pid, ts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4, ?4)')
    .bind(tid, user, TAMSURUM_GOOGLE, ts))
  await db.batch(islem)
  if (!eski) {
    const prof = await getUser(db, user)
    const ad = pyTruthy(prof?.name) ? String(prof!.name) : user.slice(0, 10)
    await adminq(c.env, `💰 Move Log Tam Sürüm (tek seferlik)\n${ad} · Android\nİşlem: ${tid}`)
  }
  return c.json({ ok: true, tam_surum: true, already: !!eski })
})

export default g
