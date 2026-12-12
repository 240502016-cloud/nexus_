/**
 * Mikrofon ses işleme zinciri (yerel, ücretsiz, sunucuya yük bindirmez).
 *
 *   yapay zekâ açık : giriş (mono) → yüksek geçiren filtre → RNNoise → gürültü kapısı → çıkış
 *   yapay zekâ kapalı: giriş (mono) → yüksek geçiren filtre → kompresör → gürültü kapısı → çıkış
 *
 * RNNoise ile kompresör birlikte kullanılmaz: Web Audio kompresörü otomatik kazanç ekler ve
 * arka plan gürültüsünü RNNoise'un ayırt edemeyeceği kadar yükseltir ya da bastırdığı gürültüyü
 * geri büyütür (ölçümde RNNoise'un etkisi 30 dB'den birkaç dB'ye düşüyordu). Seviye
 * dengelemeyi o modda tarayıcının otomatik kazanç kontrolü yapar.
 *
 * - RNNoise: xiph/rnnoise'un WebAssembly sürümü. Klavye, fan, trafik, köpek havlaması gibi
 *   konuşma dışı sesleri yapay zekâ modeliyle bastırır. Tarayıcının kendi gürültü
 *   engellemesinden belirgin biçimde güçlüdür; tek çekirdeğin ~%1-2'sini kullanır.
 * - Gürültü kapısı: belirlenen seviyenin altındaki her şeyi (nefes, uzak arka plan) keser.
 *
 * AudioWorklet modülleri asenkron yüklenir. Zincir önce işlemsiz (bypass) kurulur ve
 * modüller hazır olunca araya eklenir; böylece ses bağlantısı hiç beklemez. RNNoise
 * yüklenemezse `onAiUnavailable` çağrılır ve çağıran tarayıcının standart gürültü
 * engellemesine geri dönebilir.
 */
import { NoiseGateWorkletNode, RnnoiseWorkletNode, loadRnnoise } from "@sapphi-red/web-noise-suppressor";
import noiseGateWorkletUrl from "@sapphi-red/web-noise-suppressor/noiseGateWorklet.js?url";
import rnnoiseWorkletUrl from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasmUrl from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";

import { normalizeNoiseGateLevel, type VoiceSettings } from "../settings";

/** RNNoise modeli yalnız 48 kHz'de çalışır; ses grafikleri bu hızda kurulur. */
export const PROCESSING_SAMPLE_RATE = 48_000;

export type MicrophoneChainSettings = Pick<
  VoiceSettings,
  "noiseSuppression" | "noiseSuppressionAi" | "noiseGateLevel"
>;

export interface MicrophoneChain {
  input: AudioNode;
  output: AudioNode;
  /** Zincir hazır olduğunda (worklet'ler eklendiğinde ya da atlandığında) çözülür. */
  ready: Promise<void>;
  dispose(): void;
}

let rnnoiseBinary: Promise<ArrayBuffer> | null = null;

function rnnoiseWasm(): Promise<ArrayBuffer> {
  if (!rnnoiseBinary) {
    rnnoiseBinary = loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl }).catch((error) => {
      rnnoiseBinary = null;
      throw error;
    });
  }
  return rnnoiseBinary;
}

/** 48 kHz'lik bir AudioContext açar; cihaz desteklemezse varsayılan hıza düşer. */
export function createProcessingAudioContext(): AudioContext {
  try {
    return new AudioContext({ sampleRate: PROCESSING_SAMPLE_RATE, latencyHint: "interactive" });
  } catch {
    return new AudioContext({ latencyHint: "interactive" });
  }
}

export function buildMicrophoneChain(
  context: AudioContext,
  settings: MicrophoneChainSettings,
  onAiUnavailable?: () => void,
): MicrophoneChain {
  // Stereo mikrofonlar mono'ya indirilir: RNNoise tek kanalı işler, CPU yarıya iner.
  const input = context.createGain();
  input.channelCount = 1;
  input.channelCountMode = "explicit";
  input.channelInterpretation = "speakers";
  const output = context.createGain();

  let preTail: AudioNode = input;
  const postHead: AudioNode = output;
  const staticNodes: AudioNode[] = [];
  const wantsAi = settings.noiseSuppression && settings.noiseSuppressionAi;
  const gateLevel = normalizeNoiseGateLevel(settings.noiseGateLevel);

  if (settings.noiseSuppression) {
    const highPass = context.createBiquadFilter();
    highPass.type = "highpass";
    highPass.frequency.value = 80;
    highPass.Q.value = 0.7;
    input.connect(highPass);
    preTail = highPass;
    staticNodes.push(highPass);

    if (!wantsAi) {
      const compressor = context.createDynamicsCompressor();
      compressor.threshold.value = -24;
      compressor.knee.value = 18;
      compressor.ratio.value = 3;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;
      highPass.connect(compressor);
      preTail = compressor;
      staticNodes.push(compressor);
    }
  }

  preTail.connect(postHead);

  let disposed = false;
  let rnnoise: RnnoiseWorkletNode | null = null;
  let gate: NoiseGateWorkletNode | null = null;

  const ready = (async () => {
    if (!wantsAi && !gateLevel) return;
    if (typeof AudioWorkletNode === "undefined" || !context.audioWorklet) {
      if (wantsAi) onAiUnavailable?.();
      return;
    }
    if (wantsAi) {
      try {
        if (context.sampleRate !== PROCESSING_SAMPLE_RATE) throw new Error("RNNoise 48 kHz gerektirir.");
        const [binary] = await Promise.all([rnnoiseWasm(), context.audioWorklet.addModule(rnnoiseWorkletUrl)]);
        if (disposed || context.state === "closed") return;
        rnnoise = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary: binary });
      } catch {
        rnnoise = null;
        onAiUnavailable?.();
      }
    }
    if (gateLevel) {
      try {
        await context.audioWorklet.addModule(noiseGateWorkletUrl);
        if (disposed || context.state === "closed") return;
        gate = new NoiseGateWorkletNode(context, {
          openThreshold: gateLevel,
          closeThreshold: gateLevel - 6,
          holdMs: 300,
          maxChannels: 1,
        });
      } catch {
        gate = null;
      }
    }
    if (disposed || context.state === "closed") return;
    const stages = [rnnoise, gate].filter((node): node is AudioWorkletNode => node !== null);
    if (!stages.length) return;
    preTail.disconnect(postHead);
    let previous = preTail;
    for (const stage of stages) {
      previous.connect(stage);
      previous = stage;
    }
    previous.connect(postHead);
  })();

  return {
    input,
    output,
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const node of [input, output, ...staticNodes, rnnoise, gate]) {
        try {
          node?.disconnect();
        } catch {
          // Zaten ayrılmış düğüm.
        }
      }
      rnnoise?.destroy();
      rnnoise = null;
      gate = null;
    },
  };
}
