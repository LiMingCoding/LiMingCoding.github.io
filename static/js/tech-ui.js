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
            item.link.remove(); /* keep nested <ul> intact in PaperMod's TOC tree */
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
                    card.dataset.tags || '',
                    card.dataset.series || ''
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

    /* ---------- reading tools: font size & wide mode ---------- */
    var postHeader = document.querySelector('.post-header');
    var readSizes = [15, 16, 17, 18, 19, 20];
    var sizeIdx = parseInt(localStorage.getItem('tech-read-size-idx'), 10);
    if (isNaN(sizeIdx) || sizeIdx < 0 || sizeIdx >= readSizes.length) sizeIdx = 1;

    if (postHeader) {
        var root = document.documentElement;
        var wideOn = localStorage.getItem('tech-wide-read') === '1';

        function applyReadPrefs() {
            root.style.setProperty('--tech-read-size', readSizes[sizeIdx] + 'px');
            document.body.classList.toggle('tech-wide-read', wideOn);
            var tools = postHeader.querySelector('.tech-read-tools');
            if (tools) {
                tools.querySelector('[data-read="smaller"]').disabled = sizeIdx === 0;
                tools.querySelector('[data-read="larger"]').disabled = sizeIdx === readSizes.length - 1;
                tools.querySelector('[data-read="wide"]').setAttribute('aria-pressed', wideOn ? 'true' : 'false');
                tools.querySelector('[data-read="wide"]').classList.toggle('is-active', wideOn);
            }
        }

        var tools = document.createElement('div');
        tools.className = 'tech-read-tools';
        tools.setAttribute('role', 'group');
        tools.setAttribute('aria-label', '阅读设置');
        [['smaller', 'A-', '缩小字号'], ['larger', 'A+', '放大字号'], ['wide', '宽屏', '宽屏阅读']].forEach(function (spec) {
            var b = document.createElement('button');
            b.type = 'button';
            b.dataset.read = spec[0];
            b.title = spec[2];
            b.setAttribute('aria-label', spec[2]);
            b.textContent = spec[1];
            if (spec[0] === 'wide') b.setAttribute('aria-pressed', 'false');
            tools.appendChild(b);
        });
        postHeader.appendChild(tools);

        tools.addEventListener('click', function (e) {
            var btn = e.target.closest('[data-read]');
            if (!btn) return;
            var action = btn.dataset.read;
            if (action === 'smaller' && sizeIdx > 0) sizeIdx--;
            else if (action === 'larger' && sizeIdx < readSizes.length - 1) sizeIdx++;
            else if (action === 'wide') wideOn = !wideOn;
            else return;
            localStorage.setItem('tech-read-size-idx', String(sizeIdx));
            localStorage.setItem('tech-wide-read', wideOn ? '1' : '0');
            applyReadPrefs();
        });

        applyReadPrefs();
    }

    /* ---------- collapsible long code blocks ---------- */
    document.querySelectorAll('.highlight').forEach(function (box) {
        var code = box.querySelector('code');
        if (!code || box.dataset.collapseReady) return;
        box.dataset.collapseReady = '1';
        var lineCount = box.querySelectorAll('.lnt').length || code.textContent.split('\n').length;
        if (lineCount <= 20) return;
        box.classList.add('tech-code-collapsed');
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tech-code-expand';
        btn.textContent = '展开全部 (' + lineCount + ' 行) ▾';
        btn.setAttribute('aria-expanded', 'false');
        btn.addEventListener('click', function () {
            var expanded = box.classList.toggle('is-expanded');
            btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            btn.textContent = expanded ? '收起代码 ▴' : '展开全部 (' + lineCount + ' 行) ▾';
        });
        box.appendChild(btn);
    });

    /* ---------- lazy-load raw HTML images ---------- */
    document.querySelectorAll('.post-content img:not([loading])').forEach(function (img) {
        img.setAttribute('loading', 'lazy');
        img.setAttribute('decoding', 'async');
    });

    /* ---------- sidebar copy-link + toast ---------- */
    var copyBtn = document.querySelector('[data-copy-link]');
    if (copyBtn) {
        var toast = document.createElement('div');
        toast.className = 'tech-toast';
        toast.setAttribute('role', 'status');
        document.body.appendChild(toast);
        var toastTimer;

        copyBtn.addEventListener('click', function () {
            var done = function () {
                toast.textContent = '已复制本文链接 ✓';
                toast.classList.add('is-visible');
                clearTimeout(toastTimer);
                toastTimer = setTimeout(function () {
                    toast.classList.remove('is-visible');
                }, 2200);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(window.location.href).then(done);
            } else {
                var tmp = document.createElement('textarea');
                tmp.value = window.location.href;
                document.body.appendChild(tmp);
                tmp.select();
                try { document.execCommand('copy'); done(); } catch (e) {}
                document.body.removeChild(tmp);
            }
        });
    }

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
