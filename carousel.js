/*
 * TapeGrade screenshot carousel.
 * Only the first slide loads with the page; the rest load once the Work
 * build finishes (or, as a fallback, when the carousel nears the viewport).
 */
(() => {
  const root = document.querySelector('.carousel');
  if (!root) return;
  const track = root.querySelector('.carousel-track');
  const slides = [...root.querySelectorAll('.carousel-slide')];
  const cap = root.querySelector('.carousel-cap');
  const idx = root.querySelector('.carousel-i');
  const [prev, next] = root.querySelectorAll('.carousel-btn');

  // ---------- deferred loading ----------

  let loaded = false;
  function loadAll() {
    if (loaded) return;
    loaded = true;
    root.classList.add('is-ready');
    slides.forEach((s) => {
      const img = s.querySelector('img');
      if (img.dataset.src) {
        img.addEventListener('load', () => s.classList.add('is-loaded'), { once: true });
        img.src = img.dataset.src;
        img.removeAttribute('data-src');
      } else {
        s.classList.add('is-loaded');
      }
    });
  }
  if (document.documentElement.dataset.built) loadAll();
  document.addEventListener('build:done', loadAll, { once: true });
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) { io.disconnect(); loadAll(); }
    }, { rootMargin: '0px 0px 50% 0px' });
    io.observe(root);
  } else {
    loadAll();
  }

  // ---------- navigation ----------

  let current = 0;
  const go = (i) => {
    i = Math.max(0, Math.min(slides.length - 1, i));
    track.scrollTo({ left: slides[i].offsetLeft - track.offsetLeft, behavior: 'smooth' });
  };

  function sync() {
    const w = track.clientWidth || 1;
    const i = Math.round(track.scrollLeft / w);
    if (i === current) return;
    current = i;
    idx.textContent = String(i + 1);
    cap.textContent = slides[i].dataset.cap;
    prev.disabled = i === 0;
    next.disabled = i === slides.length - 1;
  }

  let raf = 0;
  track.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; sync(); });
  }, { passive: true });

  prev.addEventListener('click', () => go(current - 1));
  next.addEventListener('click', () => go(current + 1));
  track.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); go(current - 1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); go(current + 1); }
  });
  prev.disabled = true;
})();
