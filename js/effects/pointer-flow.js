import { lerp } from '../core/math.js';
// Поле курсора владеет сеткой и обработкой импульсов; приложение передаёт его в Field в общем цикле.
  export function createPointerFlow({ settings, shot, Field }) {
    // Поле курсора хранит смещение и свечение на грубой сетке. Ввод добавляет импульсы, диффузия сглаживает их, затухание возвращает фон в исходное состояние. При отсутствии активности расчёт приостанавливается.

    const FLOW_COLS = 80;
    const flow = { cols: 0, rows: 0, f: null, tmp: null, active: false, acc: 0, last: null, dirty: false };

    function flowResize() {
      flow.cols = FLOW_COLS;
      flow.rows = Math.max(8, Math.round(FLOW_COLS * window.innerHeight / Math.max(1, window.innerWidth)));
      flow.f = new Float32Array(flow.cols * flow.rows * 4);
      flow.tmp = new Float32Array(flow.cols * flow.rows * 4);
      flow.active = false;
      flow.last = null;
      flow.dirty = true;
      Field.setFlowSize(flow.cols, flow.rows);
    }

    const flowRadius = () => 2.2 + settings.waterSize * 4.8;

    function toGrid(x, y) {
      return [x / window.innerWidth * flow.cols, y / window.innerHeight * flow.rows];
    }

    // Добавляет гауссов импульс в сетку: обычный переносит свет по движению, radial направляет смещение от центра вспышки.
    function flowSplat(gx, gy, radius, px, py, glow, radial) {
      const { cols, rows, f } = flow;
      const r2 = radius * radius, reach = radius * 2.2;
      const maxPush = 0.06 + 0.09 * settings.waterStrength;
      const x0 = Math.max(0, Math.floor(gx - reach)), x1 = Math.min(cols - 1, Math.ceil(gx + reach));
      const y0 = Math.max(0, Math.floor(gy - reach)), y1 = Math.min(rows - 1, Math.ceil(gy + reach));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const dx = x + 0.5 - gx, dy = y + 0.5 - gy, d2 = dx * dx + dy * dy;
          const w = Math.exp(-d2 / r2);
          if (w < 0.004) continue;
          const i = (y * cols + x) * 4;
          if (radial) {
            const d = Math.sqrt(d2) || 1;
            f[i] += (dx / d) * px * w;
            f[i + 1] += (dy / d) * px * w;
          } else {
            f[i] += px * w;
            f[i + 1] += py * w;
          }
          // Ограничение силы не даёт накопленному смещению неограниченно расти.
          const m = Math.hypot(f[i], f[i + 1]);
          if (m > maxPush) {
            f[i] *= maxPush / m;
            f[i + 1] *= maxPush / m;
          }
          f[i + 2] = Math.min(1.2, f[i + 2] + glow * w);
        }
      }
      flow.active = true;
    }

    // Один шаг диффузии и затухания распространяет импульс по соседним ячейкам и постепенно успокаивает поле.
    function flowStep(keepPush, keepGlow) {
      const { cols, rows } = flow;
      const a = flow.f, b = flow.tmp, soft = 0.22;
      let energy = 0;
      for (let y = 0; y < rows; y++) {
        const row = y * cols;
        const up = (y > 0 ? y - 1 : y) * cols, dn = (y < rows - 1 ? y + 1 : y) * cols;
        for (let x = 0; x < cols; x++) {
          const l = x > 0 ? x - 1 : x, r = x < cols - 1 ? x + 1 : x;
          const i = (row + x) * 4;
          for (let c = 0; c < 3; c++) {
            const v = a[i + c];
            const avg = (a[(row + l) * 4 + c] + a[(row + r) * 4 + c] + a[(up + x) * 4 + c] + a[(dn + x) * 4 + c]) * 0.25;
            const nv = (v + (avg - v) * soft) * (c < 2 ? keepPush : keepGlow);
            b[i + c] = nv;
            energy += nv < 0 ? -nv : nv;
          }
        }
      }
      flow.f = b;
      flow.tmp = a;
      return energy;
    }

    // Раскладывает движение указателя вдоль пути на несколько импульсов, чтобы быстрый ввод не оставлял разрывов.
    window.addEventListener('mousemove', (e) => {
      if (!settings.water || !flow.f) return;
      const [gx, gy] = toGrid(e.clientX, e.clientY);
      const last = flow.last;
      flow.last = [gx, gy];
      if (!last) return;
      const dx = gx - last[0], dy = gy - last[1], dist = Math.hypot(dx, dy);
      if (dist < 0.02) return;
      const s = settings.waterStrength * 1.4;
      const glow = Math.min(0.6, dist * 0.22) * settings.waterShine;
      const r = flowRadius();
      const n = Math.min(8, Math.max(1, Math.ceil(dist / (r * 0.5))));
      for (let k = 1; k <= n; k++) {
        flowSplat(last[0] + dx * (k / n), last[1] + dy * (k / n), r,
          (dx / flow.cols) * s / n, (dy / flow.rows) * s / n, glow / n, false);
      }
    });

    // Запускает расходящуюся вспышку для кликов и завершения задач.
    function flowBloom(x, y, scale) {
      if (!settings.water || !flow.f) return;
      const [gx, gy] = toGrid(x, y);
      flowSplat(gx, gy, flowRadius() * 1.5 * scale, (0.03 + 0.04 * settings.waterStrength) * scale, 0,
        (0.7 + 0.8 * settings.waterShine) * scale, true);
    }

    window.addEventListener('pointerdown', (e) => {
      if (!settings.waterClick) return;
      if (e.target.closest && e.target.closest('.island, .settings, .tool-pill, .intent, .ly-nudge, .wx, .dial, .clock-side, .clock-ring, .is-tappable .face-solid')) return;
      flowBloom(e.clientX, e.clientY, 1);
    });

    function updateFlow(dt) {
      if (!flow.f || !flow.active || shot) return;
      if (!settings.water) {
        flow.f.fill(0);
        flow.active = false;
        flow.dirty = true;
        return;
      }
      // Фиксированный шаг интегрирования сохраняет характер затухания при разной частоте кадров; накопитель времени ограничивает расчёт после задержек.
      const keepPush = lerp(0.955, 0.99, settings.waterDecay);
      const keepGlow = lerp(0.95, 0.988, settings.waterDecay);
      flow.acc = Math.min(flow.acc + dt * 60, 6);
      let energy = Infinity, steps = 0;
      while (flow.acc >= 1) {
        energy = flowStep(keepPush, keepGlow);
        flow.acc -= 1;
        steps++;
      }
      if (steps) flow.dirty = true;
      if (steps && energy < 1e-4 * flow.cols * flow.rows) {
        flow.f.fill(0);
        flow.active = false;
      }
    }

    return { state: flow, resize: flowResize, step: updateFlow, bloom: flowBloom, stir() { flowBloom(window.innerWidth * 0.68, window.innerHeight * 0.42, 1.4); for (let i = 0; i < 6; i++) flowStep(0.985, 0.975); flow.dirty = true; } };
  }
