import { desktopBridge } from "../desktopBridge";
import pcmPlayerWorkletUrl from "./pcmPlayerWorklet.js?url";

/**
 * Masaüstü uygulamasında yayın sesi. Ana süreçteki yardımcı, Windows'un uygulama bazlı ses
 * yakalama API'siyle sesi alır: tüm ekranda Nexus hariç sistem sesi, pencerede yalnız o
 * uygulamanın sesi. Böylece yayını izleyenler görüşmedeki konuşmaları (kendi seslerini) yankı
 * olarak duymaz. Bu modül gelen PCM'i bir MediaStreamTrack'e çevirir.
 */
export interface DesktopShareAudio {
  track: MediaStreamTrack;
  stop(): void;
}

let active: DesktopShareAudio | null = null;

export function stopDesktopShareAudio(): void {
  active?.stop();
  active = null;
}

export async function startDesktopShareAudio(
  sourceId: string,
  onEnded: () => void,
): Promise<DesktopShareAudio | null> {
  stopDesktopShareAudio();
  const context = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
  let unsubscribeData: () => void = () => undefined;
  let unsubscribeEnded: () => void = () => undefined;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    unsubscribeData();
    unsubscribeEnded();
    desktopBridge.stopShareAudio();
    if (active?.stop === stop) active = null;
    void context.close().catch(() => undefined);
  };
  try {
    await context.audioWorklet.addModule(pcmPlayerWorkletUrl);
    const player = new AudioWorkletNode(context, "nexus-pcm-player", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const destination = context.createMediaStreamDestination();
    destination.channelCount = 2;
    player.connect(destination);
    unsubscribeData = desktopBridge.onShareAudioData((chunk) => {
      // Parça hizalı olmayabilir; kopyalanıp aktarılır.
      const copy = chunk.slice();
      player.port.postMessage(copy.buffer, [copy.buffer]);
    });
    unsubscribeEnded = desktopBridge.onShareAudioEnded(() => {
      if (stopped) return;
      stop();
      onEnded();
    });
    const started = await desktopBridge.startShareAudio(sourceId);
    if (!started || stopped) {
      stop();
      return null;
    }
    await context.resume().catch(() => undefined);
    const track = destination.stream.getAudioTracks()[0];
    if (!track) {
      stop();
      return null;
    }
    track.contentHint = "music";
    const handle: DesktopShareAudio = { track, stop };
    active = handle;
    return handle;
  } catch {
    stop();
    return null;
  }
}
