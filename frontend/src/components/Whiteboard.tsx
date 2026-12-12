import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import type { VoiceChannelState, WhiteboardMessage } from "../hooks/useVoiceChannel";
import { Icon } from "./Icon";

/** Sunucuyla paylaşılan koordinat aralığı (backend/app/core/whiteboard.py ile aynı). */
const COORD_MAX = 10_000;
/** Kalınlıklar bu genişliğe göre tanımlıdır; tahta hangi boyutta açılırsa açılsın oran korunur. */
const LOGICAL_WIDTH = 1600;
const ASPECT = 16 / 9;
const FLUSH_MS = 40;
const MAX_CHUNK_POINTS = 200;
/** Bu kadar (koordinat birimi) kıpırdamayan fare hareketi gönderilmez; trafik azalır. */
const MIN_STEP = 10;

const COLORS = ["#111827", "#ef4444", "#f97316", "#eab308", "#22c55e", "#06b6d4", "#3b82f6", "#a855f7", "#ec4899", "#ffffff"];
const SIZES = [3, 6, 12, 24];

type Tool = "pen" | "eraser";

interface BoardStroke {
  id: string;
  userId: number;
  tool: Tool;
  color: string;
  size: number;
  points: number[];
  done: boolean;
}

interface ActiveStroke {
  stroke: BoardStroke;
  pending: number[];
}

function drawStroke(ctx: CanvasRenderingContext2D, stroke: BoardStroke, startPoint = 0): void {
  const points = stroke.points;
  const count = points.length / 2;
  if (!count) return;
  const { width, height } = ctx.canvas;
  const x = (index: number) => (points[index * 2] / COORD_MAX) * width;
  const y = (index: number) => (points[index * 2 + 1] / COORD_MAX) * height;
  ctx.save();
  // Silgi, altındaki herkesin çizimini gerçekten siler (beyaz boyamaz).
  ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = Math.max(1, (stroke.size * width) / LOGICAL_WIDTH);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (count === 1 && startPoint === 0) {
    ctx.beginPath();
    ctx.arc(x(0), y(0), ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    const from = Math.max(0, startPoint - 1);
    ctx.beginPath();
    ctx.moveTo(x(from), y(from));
    for (let index = from + 1; index < count; index += 1) ctx.lineTo(x(index), y(index));
    ctx.stroke();
  }
  ctx.restore();
}

function isTool(value: unknown): value is Tool {
  return value === "pen" || value === "eraser";
}

function numberList(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

function newStrokeId(userId: number): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${userId}-${Date.now().toString(36)}-${random}`;
}

/**
 * Ses kanalındaki herkesin birlikte çizdiği tahta.
 *
 * Çizgiler parça parça (40 ms'de bir) ses kanalı soketinden gönderilir ve diğerlerinde canlı
 * görünür. Silgi herkesin çizimini siler; "Geri al" yalnız kişinin kendi son çizgisini kaldırır.
 * Tahta sunucuda bellekte durur ve kanaldaki son kişi ayrılınca silinir.
 */
export function Whiteboard({
  voice,
  currentUserId,
  onClose,
}: {
  voice: VoiceChannelState;
  currentUserId: number;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef(new Map<string, BoardStroke>());
  const activeRef = useRef<ActiveStroke | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0]);
  const [size, setSize] = useState(SIZES[1]);
  const [clearArmed, setClearArmed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { connected, sendWhiteboard, subscribeWhiteboard } = voice;

  const context = useCallback(() => canvasRef.current?.getContext("2d") ?? null, []);

  const redrawAll = useCallback(() => {
    const ctx = context();
    if (!ctx) return;
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    for (const stroke of strokesRef.current.values()) drawStroke(ctx, stroke);
  }, [context]);

  // Tahtayı kapsayıcıya 16:9 oranında sığdır; yüksek DPI ekranlarda keskin kalsın.
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const bounds = wrap.getBoundingClientRect();
      let width = bounds.width;
      let height = width / ASPECT;
      if (height > bounds.height) {
        height = bounds.height;
        width = height * ASPECT;
      }
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.style.width = `${Math.floor(width)}px`;
      canvas.style.height = `${Math.floor(height)}px`;
      const pixelWidth = Math.max(1, Math.floor(width * ratio));
      const pixelHeight = Math.max(1, Math.floor(height * ratio));
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        redrawAll();
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [redrawAll]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!clearArmed) return;
    const timer = window.setTimeout(() => setClearArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [clearArmed]);

  useEffect(() => {
    return subscribeWhiteboard((message: WhiteboardMessage) => {
      const strokes = strokesRef.current;
      const active = activeRef.current?.stroke ?? null;
      if (message.type === "wb-state") {
        strokes.clear();
        const list = Array.isArray(message.strokes) ? message.strokes : [];
        for (const raw of list as Array<Record<string, unknown>>) {
          if (typeof raw.id !== "string" || !isTool(raw.tool)) continue;
          strokes.set(raw.id, {
            id: raw.id,
            userId: Number(raw.user_id),
            tool: raw.tool,
            color: String(raw.color),
            size: Number(raw.size),
            points: numberList(raw.points),
            done: raw.done === true,
          });
        }
        if (active && !strokes.has(active.id)) strokes.set(active.id, active);
        redrawAll();
      } else if (message.type === "wb-stroke") {
        if (typeof message.id !== "string" || !isTool(message.tool)) return;
        if (active?.id === message.id) return;
        let stroke = strokes.get(message.id);
        if (!stroke) {
          stroke = {
            id: message.id,
            userId: Number(message.user_id),
            tool: message.tool,
            color: String(message.color),
            size: Number(message.size),
            points: [],
            done: false,
          };
          strokes.set(stroke.id, stroke);
        }
        const start = stroke.points.length / 2;
        stroke.points.push(...numberList(message.points));
        stroke.done = message.done === true;
        const ctx = context();
        if (ctx) drawStroke(ctx, stroke, start);
      } else if (message.type === "wb-remove") {
        const ids = Array.isArray(message.ids) ? message.ids : [];
        let changed = false;
        for (const id of ids) changed = strokes.delete(String(id)) || changed;
        if (changed) redrawAll();
      } else if (message.type === "wb-clear") {
        strokes.clear();
        if (active) strokes.set(active.id, active);
        redrawAll();
        if (Number(message.user_id) !== currentUserId) {
          setNotice(`${String(message.username ?? "Biri")} tahtayı temizledi.`);
        }
      }
    });
  }, [context, currentUserId, redrawAll, subscribeWhiteboard]);

  // Açılışta ve her yeniden bağlanışta tahtanın güncel hâlini iste.
  useEffect(() => {
    if (connected) sendWhiteboard({ type: "wb-sync" });
  }, [connected, sendWhiteboard]);

  const flush = useCallback((done: boolean) => {
    const active = activeRef.current;
    if (!active) return;
    if (!active.pending.length && !done) return;
    const { stroke } = active;
    sendWhiteboard({
      type: "wb-stroke",
      id: stroke.id,
      tool: stroke.tool,
      color: stroke.color,
      size: stroke.size,
      points: active.pending,
      done,
    });
    active.pending = [];
  }, [sendWhiteboard]);

  const stopFlushTimer = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearInterval(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopFlushTimer(), [stopFlushTimer]);

  function pointFromEvent(event: { clientX: number; clientY: number }): [number, number] | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.round(((event.clientX - rect.left) / rect.width) * COORD_MAX);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * COORD_MAX);
    return [Math.max(0, Math.min(COORD_MAX, x)), Math.max(0, Math.min(COORD_MAX, y))];
  }

  function addPoint(point: [number, number], force = false) {
    const active = activeRef.current;
    const ctx = context();
    if (!active || !ctx) return;
    const points = active.stroke.points;
    if (!force && points.length >= 2) {
      const dx = point[0] - points[points.length - 2];
      const dy = point[1] - points[points.length - 1];
      if (dx * dx + dy * dy < MIN_STEP * MIN_STEP) return;
    }
    const start = points.length / 2;
    points.push(point[0], point[1]);
    active.pending.push(point[0], point[1]);
    drawStroke(ctx, active.stroke, start);
    if (active.stroke.points.length / 2 >= 3_900) {
      finishStroke();
      return;
    }
    if (active.pending.length / 2 >= MAX_CHUNK_POINTS) flush(false);
  }

  function finishStroke() {
    if (!activeRef.current) return;
    activeRef.current.stroke.done = true;
    flush(true);
    activeRef.current = null;
    stopFlushTimer();
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const point = pointFromEvent(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    finishStroke();
    const stroke: BoardStroke = {
      id: newStrokeId(currentUserId),
      userId: currentUserId,
      tool,
      color: tool === "eraser" ? "#000000" : color,
      size: tool === "eraser" ? Math.min(80, size * 3) : size,
      points: [],
      done: false,
    };
    strokesRef.current.set(stroke.id, stroke);
    activeRef.current = { stroke, pending: [] };
    addPoint(point, true);
    stopFlushTimer();
    flushTimerRef.current = window.setInterval(() => flush(false), FLUSH_MS);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!activeRef.current) return;
    const native = event.nativeEvent;
    const events = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    for (const item of events.length ? events : [native]) {
      const point = pointFromEvent(item);
      if (point) addPoint(point);
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!activeRef.current) return;
    const point = pointFromEvent(event);
    if (point) addPoint(point);
    finishStroke();
  }

  function undo() {
    finishStroke();
    sendWhiteboard({ type: "wb-undo" });
  }

  function clearBoard() {
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    finishStroke();
    strokesRef.current.clear();
    redrawAll();
    sendWhiteboard({ type: "wb-clear" });
  }

  function saveImage() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const output = document.createElement("canvas");
    output.width = canvas.width;
    output.height = canvas.height;
    const ctx = output.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, output.width, output.height);
    ctx.drawImage(canvas, 0, 0);
    output.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `nexus-tahta-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.png`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
    }, "image/png");
  }

  return (
    <div className="whiteboard">
      <div className="whiteboard__toolbar" role="toolbar" aria-label="Çizim araçları">
        <div className="whiteboard__group">
          <button
            type="button"
            className={tool === "pen" ? "whiteboard__tool is-active" : "whiteboard__tool"}
            onClick={() => setTool("pen")}
            title="Kalem"
          >
            <Icon name="brush" /><span>Kalem</span>
          </button>
          <button
            type="button"
            className={tool === "eraser" ? "whiteboard__tool is-active" : "whiteboard__tool"}
            onClick={() => setTool("eraser")}
            title="Silgi (herkesin çizimini siler)"
          >
            <Icon name="eraser" /><span>Silgi</span>
          </button>
        </div>
        <div className="whiteboard__group whiteboard__colors" aria-label="Renk">
          {COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              className={color === swatch && tool === "pen" ? "whiteboard__swatch is-active" : "whiteboard__swatch"}
              style={{ background: swatch }}
              onClick={() => {
                setColor(swatch);
                setTool("pen");
              }}
              title={swatch}
              aria-label={`Renk ${swatch}`}
            />
          ))}
          <label className="whiteboard__custom-color" title="Özel renk">
            <input
              type="color"
              value={color}
              onChange={(event) => {
                setColor(event.target.value);
                setTool("pen");
              }}
            />
          </label>
        </div>
        <div className="whiteboard__group" aria-label="Kalınlık">
          {SIZES.map((option) => (
            <button
              key={option}
              type="button"
              className={size === option ? "whiteboard__size is-active" : "whiteboard__size"}
              onClick={() => setSize(option)}
              title={`Kalınlık ${option}`}
            >
              <span style={{ width: Math.max(4, option / 1.4), height: Math.max(4, option / 1.4) }} />
            </button>
          ))}
        </div>
        <div className="whiteboard__group whiteboard__group--end">
          <button type="button" className="whiteboard__tool" onClick={undo} title="Kendi son çizgini geri al">
            <Icon name="undo" /><span>Geri al</span>
          </button>
          <button
            type="button"
            className={clearArmed ? "whiteboard__tool whiteboard__tool--danger is-active" : "whiteboard__tool whiteboard__tool--danger"}
            onClick={clearBoard}
            title="Tahtayı herkes için temizle"
          >
            <Icon name="trash" /><span>{clearArmed ? "Emin misin?" : "Temizle"}</span>
          </button>
          <button type="button" className="whiteboard__tool" onClick={saveImage} title="Resim olarak kaydet">
            <Icon name="file" /><span>Kaydet</span>
          </button>
          <button type="button" className="whiteboard__tool" onClick={onClose} title="Tahtayı kapat">
            <Icon name="close" /><span>Kapat</span>
          </button>
        </div>
      </div>
      <div className="whiteboard__surface" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className={tool === "eraser" ? "whiteboard__canvas whiteboard__canvas--eraser" : "whiteboard__canvas"}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={() => finishStroke()}
        />
        {notice ? <div className="whiteboard__notice" role="status">{notice}</div> : null}
        {!connected ? <div className="whiteboard__notice">Bağlantı yeniden kuruluyor…</div> : null}
      </div>
    </div>
  );
}
