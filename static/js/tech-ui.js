/* LiMing笔记 — tech shell interactions
   Reading progress, TOC scroll-spy, home instant filter, Ctrl+K shortcut.
   Vanilla JS, no dependencies; everything degrades gracefully if absent. */
(function () {
    'use strict';

    var ticking = false;

    function clamp(v, min, max) {
        return Math.min(max, Math.max(min, v));
    }

    /* ---------- reading progress + TOC scroll-spy ---------- */
    var bar = document.querySelector('.tech-progress > span');
    var tocLinks = Array.prototype.slice.call(document.querySelectorAll('.toc .inner a[href^="#"]'));
    var tocTargets = tocLinks.map(function (a) {
        var id = a.getAttribute('href').slice(1);
        try { id = decodeURIComponent(id); } catch (e) {}
        return { link: a, el: document.getElementById(id) };
    }).filter(function (item) {
        if (!item.el) return false;
        if (getComputedStyle(item.el).display === 'none') {
            var li = item.link.closest('li');
            if (li) li.hidden = true;
            return false;
        }
        return true;
    });

    function onScroll() {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(function () {
            ticking = false;
            var header = document.querySelector('.header');
            var headerH = header ? header.offsetHeight : 60;
            var y = window.scrollY || window.pageYOffset;

            if (bar) {
                var content = document.querySelector('.post-content');
                var start = 0;
                var end = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
                if (content) {
                    var rect = content.getBoundingClientRect();
                    start = Math.max(0, rect.top + y - headerH - 20);
                    end = Math.max(start + 1, rect.bottom + y - window.innerHeight + 120);
                }
                bar.style.transform = 'scaleX(' + clamp((y - start) / (end - start), 0, 1) + ')';
            }

            if (tocTargets.length) {
                var active = -1;
                var threshold = headerH + 72;
                for (var i = 0; i < tocTargets.length; i++) {
                    if (tocTargets[i].el.getBoundingClientRect().top <= threshold) active = i;
                }
                for (var j = 0; j < tocTargets.length; j++) {
                    tocTargets[j].link.classList.toggle('is-active', j === active);
                }
            }
        });
    }

    /* Desktop TOC rail stays open; mobile collapses it by default */
    var tocEl = document.querySelector('.toc');
    var desktopToc = window.matchMedia('(min-width: 1200px)');
    function syncTocOpen() {
        if (tocEl) tocEl.open = desktopToc.matches;
    }
    syncTocOpen();
    if (desktopToc.addEventListener) desktopToc.addEventListener('change', syncTocOpen);

    if (bar || tocTargets.length) {
        window.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('resize', onScroll, { passive: true });
        onScroll();
    }

    /* ---------- home instant filter ---------- */
    var input = document.getElementById('tech-filter-input');
    var cards = Array.prototype.slice.call(document.querySelectorAll('.tech-post'));

    if (input && cards.length) {
        var catButtons = Array.prototype.slice.call(document.querySelectorAll('[data-filter-cat]'));
        var countEl = document.getElementById('tech-filter-count');
        var emptyEl = document.getElementById('tech-filter-empty');
        var resetBtn = document.getElementById('tech-filter-reset');
        var activeCat = '';

        function applyFilter() {
            var q = input.value.trim().toLowerCase();
            var shown = 0;
            cards.forEach(function (card) {
                var hay = [
                    card.dataset.title || '',
                    card.dataset.summary || '',
                    card.dataset.category || '',
                    card.dataset.tags || ''
                ].join(' ').toLowerCase();
                var match = (!activeCat || (card.dataset.category || '').toLowerCase() === activeCat.toLowerCase()) &&
                    (!q || hay.indexOf(q) !== -1);
                card.hidden = !match;
                if (match) shown++;
            });
            if (countEl) countEl.textContent = shown + ' / ' + cards.length + ' 篇文章';
            if (emptyEl) emptyEl.hidden = shown !== 0;
            if (resetBtn) resetBtn.hidden = !activeCat && !q;
        }

        input.addEventListener('input', applyFilter);
        catButtons.forEach(function (btn) {
            btn.addEventListener('click', function () {
                activeCat = btn.dataset.filterCat || '';
                catButtons.forEach(function (other) {
                    var on = other === btn;
                    other.classList.toggle('is-active', on);
                    other.setAttribute('aria-pressed', on ? 'true' : 'false');
                });
                applyFilter();
            });
        });
        if (resetBtn) {
            resetBtn.addEventListener('click', function () {
                input.value = '';
                activeCat = '';
                catButtons.forEach(function (other) {
                    var on = !other.dataset.filterCat;
                    other.classList.toggle('is-active', on);
                    other.setAttribute('aria-pressed', on ? 'true' : 'false');
                });
                applyFilter();
                input.focus();
            });
        }
    }

    /* ---------- code language badge ---------- */
    document.querySelectorAll('.highlight').forEach(function (box) {
        if (box.dataset.lang) return;
        var code = box.querySelector('code[data-lang]');
        if (code) box.dataset.lang = code.dataset.lang;
    });

    /* ---------- image lightbox ---------- */
    var lightbox = document.createElement('div');
    lightbox.className = 'tech-lightbox';
    lightbox.setAttribute('role', 'dialog');
    lightbox.setAttribute('aria-label', '图片预览');
    var preview = document.createElement('img');
    lightbox.appendChild(preview);
    document.body.appendChild(lightbox);

    function closeLightbox() {
        lightbox.classList.remove('is-open');
        preview.removeAttribute('src');
    }

    document.querySelectorAll('.post-content img').forEach(function (img) {
        img.addEventListener('click', function (e) {
            e.preventDefault();
            preview.src = img.currentSrc || img.src;
            preview.alt = img.alt || '';
            lightbox.classList.add('is-open');
        });
    });

    lightbox.addEventListener('click', closeLightbox);
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && lightbox.classList.contains('is-open')) closeLightbox();
    });

    /* ---------- Ctrl+K / Cmd+K quick search ---------- */
    document.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            if (input) {
                input.scrollIntoView({ behavior: 'smooth', block: 'center' });
                input.focus();
            } else {
                window.location.href = '/archives/#pagefind-search';
            }
        }
    });
})();
