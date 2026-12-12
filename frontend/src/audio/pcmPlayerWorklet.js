// Masaüstü yayın sesi oynatıcısı: ana süreçten gelen 48 kHz, stereo, 16 bit PCM parçalarını
// küçük bir halka tampondan çalar. Tampon fazla dolarsa (gecikme birikirse) eski örnekler atılır.
const RATE = 48000;
const CAPACITY = RATE * 2;
const START_FRAMES = Math.round(RATE * 0.06);
const MAX_FRAMES = Math.round(RATE * 0.25);

class NexusPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(CAPACITY);
    this.right = new Float32Array(CAPACITY);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.size = 0;
    this.playing = false;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        this.active = false;
        return;
      }
      this.push(new Int16Array(event.data));
    };
  }

  push(samples) {
    const frames = samples.length >> 1;
    for (let frame = 0; frame < frames; frame += 1) {
      this.left[this.writeIndex] = samples[frame * 2] / 32768;
      this.right[this.writeIndex] = samples[frame * 2 + 1] / 32768;
      this.writeIndex = (this.writeIndex + 1) % CAPACITY;
    }
    this.size += frames;
    if (this.size > MAX_FRAMES) {
      const drop = this.size - START_FRAMES;
      this.readIndex = (this.readIndex + drop) % CAPACITY;
      this.size -= drop;
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] ?? output[0];
    if (!this.playing && this.size >= START_FRAMES) this.playing = true;
    for (let index = 0; index < left.length; index += 1) {
      if (this.playing && this.size > 0) {
        left[index] = this.left[this.readIndex];
        right[index] = this.right[this.readIndex];
        this.readIndex = (this.readIndex + 1) % CAPACITY;
        this.size -= 1;
      } else {
        left[index] = 0;
        right[index] = 0;
        this.playing = false;
      }
    }
    return this.active;
  }
}

registerProcessor("nexus-pcm-player", NexusPcmPlayer);
