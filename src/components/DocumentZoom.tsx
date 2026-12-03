"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ToolbarButton } from "@/components/ToolbarButton";
import { MinusIcon, PlusIcon } from "@/components/icons";

// Mismos escalones que el zoom del navegador.
const LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
// Rueda: un clic de rueda (~100) es un paso; el pellizco del touchpad manda muchos eventos chicos.
const WHEEL_STEP = 50;

function nextLevel(z: number, dir: 1 | -1) {
  if (dir > 0) return LEVELS.find((l) => l > z + 0.001) ?? z;
  return [...LEVELS].reverse().find((l) => l < z - 0.001) ?? z;
}

/**
 * Zoom solo del documento de un visor (no de toda la app): botones, Ctrl + rueda / pellizco y,
 * con `keyboard`, Ctrl + / Ctrl − / Ctrl 0 mientras el visor está abierto. El contenido propio se
 * agranda con `style={{ zoom }}`; un iframe del mismo origen, con `frameRef` (se le aplica a su
 * documento y escucha la rueda adentro, que si no se la lleva el navegador).
 */
export function useDocumentZoom({ keyboard = false }: { keyboard?: boolean } = {}) {
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  const wheelAcc = useRef(0);
  const frames = useRef(new Set<HTMLIFrameElement>());

  const step = useCallback((dir: 1 | -1) => setZoom((z) => nextLevel(z, dir)), []);
  const reset = useCallback(() => setZoom(1), []);

  const onWheel = useCallback(
    (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      wheelAcc.current += e.deltaY;
      if (Math.abs(wheelAcc.current) < WHEEL_STEP) return;
      step(wheelAcc.current < 0 ? 1 : -1);
      wheelAcc.current = 0;
    },
    [step]
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === "+" || e.key === "=") step(1);
      else if (e.key === "-") step(-1);
      else if (e.key === "0") reset();
      else return;
      e.preventDefault();
    },
    [step, reset]
  );

  // Atajos de teclado: solo el visor grande (el incrustado del checklist convive con la página).
  useEffect(() => {
    if (!keyboard) return;
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keyboard, onKeyDown]);

  // Contenedor del visor: la rueda con Ctrl sobre él agranda el documento, no la app.
  const stageEl = useRef<HTMLElement | null>(null);
  const stageRef = useCallback(
    (el: HTMLElement | null) => {
      stageEl.current?.removeEventListener("wheel", onWheel);
      stageEl.current = el;
      el?.addEventListener("wheel", onWheel, { passive: false });
    },
    [onWheel]
  );

  // Iframe: al cargar (y con cada cambio de zoom) se aplica a su documento. Si no es del mismo
  // origen, el navegador no deja tocarlo y queda sin zoom propio.
  const applyToFrame = useCallback(
    (frame: HTMLIFrameElement) => {
      try {
        const doc = frame.contentDocument;
        if (!doc?.documentElement) return;
        doc.documentElement.style.zoom = String(zoomRef.current);
        doc.removeEventListener("wheel", onWheel);
        doc.addEventListener("wheel", onWheel, { passive: false });
        if (keyboard) {
          doc.removeEventListener("keydown", onKeyDown);
          doc.addEventListener("keydown", onKeyDown);
        }
      } catch {
        /* otro origen */
      }
    },
    [onWheel, onKeyDown, keyboard]
  );

  const frameRef = useCallback(
    (frame: HTMLIFrameElement | null) => {
      if (!frame || frames.current.has(frame)) return;
      frames.current.add(frame);
      frame.addEventListener("load", () => applyToFrame(frame));
      applyToFrame(frame);
    },
    [applyToFrame]
  );

  useEffect(() => {
    zoomRef.current = zoom;
    for (const frame of frames.current) {
      if (!frame.isConnected) frames.current.delete(frame);
      else applyToFrame(frame);
    }
  }, [zoom, applyToFrame]);

  return { zoom, zoomIn: () => step(1), zoomOut: () => step(-1), reset, stageRef, frameRef };
}

/** Botones − / % / + para la barra de un visor (el % vuelve a 100 %). */
export function DocumentZoomControls({ zoom, zoomIn, zoomOut, reset }: Pick<ReturnType<typeof useDocumentZoom>, "zoom" | "zoomIn" | "zoomOut" | "reset">) {
  return (
    <>
      <ToolbarButton icon={<MinusIcon className="h-4 w-4" />} label="Alejar (Ctrl −)" onClick={zoomOut} disabled={zoom <= LEVELS[0]} />
      <button
        type="button"
        onClick={reset}
        title="Restablecer (Ctrl 0)"
        aria-label="Restablecer zoom"
        className="flex h-8 min-w-11 flex-shrink-0 items-center justify-center rounded-md px-1 text-xs text-slate-500 tabular-nums transition-colors hover:bg-slate-100 hover:text-slate-900"
      >
        {Math.round(zoom * 100)}%
      </button>
      <ToolbarButton icon={<PlusIcon className="h-4 w-4" />} label="Acercar (Ctrl +)" onClick={zoomIn} disabled={zoom >= LEVELS[LEVELS.length - 1]} />
    </>
  );
}
