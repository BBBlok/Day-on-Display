// Пружина создаётся явным импортом; её экземпляры принадлежат компонентам, а не глобальному реестру.
  export function createSpring(shot) {
    // Пружинное сглаживание

    // Пружина с единичной массой: response задаёт характерное время, damping — относительное затухание. Мелкие подшаги ограничивают шаг численного интегрирования при задержке кадра.
    class Spring {
      constructor(x, damping, response) {
        this.x = x;
        this.v = 0;
        this.target = x;
        // ω = 2π/T, жёсткость k = ω², коэффициент сопротивления c = 2ζω для единичной массы.
        const w = 2 * Math.PI / response;
        this.k = w * w;
        this.c = 2 * damping * w;
      }

      step(dt) {
        if (shot) { this.snap(this.target); return this.x; }
        const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
        for (let i = 0; i < n; i++) {
          this.v += (-this.k * (this.x - this.target) - this.c * this.v) * h;
          this.x += this.v * h;
        }
        return this.x;
      }

      snap(x) {
        this.x = this.target = x;
        this.v = 0;
      }
    }

    return Spring;
  }

// Прокрутка кнопками сохраняет шаги от последней цели при быстрых нажатиях.
export function createScrollMotion(viewport, onUpdate) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let frameId = 0, target = 0;

  function cancel() {
    cancelAnimationFrame(frameId);
    frameId = 0;
  }

  function to(value) {
    cancel();
    target = Math.max(0, Math.min(viewport.scrollHeight - viewport.clientHeight, value));
    const start = viewport.scrollTop, destination = target, started = performance.now();
    if (reduced.matches) {
      viewport.scrollTop = destination;
      onUpdate?.();
      return;
    }
    function frame(now) {
      const progress = Math.min(1, (now - started) / 300);
      viewport.scrollTop = start + (destination - start) * (1 - Math.cos(Math.PI * progress)) / 2;
      onUpdate?.();
      frameId = progress < 1 ? requestAnimationFrame(frame) : 0;
    }
    frameId = requestAnimationFrame(frame);
  }

  return { cancel, to, by: (delta) => to((frameId ? target : viewport.scrollTop) + delta) };
}
