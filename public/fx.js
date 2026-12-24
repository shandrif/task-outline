/* Optional visual themes (preview). Turned on with ?fx=1..4 (remembered in this browser; ?fx=0 turns it off).
   Visual only: it never changes data, text, layout or what any button does. Every layer it adds ignores the pointer,
   the normal mouse pointer stays visible, and motion is skipped on touch screens and when the device asks for less motion. */
(() => {
  "use strict";
  let t = new URLSearchParams(location.search).get("fx");
  try { if (t != null) localStorage.setItem("hm-fx", t); else t = localStorage.getItem("hm-fx"); } catch {}
  if (!["1", "2", "3", "4"].includes(t)) return;
  const root = document.documentElement; root.dataset.fx = t;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fine = matchMedia("(hover: hover) and (pointer: fine)").matches;
  const DPR = Math.min(2, devicePixelRatio || 1);
  const mouse = { x: -9999, y: -9999, on: false };
  addEventListener("pointermove", (e) => { mouse.x = e.clientX; mouse.y = e.clientY; mouse.on = true; }, { passive: true });
  document.addEventListener("pointerleave", () => (mouse.on = false));

  const start = () => {
    picker();
    spotlight();
    watchPages();
    if (!reduce) { background(); if (fine) cursor(); }
    if (t === "4") { ripples(); if (!reduce) sparkles(); }
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start, { once: true }) : start();

  // ---------- small preview switcher ----------
  function picker() {
    const names = { 1: "Aurora", 2: "Midnight", 3: "Grid", 4: "Silk", 0: "Off" };
    const box = document.createElement("div"); box.className = "fx-pick"; box.setAttribute("aria-label", "Preview theme");
    for (const k of ["1", "2", "3", "4", "0"]) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = names[k]; if (k === t) b.className = "on";
      b.onclick = () => { const u = new URL(location.href); u.searchParams.set("fx", k); location.href = u.toString(); };
      box.append(b);
    }
    document.body.append(box);
  }

  // ---------- spotlight / glow that follows the mouse inside cards ----------
  function spotlight() {
    addEventListener("pointermove", (e) => {
      const el = e.target.closest?.(".card, .kpi, .pos-card"); if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${e.clientX - r.left}px`); el.style.setProperty("--my", `${e.clientY - r.top}px`);
    }, { passive: true });
  }

  // ---------- page entrance (blur reveal) + counting numbers on the tiles ----------
  function watchPages() {
    const seen = new WeakSet();
    const run = () => {
      const main = document.querySelector(".layout-main main, main"); if (!main) return;
      let i = 0;
      for (const el of main.querySelectorAll(".page-head, .kpi, .card, .grid > .chcard")) {
        if (seen.has(el)) continue; seen.add(el);
        if (!reduce && i < 14) { el.style.setProperty("--fx-d", `${i * 45}ms`); el.classList.add("fx-in"); el.addEventListener("animationend", () => el.classList.remove("fx-in"), { once: true }); }
        i++;
      }
      if (!reduce) for (const v of main.querySelectorAll(".kpi .v")) if (!seen.has(v)) { seen.add(v); ticker(v); }
    };
    let q = 0; new MutationObserver(() => { cancelAnimationFrame(q); q = requestAnimationFrame(run); }).observe(document.body, { childList: true, subtree: true });
    run();
  }
  function ticker(el) {
    if (el.childNodes.length !== 1 || el.firstChild.nodeType !== 3) return;   // only plain-text numbers
    const txt = el.textContent, m = /^(\D*?)(\d[\d,]*(?:\.\d+)?)(.*)$/s.exec(txt); if (!m) return;
    const target = parseFloat(m[2].replace(/,/g, "")); if (!isFinite(target) || target === 0) return;
    const dec = (m[2].split(".")[1] || "").length, comma = m[2].includes(",");
    const fmt = (n) => { let s = n.toFixed(dec); if (comma) s = Number(s).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }); return m[1] + s + m[3]; };
    const t0 = performance.now(), dur = 900; let last = txt;
    const step = (now) => {
      if (el.textContent !== last) return;                 // the app changed the value: leave it alone
      const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 3);
      last = p < 1 ? fmt(target * e) : txt; el.textContent = last;
      if (p < 1) requestAnimationFrame(step);
    };
    last = fmt(0); el.textContent = last; requestAnimationFrame(step);
  }

  // ---------- canvas helpers ----------
  function makeCanvas(parent, cls, scale = DPR) {
    const c = document.createElement("canvas"); c.className = cls; c.setAttribute("aria-hidden", "true");
    parent.append(c);
    const ctx = c.getContext("2d");
    const fit = () => { c.width = Math.round(innerWidth * scale); c.height = Math.round(innerHeight * scale); ctx.setTransform(scale, 0, 0, scale, 0, 0); };
    fit(); addEventListener("resize", fit);
    return { c, ctx };
  }
  function loop(fn) { let last = performance.now(); const f = (now) => { if (!document.hidden) fn(now, Math.min(50, now - last)); last = now; requestAnimationFrame(f); }; requestAnimationFrame(f); }

  // ---------- backgrounds ----------
  function background() {
    const bg = document.querySelector(".bg"); if (!bg) return;
    if (t === "2") particles(bg); else if (t === "3") grid(bg); else if (t === "4") silk(bg);
  }
  function particles(bg) {           // Inspira "Particles background": drifting points, links, pulled toward the cursor
    const { ctx } = makeCanvas(bg, "fx-layer");
    let P = [];
    const seed = () => { const n = Math.min(110, Math.round((innerWidth * innerHeight) / 16000)); P = Array.from({ length: n }, () => ({ x: Math.random() * innerWidth, y: Math.random() * innerHeight, vx: (Math.random() - .5) * .25, vy: (Math.random() - .5) * .25, r: Math.random() * 1.6 + .6, c: Math.random() < .7 ? "132,198,178" : "212,179,139" })); };
    seed(); addEventListener("resize", seed);
    loop((now, dt) => {
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      for (const p of P) {
        if (mouse.on) { const dx = mouse.x - p.x, dy = mouse.y - p.y, d = Math.hypot(dx, dy); if (d < 180) { p.vx += (dx / d) * .012; p.vy += (dy / d) * .012; } }
        p.vx *= .985; p.vy *= .985; p.vx += (Math.random() - .5) * .01; p.vy += (Math.random() - .5) * .01;
        p.x += p.vx * dt * .06; p.y += p.vy * dt * .06;
        if (p.x < -10) p.x = innerWidth + 10; if (p.x > innerWidth + 10) p.x = -10; if (p.y < -10) p.y = innerHeight + 10; if (p.y > innerHeight + 10) p.y = -10;
      }
      for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
        const a = P[i], b = P[j], d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d < 120) { ctx.strokeStyle = `rgba(132,198,178,${(1 - d / 120) * .22})`; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
      }
      for (const p of P) {
        if (mouse.on) { const d = Math.hypot(mouse.x - p.x, mouse.y - p.y); if (d < 170) { ctx.strokeStyle = `rgba(212,179,139,${(1 - d / 170) * .45})`; ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(mouse.x, mouse.y); ctx.stroke(); } }
        ctx.fillStyle = `rgba(${p.c},.85)`; ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
      }
    });
  }
  function grid(bg) {               // Inspira "Flickering grid" + "Interactive grid pattern"
    const { ctx } = makeCanvas(bg, "fx-layer");
    const S = 26, G = 4; let cols = 0, rows = 0, A = new Float32Array(0), H = new Float32Array(0);
    const size = () => { cols = Math.ceil(innerWidth / S); rows = Math.ceil(innerHeight / S); A = Float32Array.from({ length: cols * rows }, () => Math.random() * .25); H = new Float32Array(cols * rows); };
    size(); addEventListener("resize", size);
    let acc = 0;
    loop((now, dt) => {
      acc += dt; if (acc < 33) return; acc = 0;      // ~30 fps is plenty for a grid
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      const mc = Math.floor(mouse.x / S), mr = Math.floor(mouse.y / S);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (Math.random() < .012) A[i] = Math.random() * .25;
        if (mouse.on) { const d = Math.hypot(c - mc, r - mr); if (d < 4.5) H[i] = Math.max(H[i], 1 - d / 4.5); }
        H[i] *= .9;
        const x = c * S, y = r * S;
        ctx.fillStyle = `rgba(29,27,23,${.035 + A[i] * .12})`; ctx.fillRect(x, y, S - G, S - G);
        if (H[i] > .02) { ctx.fillStyle = `rgba(43,138,116,${H[i] * .45})`; ctx.fillRect(x, y, S - G, S - G); }
      }
    });
  }
  function silk(bg) {               // Inspira "Silk background": slow flowing bands, drawn small and blurred (cheap)
    const scale = .35;
    const { c, ctx } = makeCanvas(bg, "fx-layer", scale);
    c.style.filter = "blur(28px) saturate(1.15)"; c.style.transform = "scale(1.1)";
    const bands = [["212,179,139", .55, 0], ["132,198,178", .45, 1.7], ["245,229,205", .7, 3.1], ["190,150,105", .35, 4.4], ["160,212,196", .35, 5.6]];
    loop((now) => {
      const w = innerWidth, h = innerHeight, k = now / 9000;
      ctx.fillStyle = "#EFE3D2"; ctx.fillRect(0, 0, w, h);
      const mx = mouse.on ? (mouse.x / w - .5) * 60 : 0, my = mouse.on ? (mouse.y / h - .5) * 60 : 0;
      bands.forEach(([col, a, ph], i) => {
        ctx.beginPath();
        const base = h * (.15 + i * .18) + my * (i % 2 ? 1 : -1);
        ctx.moveTo(0, h);
        for (let x = 0; x <= w; x += 24) ctx.lineTo(x, base + Math.sin(x / (w / 2.2) + k * (1 + i * .3) + ph) * h * .12 + Math.cos(x / (w / 5) - k * 1.3 + ph) * h * .05 + mx * Math.sin(ph));
        ctx.lineTo(w, h); ctx.closePath();
        ctx.fillStyle = `rgba(${col},${a})`; ctx.fill();
      });
    });
  }

  // ---------- cursors (the normal pointer always stays visible) ----------
  function cursor() {
    if (t === "1") return ringCursor();
    trailCursor(t === "2" ? "glow" : t === "3" ? "line" : "ribbon");
  }
  const HOT = "a, button, [role=button], input, select, textarea, label, .kpi.click, tr.clickable, .pos-card, .lx-drop";
  function ringCursor() {           // Inspira "Smooth cursor": a spring-following ring that grows over things you can click
    const ring = document.createElement("div"), dot = document.createElement("div"); ring.className = "fx-ring"; dot.className = "fx-dot";
    document.body.append(ring, dot);
    let x = innerWidth / 2, y = innerHeight / 2, vx = 0, vy = 0;
    addEventListener("pointerover", (e) => ring.classList.toggle("hot", !!e.target.closest?.(HOT)), { passive: true });
    loop(() => {
      const show = mouse.on ? 1 : 0; ring.style.opacity = dot.style.opacity = show;
      vx = (vx + (mouse.x - x) * .16) * .62; vy = (vy + (mouse.y - y) * .16) * .62; x += vx; y += vy;
      ring.style.transform = `translate3d(${x}px,${y}px,0)`; dot.style.transform = `translate3d(${mouse.x}px,${mouse.y}px,0)`;
    });
  }
  function trailCursor(kind) {      // Inspira "Fluid cursor" (glow), "Sleek line cursor" (line), "Tailed cursor" (ribbon)
    const host = document.createElement("div"); host.className = "fx-cursor"; document.body.append(host);
    const { ctx } = makeCanvas(host, "fx-layer");
    const N = kind === "glow" ? 26 : 22, pts = Array.from({ length: N }, () => ({ x: -9999, y: -9999 }));
    loop(() => {
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      if (!mouse.on) return;
      pts[0].x += (mouse.x - pts[0].x) * .5; pts[0].y += (mouse.y - pts[0].y) * .5;
      if (pts[0].x < -1000) { for (const p of pts) { p.x = mouse.x; p.y = mouse.y; } }
      for (let i = 1; i < N; i++) { pts[i].x += (pts[i - 1].x - pts[i].x) * .42; pts[i].y += (pts[i - 1].y - pts[i].y) * .42; }
      if (kind === "glow") {
        ctx.globalCompositeOperation = "lighter";
        for (let i = N - 1; i >= 0; i--) {
          const f = 1 - i / N, r = 3 + f * 14, g = ctx.createRadialGradient(pts[i].x, pts[i].y, 0, pts[i].x, pts[i].y, r);
          g.addColorStop(0, `rgba(${i < N / 2 ? "132,198,178" : "212,179,139"},${.35 * f})`); g.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = g; ctx.beginPath(); ctx.arc(pts[i].x, pts[i].y, r, 0, 7); ctx.fill();
        }
        ctx.globalCompositeOperation = "source-over";
      } else {
        for (let i = 1; i < N; i++) {
          const f = 1 - i / N;
          ctx.strokeStyle = kind === "line" ? `rgba(43,138,116,${f * .9})` : `hsla(${36 + (1 - f) * 125},${45 + f * 10}%,${58 - f * 8}%,${f * .85})`;
          ctx.lineWidth = kind === "line" ? 1 + f * 2.5 : 2 + f * 11; ctx.lineCap = "round";
          ctx.beginPath(); ctx.moveTo(pts[i - 1].x, pts[i - 1].y); ctx.lineTo(pts[i].x, pts[i].y); ctx.stroke();
        }
      }
    });
  }

  // ---------- theme 4 extras ----------
  function ripples() {             // Inspira "Ripple button": a soft ripple where a button is pressed (the click itself is untouched)
    addEventListener("pointerdown", (e) => {
      const b = e.target.closest?.(".btn"); if (!b || b.disabled) return;
      const r = b.getBoundingClientRect(), s = Math.max(r.width, r.height), sp = document.createElement("span");
      sp.className = "fx-ripple"; sp.style.cssText = `width:${s}px;height:${s}px;left:${e.clientX - r.left - s / 2}px;top:${e.clientY - r.top - s / 2}px`;
      b.append(sp); setTimeout(() => sp.remove(), 650);
    }, { passive: true });
  }
  function sparkles() {            // Inspira "Sparkles text" on the page title
    const svg = (c) => `<svg viewBox="0 0 24 24" width="10" height="10"><path fill="${c}" d="M12 0l2.6 9.4L24 12l-9.4 2.6L12 24l-2.6-9.4L0 12l9.4-2.6z"/></svg>`;
    setInterval(() => {
      if (document.hidden) return;
      const h1 = document.querySelector(".page-head h1"); if (!h1) return;
      const s = document.createElement("span"); s.className = "fx-spark"; s.setAttribute("aria-hidden", "true");
      s.style.left = `${Math.random() * 100}%`; s.style.top = `${Math.random() * 90 - 10}%`; s.innerHTML = svg(Math.random() < .5 ? "#D4B38B" : "#2B8A74");
      h1.append(s); setTimeout(() => s.remove(), 1450);
    }, 380);
  }
})();
