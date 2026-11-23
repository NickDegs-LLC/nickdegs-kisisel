-- 0018 — Move Log iOS "ilk video hediye" (23.11.2026, Barış): uygulama ücretsiz, ilk video hediye,
-- sonrası tek seferlik Tam Sürüm (com.nickdegs.kisisel.tamsurum, 4,99 $, StoreKit cihazda doğrular).
-- `videos` satırları R2 temizliğiyle silindiği için sayım oradan yapılamaz → kalıcı sayaç.
ALTER TABLE users ADD COLUMN video_uretilen INTEGER NOT NULL DEFAULT 0;
