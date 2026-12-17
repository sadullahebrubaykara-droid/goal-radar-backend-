# Gol Pusula backend — Render yapılandırması

Render servisi Node.js 22 ile çalışmalıdır.

## Gerekli ortam değişkenleri

- `PITCHAPI_KEY`: PitchAPI gizli API anahtarı.
- `SUPABASE_SERVICE_ROLE_KEY`: Supabase Project Settings → API Keys bölümündeki service_role/secret anahtarı. Bu anahtarı yalnızca Render Environment alanına girin; GitHub'a veya sohbete koymayın.
- `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase service-account JSON belgesinin tamamı. Yalnızca Render Environment alanına girin; özel anahtarı GitHub'a veya sohbete koymayın.

`SUPABASE_URL` proje URL'si için varsayılan olarak ayarlanmıştır; gerekirse Render'da ayrıca tanımlanabilir.

## Supabase ilk kurulum

Supabase SQL Editor'de `supabase/schema.sql` dosyasındaki SQL'i bir kez çalıştırın. Backend, tahmin geçmişini, biten maç sonuçlarını ve cihaz bildirim tercihlerini otomatik olarak yükler/kaydeder.

## Kontrol

- `/health`: servis, veri kaynağı, kalıcılık ve bildirim durumunu gösterir.
- `/api/matches/today?tz=Europe%2FIstanbul`: cihaz saat dilimine göre bugünkü maçları döndürür.
- `/api/predictions/history`: tahmin geçmişini döndürür.

Firebase Cloud Messaging HTTP v1 kullanılır. Firebase service account projesi Android uygulamasındaki `google-services.json` ile aynı proje olmalı ve Firebase Cloud Messaging API etkin olmalıdır.
