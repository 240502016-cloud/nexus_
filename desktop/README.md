# Nexus Desktop

Windows masaüstü istemcisi mevcut React arayüzünü, Core API'yi ve WebRTC bağlantılarını paylaşır.
Backend/veritabanı için ayrı bir masaüstü kurulumu gerekmez.

## Gereksinimler

- Windows 10/11 x64
- Node.js (yalnız geliştirme/paketleme için)
- Çalışan Nexus sunucusu; varsayılan `https://nexus.cekin.gen.tr`

## Geliştirme

```powershell
cd desktop
npm.cmd install
npm.cmd run dev
```

Farklı yerel sunucu için Electron sürecine `NEXUS_SERVER_URL=http://127.0.0.1:8081` verilebilir.
HTTPS yalnız `localhost`/`127.0.0.1` geliştirmesinde isteğe bağlıdır.

## Windows installer

```powershell
cd desktop
npm.cmd ci
npm.cmd run dist
```

Çıktı `desktop/release/NexusSetup-<version>-x64.exe` olur. NSIS kurulumu kullanıcı başına çalışır,
Start Menu ve masaüstü kısayollarını oluşturur ve Windows'un standart kaldırma ekranına kaydolur.

## Release ve auto-update

Aynı build'den çıkan:

- `NexusSetup-*.exe`
- `NexusSetup-*.exe.blockmap`
- `latest.yml`

dosyaları birlikte `https://nexus.cekin.gen.tr/desktop-updates/` altında yayınlanır. Metadata veya
installer'ı farklı build'lerden karıştırmak checksum doğrulamasını bozar. Sonra
`Nexus-Kurulum.exe` sembolik bağlantısı yeni installer'a yönlendirilir (`/indir` onu indirir).

Otomatik güncelleme 1.0.2'den itibaren varsayılan olarak açıktır: istemci açılışta ve dört saatte
bir `latest.yml`'yi denetler, yeni sürümü arka planda indirir, bildirim gösterir; bildirime
tıklanınca ya da Nexus'tan çıkılınca sessizce kurar. Kullanıcı Ayarlar → Gelişmiş'ten kapatabilir.

Kod imzası henüz yok: installer imzasızdır (Windows SmartScreen uyarı verir) ve
`win.verifyUpdateCodeSignature` bu yüzden `false`'tur. Paket bütünlüğü HTTPS ve `latest.yml`'deki
SHA-512 özetiyle doğrulanır. Kod imzalama sertifikası alındığında `verifyUpdateCodeSignature`
yeniden `true` yapılmalı; sertifikanın subject/common-name değeri `signtoolOptions.publisherName`
(`Nexus Communication Platform`) ile aynı olmalıdır. 1.0.1 imza doğrulamasıyla derlendiği için
1.0.1 kullanıcıları 1.0.2'yi bir kez `/indir`'den elle kurmalıdır.

## Runtime güvenliği

- Uygulama kaynakları `nexus://app` üzerinden yerelden yüklenir.
- Node.js renderer'da kapalıdır; preload yalnız sınırlı, tipli eylemler açar.
- Token Windows DPAPI tabanlı `safeStorage` ile şifrelenir.
- Navigasyon ve popup'lar uygulama içinde açılmaz.
- Mikrofon/kamera/ekran izinleri yalnız yerel uygulama origin'ine verilir.
