/**
 * Integ®ate-RP Multi-Theme Gesture Overlay Engine
 * Shared by Screen Control (Inline + Pop-out Modal), Viewer Window,
 * Macro Studio, and the Interactive Gesture Prototype.
 *
 * Visual model:
 * - Compact tactile cushion + bronze/theme contrast corona + glowing core orb
 * - 1.00 : 1.00 strictly circular expanding tap & discharge ripples
 * - 4-layer depth SVG swipe ribbon (Under-Halo -> Volumetric Bloom -> Electric Aura -> Plasma Core)
 * - Auto-synced ResizeObserver SVG viewBox & filterUnits="userSpaceOnUse" bounds (zero edge clipping)
 */
(function (global) {
    'use strict';

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const STYLE_ELEMENT_ID = 'integrate-gesture-overlay-styles';
    const MAX_TRAIL_POINTS = 36;
    let instanceCounter = 0;

    const THEMES = {
        'thunder-yellow-solar': {
            id: 'thunder-yellow-solar',
            label: 'Solar Voltage',
            badge: 'Balanced Multi-Shade Gold',
            description: 'Deep burnt-umber contrast edge rising through molten amber, electric thunder yellow, and incandescent cream-white plasma core.',
            tapCushion: 'radial-gradient(circle, rgba(254, 240, 138, 0.96) 0%, rgba(250, 204, 21, 0.88) 42%, rgba(217, 119, 6, 0.44) 74%, rgba(120, 53, 15, 0) 100%)',
            swipeCushion: 'radial-gradient(circle, rgba(255, 255, 255, 0.98) 0%, rgba(254, 240, 138, 0.94) 26%, rgba(250, 204, 21, 0.84) 54%, rgba(180, 83, 9, 0.36) 80%, rgba(120, 53, 15, 0) 100%)',
            tapCore: 'radial-gradient(circle, #FFFFFF 0%, #FEF08A 44%, #F59E0B 100%)',
            swipeCore: 'radial-gradient(circle, #FFFFFF 0%, #FFFBEB 36%, #FACC15 100%)',
            tapCoreGlow: '0 0 10px 2px rgba(250, 204, 21, 0.82), 0 0 2px 1px rgba(120, 53, 15, 0.55)',
            swipeCoreGlow: '0 0 14px 3px rgba(254, 240, 138, 0.95), 0 0 5px 1px rgba(245, 158, 11, 0.90)',
            cushionGlow: 'rgba(250, 204, 21, 0.72)',
            cushionHalo: 'rgba(180, 83, 9, 0.65)',
            coronaBorder: 'rgba(146, 64, 14, 0.76)',
            coronaInnerGlow: 'rgba(254, 240, 138, 0.72)',
            rippleBorder: 'rgba(250, 204, 21, 0.92)',
            rippleGlow: 'rgba(245, 158, 11, 0.48)',
            rippleOuterBorder: 'rgba(217, 119, 6, 0.74)',
            rippleOuterGlow: 'rgba(180, 83, 9, 0.36)',
            dropInner: 'rgba(250, 204, 21, 0.82)',
            dropOuter: 'rgba(217, 119, 6, 0.56)',
            stops: {
                underHalo: ['#451A03', '#92400E', '#D97706', '#F59E0B'],
                bloom: ['#B45309', '#F59E0B', '#FACC15', '#FEF08A'],
                aura: ['#D97706', '#F59E0B', '#FDE047', '#FEF9C3'],
                core: ['#FDE047', '#FEF08A', '#FFFBEB', '#FFFFFF']
            },
            previewSwatches: ['#78350F', '#D97706', '#FACC15', '#FEF08A', '#FFFFFF']
        },
        'thunder-yellow-molten': {
            id: 'thunder-yellow-molten',
            label: 'Molten Amber Strike',
            badge: 'High-Contrast Bronze & Gold',
            description: 'Espresso-bronze under-shadow driving rich copper-orange warmth into sharp thunder yellow—built for ultra-bright app screens.',
            tapCushion: 'radial-gradient(circle, rgba(254, 243, 199, 0.96) 0%, rgba(245, 158, 11, 0.90) 44%, rgba(180, 83, 9, 0.48) 76%, rgba(69, 26, 3, 0) 100%)',
            swipeCushion: 'radial-gradient(circle, rgba(255, 255, 255, 0.98) 0%, rgba(253, 224, 71, 0.94) 26%, rgba(245, 158, 11, 0.86) 54%, rgba(154, 52, 18, 0.40) 80%, rgba(69, 26, 3, 0) 100%)',
            tapCore: 'radial-gradient(circle, #FFFFFF 0%, #FDE68A 44%, #EA580C 100%)',
            swipeCore: 'radial-gradient(circle, #FFFFFF 0%, #FEF08A 38%, #F59E0B 100%)',
            tapCoreGlow: '0 0 10px 2px rgba(245, 158, 11, 0.85), 0 0 3px 1px rgba(69, 26, 3, 0.60)',
            swipeCoreGlow: '0 0 14px 3px rgba(253, 224, 71, 0.95), 0 0 6px 2px rgba(234, 88, 12, 0.88)',
            cushionGlow: 'rgba(245, 158, 11, 0.78)',
            cushionHalo: 'rgba(154, 52, 18, 0.72)',
            coronaBorder: 'rgba(124, 45, 18, 0.82)',
            coronaInnerGlow: 'rgba(251, 191, 36, 0.72)',
            rippleBorder: 'rgba(245, 158, 11, 0.94)',
            rippleGlow: 'rgba(234, 88, 12, 0.52)',
            rippleOuterBorder: 'rgba(194, 65, 12, 0.76)',
            rippleOuterGlow: 'rgba(124, 45, 18, 0.40)',
            dropInner: 'rgba(245, 158, 11, 0.84)',
            dropOuter: 'rgba(180, 83, 9, 0.62)',
            stops: {
                underHalo: ['#431407', '#7C2D12', '#C2410C', '#D97706'],
                bloom: ['#9A3412', '#EA580C', '#F59E0B', '#FDE047'],
                aura: ['#C2410C', '#F59E0B', '#FACC15', '#FEF08A'],
                core: ['#FBBF24', '#FDE047', '#FFFBEB', '#FFFFFF']
            },
            previewSwatches: ['#431407', '#C2410C', '#F59E0B', '#FDE047', '#FFFFFF']
        },
        'thunder-yellow-canary': {
            id: 'thunder-yellow-canary',
            label: 'High-Volt Canary',
            badge: 'Razor Electric Surge',
            description: 'High-luminance solar canary and bright lemon arc anchored by a warm olive-bronze outer halo for sharp motion readability.',
            tapCushion: 'radial-gradient(circle, rgba(255, 255, 255, 0.96) 0%, rgba(253, 224, 71, 0.90) 42%, rgba(202, 138, 4, 0.42) 74%, rgba(113, 63, 18, 0) 100%)',
            swipeCushion: 'radial-gradient(circle, rgba(255, 255, 255, 0.99) 0%, rgba(254, 249, 195, 0.95) 28%, rgba(253, 224, 71, 0.84) 56%, rgba(161, 98, 7, 0.34) 80%, rgba(113, 63, 18, 0) 100%)',
            tapCore: 'radial-gradient(circle, #FFFFFF 0%, #FEF9C3 46%, #EAB308 100%)',
            swipeCore: 'radial-gradient(circle, #FFFFFF 0%, #FEFCE8 36%, #FDE047 100%)',
            tapCoreGlow: '0 0 11px 2px rgba(253, 224, 71, 0.88), 0 0 2px 1px rgba(113, 63, 18, 0.52)',
            swipeCoreGlow: '0 0 16px 3px rgba(254, 249, 195, 0.98), 0 0 6px 1px rgba(234, 179, 8, 0.92)',
            cushionGlow: 'rgba(253, 224, 71, 0.76)',
            cushionHalo: 'rgba(161, 98, 7, 0.62)',
            coronaBorder: 'rgba(133, 77, 14, 0.72)',
            coronaInnerGlow: 'rgba(254, 249, 195, 0.78)',
            rippleBorder: 'rgba(253, 224, 71, 0.94)',
            rippleGlow: 'rgba(234, 179, 8, 0.50)',
            rippleOuterBorder: 'rgba(202, 138, 4, 0.74)',
            rippleOuterGlow: 'rgba(133, 77, 14, 0.34)',
            dropInner: 'rgba(253, 224, 71, 0.86)',
            dropOuter: 'rgba(202, 138, 4, 0.58)',
            stops: {
                underHalo: ['#422006', '#854D0E', '#CA8A04', '#EAB308'],
                bloom: ['#A16207', '#EAB308', '#FDE047', '#FEF9C3'],
                aura: ['#CA8A04', '#FACC15', '#FEF08A', '#FEFCE8'],
                core: ['#FEF08A', '#FEF9C3', '#FFFFFF', '#FFFFFF']
            },
            previewSwatches: ['#422006', '#CA8A04', '#FDE047', '#FEF9C3', '#FFFFFF']
        },
        'thunder-blue': {
            id: 'thunder-blue',
            label: 'Macro Thunder Blue',
            badge: 'Warm Amber Tap + Royal Surge',
            description: 'Macro Studio signature palette: crisp amber fingertip tap transitioning into deep royal cobalt & sapphire lightning ribbons.',
            tapCushion: 'radial-gradient(circle, rgba(253, 224, 71, 0.94) 0%, rgba(250, 204, 21, 0.72) 48%, rgba(245, 158, 11, 0.24) 78%, rgba(245, 158, 11, 0) 100%)',
            swipeCushion: 'radial-gradient(circle, rgba(255, 255, 255, 0.96) 0%, rgba(191, 219, 254, 0.90) 28%, rgba(59, 130, 246, 0.72) 60%, rgba(29, 78, 216, 0.26) 84%, rgba(30, 58, 138, 0) 100%)',
            tapCore: 'radial-gradient(circle, #FFFFFF 0%, #FEF08A 55%, #F59E0B 100%)',
            swipeCore: 'radial-gradient(circle, #FFFFFF 0%, #DBEAFE 44%, #3B82F6 100%)',
            tapCoreGlow: '0 0 10px 2px rgba(250, 204, 21, 0.78)',
            swipeCoreGlow: '0 0 14px 3px rgba(147, 197, 253, 0.92), 0 0 4px 1px rgba(37, 99, 235, 0.85)',
            cushionGlow: 'rgba(59, 130, 246, 0.68)',
            cushionHalo: 'rgba(30, 64, 175, 0.56)',
            coronaBorder: 'rgba(37, 99, 235, 0.72)',
            coronaInnerGlow: 'rgba(191, 219, 254, 0.70)',
            rippleBorder: 'rgba(250, 204, 21, 0.88)',
            rippleGlow: 'rgba(245, 158, 11, 0.42)',
            rippleOuterBorder: 'rgba(245, 158, 11, 0.66)',
            rippleOuterGlow: 'rgba(217, 119, 6, 0.30)',
            dropInner: 'rgba(59, 130, 246, 0.84)',
            dropOuter: 'rgba(30, 64, 175, 0.64)',
            stops: {
                underHalo: ['#172554', '#1E3A8A', '#1D4ED8', '#2563EB'],
                bloom: ['#1E40AF', '#2563EB', '#3B82F6', '#93C5FD'],
                aura: ['#2563EB', '#3B82F6', '#60A5FA', '#DBEAFE'],
                core: ['#93C5FD', '#DBEAFE', '#EFF6FF', '#FFFFFF']
            },
            previewSwatches: ['#1E3A8A', '#2563EB', '#60A5FA', '#DBEAFE', '#FFFFFF']
        }
    };

    function getTheme(themeName) {
        return THEMES[themeName] || THEMES['thunder-yellow-solar'];
    }

    function ensureStylesInjected() {
        if (document.getElementById(STYLE_ELEMENT_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ELEMENT_ID;
        style.textContent = `
            [data-integ-gesture-stage="true"],
            [data-integ-gesture-stage="true"] canvas,
            [data-integ-gesture-stage="true"] video {
                touch-action: none;
            }
            .integ-gesture-svg-layer {
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
                pointer-events: none;
                z-index: 24;
                overflow: visible;
                filter: drop-shadow(0 0 7px var(--g-drop-inner, rgba(250, 204, 21, 0.82)))
                        drop-shadow(0 0 18px var(--g-drop-outer, rgba(217, 119, 6, 0.56)));
            }
            .integ-gesture-dom-layer {
                position: absolute;
                inset: 0;
                pointer-events: none;
                overflow: hidden;
                z-index: 25;
            }
            .integ-gesture-anchor {
                position: absolute;
                width: 0;
                height: 0;
                pointer-events: none;
                z-index: 2;
            }
            .integ-touch-part {
                position: absolute;
                left: 0;
                top: 0;
                border-radius: 50%;
                pointer-events: none;
                box-sizing: border-box;
                will-change: transform, opacity;
            }
            .integ-touch-cushion {
                width: 24px;
                height: 24px;
                background: var(--g-tap-cushion);
                transform: translate(-50%, -50%) scale(0.92);
                opacity: 0.94;
                transition: transform 0.14s cubic-bezier(0.2, 0.9, 0.25, 1), opacity 0.24s ease-out, box-shadow 0.14s ease-out;
            }
            .integ-touch-cushion.is-thunder {
                background: var(--g-swipe-cushion);
                transform: translate(-50%, -50%) scale(1.36);
                box-shadow: 0 0 22px 4px var(--g-cushion-glow), 0 0 7px 1px var(--g-cushion-halo);
            }
            .integ-touch-corona {
                width: 16px;
                height: 16px;
                border: 1.5px solid var(--g-corona-border);
                box-shadow: inset 0 0 4px var(--g-corona-inner-glow);
                transform: translate(-50%, -50%) scale(0.95);
                opacity: 0.88;
                transition: transform 0.14s ease-out, opacity 0.22s ease-out;
            }
            .integ-touch-corona.is-thunder {
                transform: translate(-50%, -50%) scale(1.22);
                opacity: 0.95;
            }
            .integ-touch-core {
                width: 8.5px;
                height: 8.5px;
                background: var(--g-tap-core);
                box-shadow: var(--g-tap-core-glow);
                transform: translate(-50%, -50%) scale(1);
                opacity: 1;
                transition: transform 0.14s ease-out, opacity 0.22s ease-out, box-shadow 0.14s ease-out;
            }
            .integ-touch-core.is-thunder {
                background: var(--g-swipe-core);
                box-shadow: var(--g-swipe-core-glow);
                transform: translate(-50%, -50%) scale(1.18);
            }
            .integ-touch-ripple-ring {
                width: 30px;
                height: 30px;
                aspect-ratio: 1 / 1;
                border: 1.8px solid var(--g-ripple-border);
                box-shadow: 0 0 11px var(--g-ripple-glow), inset 0 0 5px var(--g-corona-inner-glow);
                transform: translate(-50%, -50%) scale(0.32);
                opacity: 0;
                animation: integCircleTapPulse var(--g-ripple-ms, 460ms) cubic-bezier(0.14, 0.88, 0.28, 1) forwards;
            }
            .integ-touch-ripple-outer {
                width: 38px;
                height: 38px;
                aspect-ratio: 1 / 1;
                border: 1.25px solid var(--g-ripple-outer-border);
                box-shadow: 0 0 9px var(--g-ripple-outer-glow);
                transform: translate(-50%, -50%) scale(0.46);
                opacity: 0;
                animation: integCircleTapOuter var(--g-ripple-outer-ms, 560ms) cubic-bezier(0.14, 0.88, 0.28, 1) 50ms forwards;
            }
            .integ-touch-discharge-ring {
                width: 26px;
                height: 26px;
                aspect-ratio: 1 / 1;
                border: 2px solid var(--g-ripple-border);
                box-shadow: 0 0 14px var(--g-cushion-glow);
                transform: translate(-50%, -50%) scale(0.42);
                opacity: 0;
                animation: integCircleDischarge var(--g-discharge-ms, 340ms) cubic-bezier(0.16, 0.88, 0.3, 1) forwards;
            }
            @keyframes integCircleTapPulse {
                0% { transform: translate(-50%, -50%) scale(0.32); opacity: 0.98; }
                100% { transform: translate(-50%, -50%) scale(1.38); opacity: 0; }
            }
            @keyframes integCircleTapOuter {
                0% { transform: translate(-50%, -50%) scale(0.46); opacity: 0.78; }
                100% { transform: translate(-50%, -50%) scale(1.62); opacity: 0; }
            }
            @keyframes integCircleDischarge {
                0% { transform: translate(-50%, -50%) scale(0.42); opacity: 0.96; }
                100% { transform: translate(-50%, -50%) scale(1.48); opacity: 0; }
            }
        `;
        document.head.appendChild(style);
    }

    function createSvgEl(tag, attrs) {
        const el = document.createElementNS(SVG_NS, tag);
        if (attrs) {
            for (const [key, val] of Object.entries(attrs)) {
                el.setAttribute(key, String(val));
            }
        }
        return el;
    }

    function applyStops(gradEl, colors, opacities) {
        while (gradEl.firstChild) gradEl.removeChild(gradEl.firstChild);
        const offsets = ['0%', '34%', '72%', '100%'];
        colors.forEach((color, idx) => {
            gradEl.appendChild(createSvgEl('stop', {
                offset: offsets[idx] || '100%',
                'stop-color': color,
                'stop-opacity': String(opacities[idx] !== undefined ? opacities[idx] : 1)
            }));
        });
    }

    function buildSmoothSvgPath(pts) {
        if (!pts || pts.length < 2) return '';
        let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
        if (pts.length === 2) {
            return `${d} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`;
        }
        for (let i = 1; i < pts.length - 1; i++) {
            const mx = ((pts[i].x + pts[i + 1].x) * 0.5).toFixed(1);
            const my = ((pts[i].y + pts[i + 1].y) * 0.5).toFixed(1);
            d += ` Q ${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}, ${mx} ${my}`;
        }
        const last = pts[pts.length - 1];
        d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
        return d;
    }

    function defaultEventFilter(e) {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return true;
        if (target.closest('button, a, input, select, textarea, .viewport-rec-badge, .screen-loading-overlay, .overlay-message, [data-gesture-ignore="true"]')) {
            return false;
        }
        return true;
    }

    function attach(options) {
        const opts = options || {};
        const stageEl = typeof opts.stageEl === 'string' ? document.querySelector(opts.stageEl) : opts.stageEl;
        if (!stageEl) {
            console.warn('[IntegGestureOverlay] Missing stageEl for attach()');
            return null;
        }

        ensureStylesInjected();
        instanceCounter += 1;
        const instanceId = instanceCounter;
        const gradientIds = {
            under: `integGrad_${instanceId}_under`,
            bloom: `integGrad_${instanceId}_bloom`,
            aura: `integGrad_${instanceId}_aura`,
            core: `integGrad_${instanceId}_core`
        };
        const filterId = `integFilter_${instanceId}_glow`;

        let currentTheme = getTheme(opts.theme || 'thunder-yellow-solar');
        let speedScale = Number(opts.speedScale) > 0 ? Number(opts.speedScale) : 1;
        const isEnabledFn = typeof opts.isEnabled === 'function' ? opts.isEnabled : () => true;
        const eventFilterFn = typeof opts.eventFilter === 'function' ? opts.eventFilter : defaultEventFilter;
        const onMetricFn = typeof opts.onMetric === 'function' ? opts.onMetric : null;

        // Ensure container can host absolute layers safely
        const computedPos = global.getComputedStyle(stageEl).position;
        if (computedPos === 'static') {
            stageEl.style.position = 'relative';
        }
        stageEl.setAttribute('data-integ-gesture-stage', 'true');

        // Locate or construct SVG + DOM overlay layers
        let ownsSvg = false;
        let svgEl = opts.svgEl ? (typeof opts.svgEl === 'string' ? document.querySelector(opts.svgEl) : opts.svgEl) : stageEl.querySelector(':scope > .integ-gesture-svg-layer');
        if (!svgEl) {
            svgEl = createSvgEl('svg', {
                class: 'integ-gesture-svg-layer',
                'aria-hidden': 'true',
                'data-integ-overlay': 'true'
            });
            stageEl.appendChild(svgEl);
            ownsSvg = true;
        } else {
            svgEl.classList.add('integ-gesture-svg-layer');
        }

        let ownsDom = false;
        let domLayerEl = opts.domEl ? (typeof opts.domEl === 'string' ? document.querySelector(opts.domEl) : opts.domEl) : stageEl.querySelector(':scope > .integ-gesture-dom-layer');
        if (!domLayerEl) {
            domLayerEl = document.createElement('div');
            domLayerEl.className = 'integ-gesture-dom-layer';
            domLayerEl.setAttribute('aria-hidden', 'true');
            domLayerEl.setAttribute('data-integ-overlay', 'true');
            stageEl.appendChild(domLayerEl);
            ownsDom = true;
        } else {
            domLayerEl.classList.add('integ-gesture-dom-layer');
        }

        // Rebuild <defs> cleanly inside svgEl so gradient/filter IDs are guaranteed unique per overlay instance
        let defsEl = svgEl.querySelector('defs');
        if (defsEl) defsEl.remove();
        defsEl = createSvgEl('defs');

        const filterEl = createSvgEl('filter', {
            id: filterId,
            filterUnits: 'userSpaceOnUse',
            x: '-120',
            y: '-120',
            width: '1600',
            height: '2600'
        });
        filterEl.appendChild(createSvgEl('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: '4.5', result: 'blurTight' }));
        filterEl.appendChild(createSvgEl('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: '12', result: 'blurWide' }));
        const mergeEl = createSvgEl('feMerge');
        mergeEl.appendChild(createSvgEl('feMergeNode', { in: 'blurWide' }));
        mergeEl.appendChild(createSvgEl('feMergeNode', { in: 'blurTight' }));
        mergeEl.appendChild(createSvgEl('feMergeNode', { in: 'SourceGraphic' }));
        filterEl.appendChild(mergeEl);
        defsEl.appendChild(filterEl);

        const gradUnder = createSvgEl('linearGradient', { id: gradientIds.under, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '100', y2: '100' });
        const gradBloom = createSvgEl('linearGradient', { id: gradientIds.bloom, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '100', y2: '100' });
        const gradAura = createSvgEl('linearGradient', { id: gradientIds.aura, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '100', y2: '100' });
        const gradCore = createSvgEl('linearGradient', { id: gradientIds.core, gradientUnits: 'userSpaceOnUse', x1: '0', y1: '0', x2: '100', y2: '100' });
        defsEl.appendChild(gradUnder);
        defsEl.appendChild(gradBloom);
        defsEl.appendChild(gradAura);
        defsEl.appendChild(gradCore);
        svgEl.insertBefore(defsEl, svgEl.firstChild);

        function applyThemeCssVars(theme) {
            currentTheme = getTheme(theme);
            const t = currentTheme;
            stageEl.style.setProperty('--g-tap-cushion', t.tapCushion);
            stageEl.style.setProperty('--g-swipe-cushion', t.swipeCushion);
            stageEl.style.setProperty('--g-tap-core', t.tapCore);
            stageEl.style.setProperty('--g-swipe-core', t.swipeCore);
            stageEl.style.setProperty('--g-tap-core-glow', t.tapCoreGlow);
            stageEl.style.setProperty('--g-swipe-core-glow', t.swipeCoreGlow);
            stageEl.style.setProperty('--g-cushion-glow', t.cushionGlow);
            stageEl.style.setProperty('--g-cushion-halo', t.cushionHalo);
            stageEl.style.setProperty('--g-corona-border', t.coronaBorder);
            stageEl.style.setProperty('--g-corona-inner-glow', t.coronaInnerGlow);
            stageEl.style.setProperty('--g-ripple-border', t.rippleBorder);
            stageEl.style.setProperty('--g-ripple-glow', t.rippleGlow);
            stageEl.style.setProperty('--g-ripple-outer-border', t.rippleOuterBorder);
            stageEl.style.setProperty('--g-ripple-outer-glow', t.rippleOuterGlow);
            stageEl.style.setProperty('--g-drop-inner', t.dropInner);
            stageEl.style.setProperty('--g-drop-outer', t.dropOuter);

            applyStops(gradUnder, t.stops.underHalo, [0.16, 0.56, 0.85, 0.95]);
            applyStops(gradBloom, t.stops.bloom, [0.06, 0.42, 0.84, 0.96]);
            applyStops(gradAura, t.stops.aura, [0.12, 0.55, 0.92, 1.0]);
            applyStops(gradCore, t.stops.core, [0.22, 0.65, 0.96, 1.0]);
        }

        applyThemeCssVars(currentTheme.id);

        let stageWidth = Math.max(1, stageEl.clientWidth || 360);
        let stageHeight = Math.max(1, stageEl.clientHeight || 720);

        function syncSvgViewport() {
            const rect = stageEl.getBoundingClientRect();
            stageWidth = Math.max(1, Math.round(rect.width) || stageEl.clientWidth || 360);
            stageHeight = Math.max(1, Math.round(rect.height) || stageEl.clientHeight || 720);
            svgEl.setAttribute('viewBox', `0 0 ${stageWidth} ${stageHeight}`);
            filterEl.setAttribute('x', '-140');
            filterEl.setAttribute('y', '-140');
            filterEl.setAttribute('width', String(stageWidth + 280));
            filterEl.setAttribute('height', String(stageHeight + 280));
            if (onMetricFn) {
                onMetricFn({
                    type: 'resize',
                    theme: currentTheme.id,
                    width: stageWidth,
                    height: stageHeight,
                    speedScale
                });
            }
        }

        syncSvgViewport();
        const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(syncSvgViewport) : null;
        if (resizeObserver) resizeObserver.observe(stageEl);
        global.addEventListener('resize', syncSvgViewport);

        function clampCoord(val, max) {
            return Math.max(0, Math.min(max, val));
        }

        function createTouchAnchor(xPx, yPx) {
            const anchor = document.createElement('div');
            anchor.className = 'integ-gesture-anchor';
            anchor.style.left = `${((xPx / stageWidth) * 100).toFixed(3)}%`;
            anchor.style.top = `${((yPx / stageHeight) * 100).toFixed(3)}%`;

            const cushion = document.createElement('div');
            cushion.className = 'integ-touch-part integ-touch-cushion';

            const corona = document.createElement('div');
            corona.className = 'integ-touch-part integ-touch-corona';

            const core = document.createElement('div');
            core.className = 'integ-touch-part integ-touch-core';

            anchor.appendChild(cushion);
            anchor.appendChild(corona);
            anchor.appendChild(core);
            domLayerEl.appendChild(anchor);

            return { anchor, cushion, corona, core, x: xPx, y: yPx, isThunder: false, released: false };
        }

        function setAnchorPosition(state, xPx, yPx) {
            if (!state || state.released) return;
            state.x = xPx;
            state.y = yPx;
            state.anchor.style.left = `${((xPx / stageWidth) * 100).toFixed(3)}%`;
            state.anchor.style.top = `${((yPx / stageHeight) * 100).toFixed(3)}%`;
            if (!state.isThunder) {
                state.isThunder = true;
                state.cushion.classList.add('is-thunder');
                state.corona.classList.add('is-thunder');
                state.core.classList.add('is-thunder');
            }
        }

        function scaledMs(baseMs) {
            return Math.max(90, Math.round(baseMs / speedScale));
        }

        function releaseAsTap(state, optionsTap) {
            if (!state || state.released) return;
            state.released = true;
            const ringMs = scaledMs(460);
            const outerMs = scaledMs(560);

            const ring = document.createElement('div');
            ring.className = 'integ-touch-part integ-touch-ripple-ring';
            ring.style.setProperty('--g-ripple-ms', `${ringMs}ms`);
            state.anchor.appendChild(ring);

            const outer = document.createElement('div');
            outer.className = 'integ-touch-part integ-touch-ripple-outer';
            outer.style.setProperty('--g-ripple-outer-ms', `${outerMs}ms`);
            state.anchor.appendChild(outer);

            state.cushion.style.transform = 'translate(-50%, -50%) scale(1.24)';
            state.cushion.style.opacity = '0';
            state.corona.style.transform = 'translate(-50%, -50%) scale(1.36)';
            state.corona.style.opacity = '0';
            state.core.style.transform = 'translate(-50%, -50%) scale(0.55)';
            state.core.style.opacity = '0';

            if (optionsTap && optionsTap.doubleTap) {
                setTimeout(() => {
                    if (!state.anchor.parentNode) return;
                    const extraRing = document.createElement('div');
                    extraRing.className = 'integ-touch-part integ-touch-ripple-ring';
                    extraRing.style.setProperty('--g-ripple-ms', `${ringMs}ms`);
                    state.anchor.appendChild(extraRing);
                }, scaledMs(125));
            }

            setTimeout(() => {
                if (state.anchor && state.anchor.parentNode) {
                    state.anchor.remove();
                }
            }, Math.max(ringMs, outerMs) + 180);
        }

        function dissolveTouchOrb(state, spawnDischarge) {
            if (!state || state.released) return;
            state.released = true;
            if (spawnDischarge) {
                const dischargeMs = scaledMs(340);
                const discharge = document.createElement('div');
                discharge.className = 'integ-touch-part integ-touch-discharge-ring';
                discharge.style.setProperty('--g-discharge-ms', `${dischargeMs}ms`);
                state.anchor.appendChild(discharge);
            }
            state.cushion.style.transform = 'translate(-50%, -50%) scale(0.95)';
            state.cushion.style.opacity = '0';
            state.corona.style.transform = 'translate(-50%, -50%) scale(1.18)';
            state.corona.style.opacity = '0';
            state.core.style.transform = 'translate(-50%, -50%) scale(0.32)';
            state.core.style.opacity = '0';

            setTimeout(() => {
                if (state.anchor && state.anchor.parentNode) {
                    state.anchor.remove();
                }
            }, scaledMs(360));
        }

        function updateGradientVector(pts) {
            if (!pts || pts.length < 2) return;
            const start = pts[0];
            const end = pts[pts.length - 1];
            let x2 = end.x;
            let y2 = end.y;
            if (Math.hypot(x2 - start.x, y2 - start.y) < 1) {
                x2 = start.x + 1;
            }
            const grads = [gradUnder, gradBloom, gradAura, gradCore];
            for (const g of grads) {
                g.setAttribute('x1', start.x.toFixed(1));
                g.setAttribute('y1', start.y.toFixed(1));
                g.setAttribute('x2', x2.toFixed(1));
                g.setAttribute('y2', y2.toFixed(1));
            }
        }

        function createSwipeRibbon() {
            const g = createSvgEl('g', { class: 'integ-swipe-group' });

            const underHaloPath = createSvgEl('path', {
                fill: 'none',
                stroke: `url(#${gradientIds.under})`,
                'stroke-width': '22',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                opacity: '0.46'
            });

            const bloomPath = createSvgEl('path', {
                fill: 'none',
                stroke: `url(#${gradientIds.bloom})`,
                'stroke-width': '16.5',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                filter: `url(#${filterId})`,
                opacity: '0.88'
            });

            const auraPath = createSvgEl('path', {
                fill: 'none',
                stroke: `url(#${gradientIds.aura})`,
                'stroke-width': '7.5',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                opacity: '0.96'
            });

            const corePath = createSvgEl('path', {
                fill: 'none',
                stroke: `url(#${gradientIds.core})`,
                'stroke-width': '2.5',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                opacity: '1'
            });

            g.appendChild(underHaloPath);
            g.appendChild(bloomPath);
            g.appendChild(auraPath);
            g.appendChild(corePath);
            svgEl.appendChild(g);

            const pts = [];
            return {
                g,
                underHaloPath,
                bloomPath,
                auraPath,
                corePath,
                pts,
                addPoint(xPx, yPx) {
                    const last = pts[pts.length - 1];
                    if (last && Math.hypot(xPx - last.x, yPx - last.y) < 1.8) return;
                    pts.push({ x: xPx, y: yPx });
                    if (pts.length > MAX_TRAIL_POINTS) pts.shift();
                    if (pts.length >= 2) {
                        const d = buildSmoothSvgPath(pts);
                        underHaloPath.setAttribute('d', d);
                        bloomPath.setAttribute('d', d);
                        auraPath.setAttribute('d', d);
                        corePath.setAttribute('d', d);
                        updateGradientVector(pts);
                    }
                }
            };
        }

        function fadeOutRibbonInPlace(ribbon) {
            if (!ribbon || !ribbon.g) return;
            const t1 = scaledMs(240);
            const t2 = scaledMs(320);
            const t3 = scaledMs(390);
            const t4 = scaledMs(430);

            requestAnimationFrame(() => {
                ribbon.corePath.style.transition = `opacity ${t1}ms ease-out, stroke-width ${t1}ms ease-out`;
                ribbon.auraPath.style.transition = `opacity ${t2}ms ease-out, stroke-width ${t2}ms ease-out`;
                ribbon.bloomPath.style.transition = `opacity ${t3}ms ease-out, stroke-width ${t3}ms ease-out`;
                ribbon.underHaloPath.style.transition = `opacity ${t4}ms ease-out, stroke-width ${t4}ms ease-out`;

                ribbon.corePath.setAttribute('opacity', '0');
                ribbon.corePath.setAttribute('stroke-width', '0.4');
                ribbon.auraPath.setAttribute('opacity', '0');
                ribbon.auraPath.setAttribute('stroke-width', '1.8');
                ribbon.bloomPath.setAttribute('opacity', '0');
                ribbon.bloomPath.setAttribute('stroke-width', '5.5');
                ribbon.underHaloPath.setAttribute('opacity', '0');
                ribbon.underHaloPath.setAttribute('stroke-width', '8');
            });

            setTimeout(() => {
                if (ribbon.g && ribbon.g.parentNode) ribbon.g.remove();
            }, t4 + 90);
        }

        // Live pointer tracking (PointerEvent unified mouse + touch + stylus)
        let activeDrag = null;
        let activePlaybackToken = 0;

        function finishLiveDrag(shouldReleaseAsTap) {
            if (!activeDrag) return;
            const drag = activeDrag;
            activeDrag = null;
            if (drag.distance < 8 && shouldReleaseAsTap) {
                releaseAsTap(drag.anchorState);
                if (drag.ribbon && drag.ribbon.g && drag.ribbon.g.parentNode) {
                    drag.ribbon.g.remove();
                }
            } else {
                dissolveTouchOrb(drag.anchorState, drag.distance >= 8);
                fadeOutRibbonInPlace(drag.ribbon);
            }
            if (onMetricFn) {
                onMetricFn({
                    type: drag.distance < 8 ? 'tap' : 'swipe',
                    theme: currentTheme.id,
                    x: Math.round(drag.lastX),
                    y: Math.round(drag.lastY),
                    distance: Math.round(drag.distance),
                    points: drag.ribbon ? drag.ribbon.pts.length : 0,
                    speedScale,
                    width: stageWidth,
                    height: stageHeight
                });
            }
        }

        function onPointerDown(e) {
            if (!e.isPrimary) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (!isEnabledFn()) return;
            if (!eventFilterFn(e)) return;

            syncSvgViewport();
            const rect = stageEl.getBoundingClientRect();
            const x = clampCoord(e.clientX - rect.left, stageWidth);
            const y = clampCoord(e.clientY - rect.top, stageHeight);

            if (activeDrag) finishLiveDrag(false);
            const ribbon = createSwipeRibbon();
            ribbon.addPoint(x, y);
            activeDrag = {
                pointerId: e.pointerId,
                startX: x,
                startY: y,
                lastX: x,
                lastY: y,
                distance: 0,
                anchorState: createTouchAnchor(x, y),
                ribbon
            };
            if (onMetricFn) {
                onMetricFn({
                    type: 'down',
                    theme: currentTheme.id,
                    x: Math.round(x),
                    y: Math.round(y),
                    distance: 0,
                    points: 1,
                    speedScale,
                    width: stageWidth,
                    height: stageHeight
                });
            }
        }

        function onPointerMove(e) {
            if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
            const rect = stageEl.getBoundingClientRect();
            const x = clampCoord(e.clientX - rect.left, stageWidth);
            const y = clampCoord(e.clientY - rect.top, stageHeight);
            activeDrag.lastX = x;
            activeDrag.lastY = y;
            activeDrag.distance = Math.max(
                activeDrag.distance,
                Math.hypot(x - activeDrag.startX, y - activeDrag.startY)
            );

            if (activeDrag.distance >= 5) {
                setAnchorPosition(activeDrag.anchorState, x, y);
                activeDrag.ribbon.addPoint(x, y);
            }
            if (onMetricFn) {
                onMetricFn({
                    type: 'move',
                    theme: currentTheme.id,
                    x: Math.round(x),
                    y: Math.round(y),
                    distance: Math.round(activeDrag.distance),
                    points: activeDrag.ribbon.pts.length,
                    speedScale,
                    width: stageWidth,
                    height: stageHeight
                });
            }
        }

        function onPointerUp(e) {
            if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
            finishLiveDrag(true);
        }

        function onPointerCancel(e) {
            if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
            finishLiveDrag(false);
        }

        stageEl.addEventListener('pointerdown', onPointerDown);
        global.addEventListener('pointermove', onPointerMove);
        global.addEventListener('pointerup', onPointerUp);
        global.addEventListener('pointercancel', onPointerCancel);

        // Programmatic playback (Macro step replay & Interactive Prototype Demos)
        function flashStep(rawStep) {
            if (!rawStep) return Promise.resolve();
            const action = rawStep.action || rawStep.type || 'tap';
            const isSwipe = action === 'swipe'
                || rawStep.endX !== undefined
                || rawStep.endNx !== undefined;
            const startXNorm = isSwipe
                ? (rawStep.startNx !== undefined ? rawStep.startNx : (rawStep.x !== undefined ? rawStep.x : rawStep.nx))
                : (rawStep.x !== undefined ? rawStep.x : rawStep.nx);
            const startYNorm = isSwipe
                ? (rawStep.startNy !== undefined ? rawStep.startNy : (rawStep.y !== undefined ? rawStep.y : rawStep.ny))
                : (rawStep.y !== undefined ? rawStep.y : rawStep.ny);
            const endXNorm = rawStep.endX !== undefined ? rawStep.endX : rawStep.endNx;
            const endYNorm = rawStep.endY !== undefined ? rawStep.endY : rawStep.endNy;

            syncSvgViewport();
            const x1 = clampCoord((startXNorm !== undefined ? Number(startXNorm) : 0.5) * stageWidth, stageWidth);
            const y1 = clampCoord((startYNorm !== undefined ? Number(startYNorm) : 0.5) * stageHeight, stageHeight);

            if (!isSwipe) {
                const anchor = createTouchAnchor(x1, y1);
                const holdDelay = action === 'long_press' ? scaledMs(380) : scaledMs(95);
                if (onMetricFn) {
                    onMetricFn({
                        type: action,
                        theme: currentTheme.id,
                        x: Math.round(x1),
                        y: Math.round(y1),
                        distance: 0,
                        points: 0,
                        speedScale,
                        width: stageWidth,
                        height: stageHeight
                    });
                }
                return new Promise((resolve) => {
                    setTimeout(() => {
                        releaseAsTap(anchor, { doubleTap: action === 'double_tap' });
                        resolve();
                    }, holdDelay);
                });
            }

            const x2 = clampCoord((endXNorm !== undefined ? Number(endXNorm) : 0.5) * stageWidth, stageWidth);
            const y2 = clampCoord((endYNorm !== undefined ? Number(endYNorm) : 0.25) * stageHeight, stageHeight);
            const curveOffset = Number(rawStep.curveOffset) || 0;
            const chordX = x2 - x1;
            const chordY = y2 - y1;
            const chordLen = Math.max(1, Math.hypot(chordX, chordY));
            // Quadratic Bezier control point perpendicular to swipe vector when curved
            const ctrlX = ((x1 + x2) * 0.5) + (-chordY / chordLen) * (curveOffset * chordLen);
            const ctrlY = ((y1 + y2) * 0.5) + (chordX / chordLen) * (curveOffset * chordLen);

            const baseDur = Math.max(220, Math.min(1100, Number(rawStep.durationMs) || 460));
            const animDur = baseDur / speedScale;
            const token = ++activePlaybackToken;

            const anchor = createTouchAnchor(x1, y1);
            const ribbon = createSwipeRibbon();
            ribbon.addPoint(x1, y1);

            const t0 = performance.now();
            return new Promise((resolve) => {
                function frame(now) {
                    const p = Math.min(1, (now - t0) / animDur);
                    const ease = 1 - Math.pow(1 - p, 2.15);
                    let cx;
                    let cy;
                    if (Math.abs(curveOffset) > 0.001) {
                        const inv = 1 - ease;
                        cx = inv * inv * x1 + 2 * inv * ease * ctrlX + ease * ease * x2;
                        cy = inv * inv * y1 + 2 * inv * ease * ctrlY + ease * ease * y2;
                    } else {
                        cx = x1 + chordX * ease;
                        cy = y1 + chordY * ease;
                    }
                    cx = clampCoord(cx, stageWidth);
                    cy = clampCoord(cy, stageHeight);

                    if (p > 0.03) {
                        setAnchorPosition(anchor, cx, cy);
                        ribbon.addPoint(cx, cy);
                    }
                    if (onMetricFn && (p >= 1 || Math.round(p * 100) % 8 === 0)) {
                        onMetricFn({
                            type: 'swipe',
                            theme: currentTheme.id,
                            x: Math.round(cx),
                            y: Math.round(cy),
                            distance: Math.round(chordLen * ease),
                            points: ribbon.pts.length,
                            speedScale,
                            width: stageWidth,
                            height: stageHeight
                        });
                    }
                    if (p < 1 && token === activePlaybackToken) {
                        requestAnimationFrame(frame);
                    } else {
                        dissolveTouchOrb(anchor, true);
                        fadeOutRibbonInPlace(ribbon);
                        resolve();
                    }
                }
                requestAnimationFrame(frame);
            });
        }

        function setTheme(themeName) {
            applyThemeCssVars(themeName);
            if (onMetricFn) {
                onMetricFn({
                    type: 'theme',
                    theme: currentTheme.id,
                    width: stageWidth,
                    height: stageHeight,
                    speedScale
                });
            }
            return currentTheme;
        }

        function setSpeedScale(nextScale) {
            const parsed = Number(nextScale);
            if (parsed > 0) speedScale = parsed;
            if (onMetricFn) {
                onMetricFn({
                    type: 'speed',
                    theme: currentTheme.id,
                    width: stageWidth,
                    height: stageHeight,
                    speedScale
                });
            }
            return speedScale;
        }

        function getMetrics() {
            return {
                theme: currentTheme,
                speedScale,
                width: stageWidth,
                height: stageHeight,
                activeRibbons: svgEl.querySelectorAll('.integ-swipe-group').length,
                activeAnchors: domLayerEl.querySelectorAll('.integ-gesture-anchor').length
            };
        }

        function destroy() {
            stageEl.removeEventListener('pointerdown', onPointerDown);
            global.removeEventListener('pointermove', onPointerMove);
            global.removeEventListener('pointerup', onPointerUp);
            global.removeEventListener('pointercancel', onPointerCancel);
            global.removeEventListener('resize', syncSvgViewport);
            if (resizeObserver) resizeObserver.disconnect();
            if (ownsSvg && svgEl.parentNode) svgEl.remove();
            if (ownsDom && domLayerEl.parentNode) domLayerEl.remove();
        }

        return {
            stageEl,
            svgEl,
            domLayerEl,
            flashStep,
            setTheme,
            setSpeedScale,
            getTheme: () => currentTheme,
            getMetrics,
            sync: syncSvgViewport,
            destroy
        };
    }

    global.IntegGestureOverlay = {
        THEMES,
        getTheme,
        attach
    };
})(window);
