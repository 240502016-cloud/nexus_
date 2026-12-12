import { useCallback, useEffect, useState } from "react";

import { desktopBridge } from "../desktopBridge";
import type { DesktopScreenSource } from "../desktopBridge";
import type { ScreenShareRequest } from "../hooks/useVoiceChannel";
import type { VideoFrameRate, VideoQuality, VoiceSettings } from "../settings";
import { VIDEO_QUALITY_ORDER, VIDEO_QUALITY_PRESETS } from "../settings";
import { Icon } from "./Icon";

type SourceTab = "screen" | "window";

interface ScreenSharePickerProps {
  settings: VoiceSettings;
  onSettingsChange: (patch: Partial<VoiceSettings>) => void;
  onStart: (request: ScreenShareRequest) => void;
  onCancel: () => void;
}

/**
 * "Paylaş"a basınca açılan pencere.
 *
 * Masaüstü uygulamasında ekran ve pencereler küçük resimleriyle burada seçilir ve sistem sesi
 * doğrudan eklenebilir. Web'de kaynak seçimini tarayıcının kendi penceresi yapar; burada
 * yalnız kalite ve ses tercihleri belirlenir.
 */
export function ScreenSharePicker({ settings, onSettingsChange, onStart, onCancel }: ScreenSharePickerProps) {
  const isDesktop = desktopBridge.available;
  const [sources, setSources] = useState<DesktopScreenSource[] | null>(null);
  const [loading, setLoading] = useState(isDesktop);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<SourceTab>("screen");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const audio = settings.screenShareAudio;

  const loadSources = useCallback(async () => {
    if (!isDesktop) return;
    setLoading(true);
    setLoadError(null);
    try {
      const list = await desktopBridge.getScreenSources();
      setSources(list);
      if (list) {
        setSelectedId((current) => {
          if (current && list.some((source) => source.id === current)) return current;
          return list.find((source) => source.kind === "screen")?.id ?? list[0]?.id ?? null;
        });
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Ekranlar listelenemedi.");
    } finally {
      setLoading(false);
    }
  }, [isDesktop]);

  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  // Eski masaüstü sürümü kaynak listesini desteklemiyorsa sistem seçicisine düşülür.
  const pickerInApp = isDesktop && sources !== null;
  const visible = (sources ?? []).filter((source) => source.kind === tab);
  const counts = {
    screen: (sources ?? []).filter((source) => source.kind === "screen").length,
    window: (sources ?? []).filter((source) => source.kind === "window").length,
  };
  const canStart = !pickerInApp || visible.some((source) => source.id === selectedId);

  const start = () => {
    if (!canStart) return;
    onStart({ sourceId: pickerInApp ? selectedId : null, audio });
  };

  const qualityOptions = VIDEO_QUALITY_ORDER.filter((quality) => quality !== "480p");

  return (
    <div className="share-picker-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onCancel();
    }}>
      <section className="share-picker" role="dialog" aria-modal="true" aria-labelledby="share-picker-title">
        <header className="share-picker__header">
          <div>
            <h2 id="share-picker-title">Ekranını paylaş</h2>
            <p>
              {pickerInApp
                ? "Paylaşmak istediğin ekranı ya da uygulamayı seç."
                : "Ayarları seç; sonraki adımda tarayıcı ne paylaşacağını soracak."}
            </p>
          </div>
          <button type="button" className="share-picker__close" onClick={onCancel} title="Kapat" aria-label="Kapat">
            <Icon name="close" />
          </button>
        </header>

        {pickerInApp ? (
          <>
            <div className="share-picker__tabs" role="tablist">
              {(["screen", "window"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={tab === kind}
                  className={tab === kind ? "share-picker__tab share-picker__tab--active" : "share-picker__tab"}
                  onClick={() => {
                    setTab(kind);
                    // Görünmeyen sekmedeki bir kaynak seçili kalmasın: yanlış şey paylaşılmasın.
                    const inTab = (sources ?? []).filter((source) => source.kind === kind);
                    setSelectedId((current) =>
                      inTab.some((source) => source.id === current) ? current : inTab[0]?.id ?? null);
                  }}
                >
                  {kind === "screen" ? "Ekranlar" : "Uygulamalar"}
                  <span className="share-picker__count">{counts[kind]}</span>
                </button>
              ))}
              <button
                type="button"
                className="share-picker__refresh"
                onClick={() => void loadSources()}
                disabled={loading}
                title="Listeyi yenile"
              >
                <Icon name="refresh" />
              </button>
            </div>
            <div className="share-picker__grid" role="listbox" aria-label={tab === "screen" ? "Ekranlar" : "Uygulamalar"}>
              {visible.map((source) => (
                <button
                  key={source.id}
                  type="button"
                  role="option"
                  aria-selected={selectedId === source.id}
                  className={selectedId === source.id ? "share-source share-source--selected" : "share-source"}
                  onClick={() => setSelectedId(source.id)}
                  onDoubleClick={() => onStart({ sourceId: source.id, audio })}
                  title={source.name}
                >
                  <span className="share-source__thumb">
                    {source.thumbnail
                      ? <img src={source.thumbnail} alt="" draggable={false} />
                      : <Icon name={source.kind === "screen" ? "screen" : "file"} />}
                  </span>
                  <span className="share-source__name">
                    {source.icon ? <img src={source.icon} alt="" className="share-source__icon" /> : null}
                    <span>{source.name}</span>
                  </span>
                </button>
              ))}
              {!visible.length && !loading ? (
                <p className="share-picker__empty">
                  {tab === "screen" ? "Ekran bulunamadı." : "Paylaşılabilecek açık bir uygulama penceresi yok."}
                </p>
              ) : null}
              {loading && !visible.length ? <p className="share-picker__empty">Yükleniyor…</p> : null}
            </div>
          </>
        ) : (
          <div className="share-picker__browser-note">
            <Icon name="screen" />
            <div>
              <strong>Tarayıcı penceresinde seçim yapacaksın</strong>
              <span>
                Sesi de paylaşmak için açılan pencerede <b>“Sekme sesini de paylaş”</b> (sekme) ya da
                <b> “Sistem sesini de paylaş”</b> (tüm ekran) kutusunu işaretle. Masaüstü uygulamasında
                bu adım gerekmez.
              </span>
            </div>
          </div>
        )}
        {loadError ? <p className="share-picker__error">{loadError}</p> : null}

        <div className="share-picker__options">
          <label className="share-picker__option">
            <span>Kalite</span>
            <select
              value={settings.videoQuality}
              onChange={(event) => onSettingsChange({ videoQuality: event.target.value as VideoQuality })}
            >
              {qualityOptions.map((quality) => (
                <option key={quality} value={quality}>{VIDEO_QUALITY_PRESETS[quality].label}</option>
              ))}
            </select>
          </label>
          <div className="share-picker__option">
            <span>Kare hızı</span>
            <div className="share-picker__segmented">
              {([30, 60] as VideoFrameRate[]).map((fps) => (
                <button
                  key={fps}
                  type="button"
                  className={settings.videoFrameRate === fps ? "is-active" : ""}
                  onClick={() => onSettingsChange({ videoFrameRate: fps })}
                >
                  {fps} FPS
                </button>
              ))}
            </div>
          </div>
          <div className="share-picker__option">
            <span>Öncelik</span>
            <div className="share-picker__segmented">
              <button
                type="button"
                className={settings.screenShareMode === "motion" ? "is-active" : ""}
                onClick={() => onSettingsChange({ screenShareMode: "motion" })}
                title="Oyun ve video için: akıcılık korunur"
              >
                Akıcılık
              </button>
              <button
                type="button"
                className={settings.screenShareMode === "detail" ? "is-active" : ""}
                onClick={() => onSettingsChange({ screenShareMode: "detail" })}
                title="Kod ve belge için: yazılar keskin kalır"
              >
                Netlik
              </button>
            </div>
          </div>
        </div>

        <footer className="share-picker__footer">
          <label className={audio ? "share-picker__audio share-picker__audio--on" : "share-picker__audio"}>
            <input
              type="checkbox"
              checked={audio}
              onChange={(event) => onSettingsChange({ screenShareAudio: event.target.checked })}
            />
            <Icon name="volume" />
            <span>
              <strong>Sesi de paylaş</strong>
              <small>
                {!pickerInApp
                  ? "Tarayıcı penceresinde ses kutusunu işaretlemeyi unutma."
                  : tab === "window"
                    ? "Yalnız seçtiğin uygulamanın sesi yayına eklenir."
                    : "Bilgisayardan çıkan ses (oyun, müzik, video) yayına eklenir; görüşmedeki konuşmalar eklenmez."}
              </small>
            </span>
          </label>
          <div className="share-picker__actions">
            <button type="button" className="share-picker__cancel" onClick={onCancel}>Vazgeç</button>
            <button type="button" className="share-picker__start" onClick={start} disabled={!canStart}>
              <Icon name="screen" />
              {pickerInApp ? "Yayını başlat" : "Devam et"}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
